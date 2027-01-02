package natsconn

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/jsm.go/api"
	"github.com/nats-io/jsm.go/serverdata"
	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// The server sends this many connections at most in one answer.
const receiversLimit = 1000

var receiversTimeout = 3 * time.Second

// Receivers is who a message on one subject would reach now. Each half has its
// own error, because a user may be allowed to ask for only one of them.
type Receivers struct {
	Subject          string           `json:"subject"`
	Subscribers      []Subscriber     `json:"subscribers"`
	SubscribersError string           `json:"subscribers_error,omitempty"`
	More             bool             `json:"more,omitempty"` // a server had more connections than it sent
	LeafLinks        []LeafLink       `json:"leaf_links"`
	Streams          []ReceiverStream `json:"streams"`
	StreamsError     string           `json:"streams_error,omitempty"`
	// Streams that take the subject but cannot be reached to store it
	Unavailable []Unavailable `json:"unavailable"`
}

// LeafLink is a leaf node connection the message would cross, because someone
// on the other side wants it. It is kept apart from the subscribers: the
// question crosses the link too, and then those on the other side are already
// among them. Nothing in the answers says for certain which links that is.
type LeafLink struct {
	Server string `json:"server"`
	Peer   string `json:"peer"`
	out    bool   // made by Server. Only the accepting end knows its peer's name
}

// Subscriber is one client's subscription that matches.
type Subscriber struct {
	Client  string `json:"client"`
	Address string `json:"address"`
	CID     uint64 `json:"cid"`
	Server  string `json:"server"`
	Pattern string `json:"pattern"`
	Queue   string `json:"queue,omitempty"`
	Ours    bool   `json:"ours,omitempty"`
}

// ReceiverStream is a stream that would store the message, with the consumers
// that would be given it.
type ReceiverStream struct {
	Name           string             `json:"name"`
	StoredAs       string             `json:"stored_as,omitempty"` // when the stream changes the subject
	Retention      string             `json:"retention"`
	Consumers      []ReceiverConsumer `json:"consumers"`
	ConsumersError string             `json:"consumers_error,omitempty"`
	// Consumers that cannot be reached. What they filter on is not known
	Unavailable []Unavailable `json:"unavailable"`
}

type ReceiverConsumer struct {
	Name    string   `json:"name"`
	Filters []string `json:"filters,omitempty"`
	Paused  bool     `json:"paused,omitempty"`
}

// Receivers asks the server who would get a message. It publishes nothing.
func (m *Manager) Receivers(ctx context.Context, subject string) (*Receivers, error) {
	if !server.IsValidLiteralSubject(subject) || strings.ContainsAny(subject, " \t\r\n") {
		return nil, errors.New("give one whole subject, without spaces or the wildcards * and >")
	}
	nc, err := m.Conn()
	if err != nil {
		return nil, err
	}
	out := &Receivers{Subject: subject, Subscribers: []Subscriber{}, LeafLinks: []LeafLink{}, Streams: []ReceiverStream{}, Unavailable: []Unavailable{}}
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := out.findSubscribers(ctx, nc); err != nil {
			out.SubscribersError = err.Error()
		}
	})
	wg.Go(func() {
		if err := out.findStreams(ctx, nc); err != nil {
			out.StreamsError = err.Error()
		}
	})
	wg.Wait()
	return out, nil
}

// noAnswer words a timeout, which is also what a refused request looks like.
func noAnswer(err error, subject string) error {
	if errors.Is(err, nats.ErrTimeout) || errors.Is(err, context.DeadlineExceeded) {
		return errors.New("no answer. This login may not be allowed to ask: it needs to publish to " + subject)
	}
	return err
}

func (r *Receivers) findSubscribers(ctx context.Context, nc *nats.Conn) error {
	const ask = "$SYS.REQ.ACCOUNT.PING.CONNZ"
	opts := server.ConnzOptions{SubscriptionsDetail: true, FilterSubject: r.Subject, Limit: receiversLimit}
	replies, err := serverdata.DoReq(ctx, opts, ask, 0, nc, receiversTimeout, api.NewDiscardLogger())
	if err != nil {
		return noAnswer(err, ask)
	}
	if len(replies) == 0 {
		return noAnswer(nats.ErrTimeout, ask)
	}
	ourCID, _ := nc.GetClientID()
	ourSide := map[string]bool{} // by name: our server, and those clustered with it
	links := []LeafLink{}
	for _, reply := range replies {
		var z struct {
			Server server.ServerInfo `json:"server"`
			Data   server.Connz      `json:"data"`
			Error  *server.ApiError  `json:"error"`
		}
		if err := json.Unmarshal(reply, &z); err != nil {
			return err
		}
		if z.Error != nil {
			return errors.New(z.Error.Description)
		}
		name := cmp.Or(z.Server.Name, z.Data.ID)
		if z.Data.ID == nc.ConnectedServerId() || (z.Server.Cluster != "" && z.Server.Cluster == nc.ConnectedClusterName()) {
			ourSide[name] = true
		}
		r.More = r.More || len(z.Data.Conns) >= receiversLimit
		for _, c := range z.Data.Conns {
			for _, s := range c.SubsDetail {
				if !server.SubjectMatchesFilter(r.Subject, s.Subject) {
					continue
				}
				if c.Kind == "Leafnode" {
					if link := (LeafLink{Server: name, Peer: cmp.Or(c.Name, c.IP), out: c.Name == ""}); !slices.Contains(links, link) {
						links = append(links, link)
					}
					continue
				}
				r.Subscribers = append(r.Subscribers, Subscriber{
					Client: cmp.Or(c.Name, c.MQTTClient), Address: c.IP, CID: c.Cid, Server: name,
					Pattern: s.Subject, Queue: s.Queue,
					Ours: c.Cid == ourCID && z.Data.ID == nc.ConnectedServerId(),
				})
			}
		}
	}
	for _, l := range links {
		// The far end of a link reports what this side wants, our own streams
		// included. That is no reason to say the message goes anywhere.
		if ourSide[l.Server] || !(l.out || ourSide[l.Peer]) {
			r.LeafLinks = append(r.LeafLinks, l)
		}
	}
	slices.SortFunc(r.Subscribers, func(a, b Subscriber) int {
		return cmp.Or(cmp.Compare(a.Queue, b.Queue), cmp.Compare(a.Client, b.Client),
			cmp.Compare(a.Server, b.Server), cmp.Compare(a.CID, b.CID), cmp.Compare(a.Pattern, b.Pattern))
	})
	return nil
}

func (r *Receivers) findStreams(ctx context.Context, nc *nats.Conn) error {
	list, err := listStreams(ctx, nc, r.Subject)
	if errors.Is(err, jetstream.ErrJetStreamNotEnabled) || errors.Is(err, jetstream.ErrJetStreamNotEnabledForAccount) ||
		errors.Is(err, nats.ErrNoResponders) {
		return nil // no JetStream, so no streams
	}
	if err != nil {
		return noAnswer(err, "$JS.API.STREAM.LIST")
	}
	r.Unavailable = list.Unavailable
	for _, info := range list.Streams {
		retention, _ := info.Config.Retention.MarshalJSON()
		s := ReceiverStream{Name: info.Config.Name, Retention: strings.Trim(string(retention), `"`), Consumers: []ReceiverConsumer{}, Unavailable: []Unavailable{}}

		// Consumers filter on the subject as it is stored
		stored := r.Subject
		if t := info.Config.SubjectTransform; t != nil {
			if tr, err := server.NewSubjectTransform(t.Source, t.Destination); err == nil {
				if to, err := tr.Match(r.Subject); err == nil {
					stored, s.StoredAs = to, to
				}
			}
		}
		if err := s.findConsumers(ctx, nc, stored); err != nil {
			s.ConsumersError = noAnswer(err, "$JS.API.CONSUMER.LIST."+s.Name).Error()
		}
		r.Streams = append(r.Streams, s)
	}
	return nil
}

func (s *ReceiverStream) findConsumers(ctx context.Context, nc *nats.Conn, stored string) error {
	list, err := listConsumers(ctx, nc, s.Name)
	if err != nil {
		return err
	}
	s.Unavailable = list.Unavailable
	for _, c := range list.Consumers {
		filters := c.Config.FilterSubjects
		if c.Config.FilterSubject != "" {
			filters = []string{c.Config.FilterSubject}
		}
		if len(filters) == 0 || slices.ContainsFunc(filters, func(f string) bool { return server.SubjectMatchesFilter(stored, f) }) {
			s.Consumers = append(s.Consumers, ReceiverConsumer{Name: c.Name, Filters: filters, Paused: c.Paused})
		}
	}
	slices.SortFunc(s.Consumers, func(a, b ReceiverConsumer) int { return cmp.Compare(a.Name, b.Name) })
	return nil
}
