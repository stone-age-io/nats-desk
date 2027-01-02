package natsconn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// A consumer gives up on a message in two ways: it runs out of deliveries, or
// the application terminates it. The server publishes an advisory for each and
// keeps neither. A nak has an advisory too, but it asks for a retry, so it is
// not a failure and is left out.
const (
	maxDeliverSubject = "$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>"
	terminatedSubject = "$JS.EVENT.ADVISORY.CONSUMER.MSG_TERMINATED.>"
)

var problemSubjects = []string{maxDeliverSubject, terminatedSubject}

const (
	maxLiveProblems   = 500
	maxStoredProblems = 200 // per stream
	problemsTimeout   = 15 * time.Second
)

// Problem is one message a consumer gave up on.
type Problem struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"` // "max_deliver" or "terminated"
	Time       time.Time `json:"time"`
	Stream     string    `json:"stream"`
	Consumer   string    `json:"consumer"`
	Seq        uint64    `json:"seq"`
	Deliveries uint64    `json:"deliveries"`
	Reason     string    `json:"reason,omitempty"`
	Domain     string    `json:"domain,omitempty"`
}

// ProblemStore is a stream that captures the advisories, and the newest of them.
type ProblemStore struct {
	Stream   string    `json:"stream"`
	Subjects []string  `json:"subjects"` // which of problemSubjects it takes
	Problems []Problem `json:"problems"`
	More     bool      `json:"more"` // it holds older ones as well
	// It takes the advisories of some streams or consumers only
	Partial bool   `json:"partial"`
	Err     string `json:"err,omitempty"`
}

// Problems is everything known about failed messages. Live and the stores
// overlap; the ID says which are the same.
type Problems struct {
	Since    time.Time      `json:"since"`
	Seen     uint64         `json:"seen"` // since then, including any no longer in Live
	Live     []Problem      `json:"live"`
	WatchErr string         `json:"watch_err,omitempty"`
	Stores   []ProblemStore `json:"stores,omitempty"`
	StoreErr string         `json:"store_err,omitempty"`
	Domain   string         `json:"domain,omitempty"` // this connection's own
}

func parseProblem(data []byte) (Problem, bool) {
	var a struct {
		Type string `json:"type"`
		Problem
		StreamSeq uint64    `json:"stream_seq"`
		Timestamp time.Time `json:"timestamp"`
	}
	if json.Unmarshal(data, &a) != nil || a.Stream == "" || a.StreamSeq == 0 {
		return Problem{}, false
	}
	p := a.Problem
	p.Seq, p.Time = a.StreamSeq, a.Timestamp
	p.Kind = a.Type[strings.LastIndex(a.Type, ".")+1:]
	return p, p.Kind == "max_deliver" || p.Kind == "terminated"
}

// problemLog holds the failures seen on one connection. It lives here and not
// in the page, because an advisory is sent once: one that came before a window
// was opened, or while it was reloading, would be gone.
type problemLog struct {
	mu    sync.Mutex
	since time.Time
	seen  uint64
	live  []Problem
	err   string
}

func (l *problemLog) add(p Problem) uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.live) >= maxLiveProblems {
		l.live = l.live[1:]
	}
	l.live = append(l.live, p)
	l.seen++
	return l.seen
}

func (l *problemLog) snapshot() *Problems {
	l.mu.Lock()
	defer l.mu.Unlock()
	live := append([]Problem{}, l.live...)
	slices.Reverse(live)
	return &Problems{Since: l.since, Seen: l.seen, Live: live, WatchErr: l.err}
}

// watchProblems listens for failures for the life of nc.
func (m *Manager) watchProblems(nc *nats.Conn) *problemLog {
	l := &problemLog{since: time.Now()}
	for _, subject := range problemSubjects {
		_, err := nc.Subscribe(subject, func(msg *nats.Msg) {
			if p, ok := parseProblem(msg.Data); ok {
				if n := l.add(p); m.isCurrent(nc) {
					m.sink.ProblemsSeen(n)
				}
			}
		})
		if err != nil {
			l.err = err.Error()
			return l
		}
	}
	// A refused subscription is only reported on the connection, later. The
	// flush returns after the server has dealt with both.
	go func() {
		if nc.FlushTimeout(5*time.Second) != nil {
			return
		}
		if err := nc.LastError(); errors.Is(err, nats.ErrPermissionViolation) && strings.Contains(err.Error(), "$JS.EVENT.ADVISORY.CONSUMER.") {
			l.mu.Lock()
			l.err = "this user may not subscribe to $JS.EVENT.ADVISORY.CONSUMER.>"
			l.mu.Unlock()
		}
	}()
	return l
}

// Problems lists the failures seen since connecting and, unless liveOnly, the
// ones that streams have captured.
func (m *Manager) Problems(ctx context.Context, liveOnly bool) (*Problems, error) {
	if _, err := m.conn(); err != nil {
		return nil, err
	}
	m.mu.RLock()
	l := m.problems
	m.mu.RUnlock()
	if l == nil {
		return nil, ErrNotConnected
	}
	if liveOnly {
		return l.snapshot(), nil
	}

	j, err := m.js()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, problemsTimeout)
	defer cancel()

	stores, storeErr := problemStores(ctx, j)
	for i := range stores {
		s := &stores[i]
		if err := readStore(ctx, j, s); err != nil {
			s.Err = err.Error()
		}
	}
	// Taken last, so a failure during the reads above is not in neither
	out := l.snapshot()
	out.Stores = stores
	if storeErr != nil {
		out.StoreErr = storeErr.Error()
	} else if info, err := j.AccountInfo(ctx); err == nil {
		out.Domain = info.Domain
	}
	return out, nil
}

// problemStores finds the streams that take the advisories. The server does
// the matching, so this does not fetch every stream's configuration.
func problemStores(ctx context.Context, j jetstream.JetStream) ([]ProblemStore, error) {
	out := []ProblemStore{}
	for _, subject := range problemSubjects {
		names := j.StreamNames(ctx, jetstream.WithStreamListSubject(subject))
		for name := range names.Name() {
			i := slices.IndexFunc(out, func(s ProblemStore) bool { return s.Stream == name })
			if i < 0 {
				i = len(out)
				out = append(out, ProblemStore{Stream: name, Problems: []Problem{}})
			}
			out[i].Subjects = append(out[i].Subjects, subject)
		}
		if err := names.Err(); err != nil {
			return out, fmt.Errorf("could not look for streams that keep failures: %w", err)
		}
	}
	return out, nil
}

// covers reports whether every subject that sub matches, pattern matches too.
func covers(pattern, sub string) bool {
	p, s := strings.Split(pattern, "."), strings.Split(sub, ".")
	for i, tok := range p {
		if i >= len(s) {
			return false
		}
		if tok == ">" {
			return true
		}
		if s[i] == ">" || (tok != "*" && tok != s[i]) {
			return false
		}
	}
	return len(p) == len(s)
}

// readStore fills in the newest failures in a stream, newest first.
//
// A consumer can only start from a point and read forward, and the stream may
// hold other messages too. So it starts near the end and moves back, eight
// times as far each time, until the server counts enough matches from there.
func readStore(ctx context.Context, j jetstream.JetStream, store *ProblemStore) error {
	name := store.Stream
	s, err := j.Stream(ctx, name)
	if err != nil {
		return streamErr(name, err)
	}
	for _, sub := range store.Subjects {
		if !slices.ContainsFunc(s.CachedInfo().Config.Subjects, func(p string) bool { return covers(p, sub) }) {
			store.Partial = true
		}
	}
	state := s.CachedInfo().State
	if state.Msgs == 0 {
		return nil
	}

	for span := uint64(maxStoredProblems); ; span *= 8 {
		start := state.FirstSeq
		if state.LastSeq-state.FirstSeq >= span {
			start = state.LastSeq - span + 1
		}
		c, err := s.OrderedConsumer(ctx, jetstream.OrderedConsumerConfig{
			DeliverPolicy:     jetstream.DeliverByStartSequencePolicy,
			OptStartSeq:       start,
			FilterSubjects:    store.Subjects,
			InactiveThreshold: consumerIdle,
		})
		if err != nil {
			return streamErr(name, err)
		}
		pending := int(c.CachedInfo().NumPending)
		if start > state.FirstSeq && pending < maxStoredProblems {
			continue
		}
		if pending == 0 {
			return nil
		}
		batch, err := c.Fetch(pending, jetstream.FetchMaxWait(3*time.Second))
		if err != nil {
			return streamErr(name, err)
		}
		out := []Problem{}
		for msg := range batch.Messages() {
			if p, ok := parseProblem(msg.Data()); ok {
				out = append(out, p)
			}
		}
		if err := batch.Error(); err != nil {
			return streamErr(name, err)
		}
		store.More = start > state.FirstSeq
		if len(out) > maxStoredProblems {
			out, store.More = out[len(out)-maxStoredProblems:], true
		}
		slices.Reverse(out)
		store.Problems = out
		return nil
	}
}

// StreamMessage reads one stored message, or nil when the stream no longer
// has it.
func (m *Manager) StreamMessage(ctx context.Context, name string, seq uint64) (*StreamMsg, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	s, err := j.Stream(ctx, name)
	if err != nil {
		return nil, streamErr(name, err)
	}
	msg, err := s.GetMsg(ctx, seq)
	if errors.Is(err, jetstream.ErrMsgNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("failed to read message %d: %w", seq, err)
	}
	return &StreamMsg{Seq: msg.Sequence, Subject: msg.Subject, Data: msg.Data, Time: msg.Time, Headers: msg.Header}, nil
}

// Resent says where a message sent again was stored.
type Resent struct {
	Stream  string   `json:"stream"`
	Seq     uint64   `json:"seq"`
	Dropped []string `json:"dropped"` // headers left out
}

// ResendMsg publishes a stored message again, on its own subject. It is done
// here and not in the page, which only has a preview of a binary payload.
//
// Nats- headers are instructions to the server about the first publish. Sent
// again, Nats-Msg-Id makes the stream discard the copy as a duplicate, and
// Nats-Expected-* makes it refuse the copy.
func (m *Manager) ResendMsg(ctx context.Context, name string, seq uint64) (*Resent, error) {
	msg, err := m.StreamMessage(ctx, name, seq)
	if err != nil {
		return nil, err
	}
	if msg == nil {
		return nil, fmt.Errorf("message %d is no longer in stream %q", seq, name)
	}
	out := &Resent{Dropped: []string{}}
	headers := nats.Header{}
	for k, v := range msg.Headers {
		if strings.HasPrefix(strings.ToLower(k), "nats-") {
			out.Dropped = append(out.Dropped, k)
		} else {
			headers[k] = v
		}
	}
	slices.Sort(out.Dropped)
	ack, err := m.PublishStored(ctx, msg.Subject, msg.Data, headers)
	if err != nil {
		return nil, err
	}
	out.Stream, out.Seq = ack.Stream, ack.Sequence
	return out, nil
}

// Endless is a consumer with no delivery limit. A message it keeps failing is
// delivered for ever and never reported, so it is never among the Problems.
type Endless struct {
	Stream   string `json:"stream"`
	Consumer string `json:"consumer"`
	Retrying int    `json:"retrying"` // delivered more than once, still not acknowledged
}

// EndlessConsumers finds them, those that are retrying something first. No
// limit is the server's default, so there can be many. One that does not
// acknowledge is left out, because nothing is delivered to it twice.
func (m *Manager) EndlessConsumers(ctx context.Context) ([]Endless, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, problemsTimeout)
	defer cancel()

	out := []Endless{}
	streams := j.ListStreams(ctx)
	for info := range streams.Info() {
		if info.State.Consumers == 0 {
			continue
		}
		s, err := j.Stream(ctx, info.Config.Name)
		if errors.Is(err, jetstream.ErrStreamNotFound) {
			continue // deleted meanwhile
		}
		if err != nil {
			return nil, streamErr(info.Config.Name, err)
		}
		consumers := s.ListConsumers(ctx)
		for c := range consumers.Info() {
			if c.Config.MaxDeliver <= 0 && c.Config.AckPolicy != jetstream.AckNonePolicy {
				out = append(out, Endless{Stream: c.Stream, Consumer: c.Name, Retrying: c.NumRedelivered})
			}
		}
		if err := consumers.Err(); err != nil {
			return nil, streamErr(info.Config.Name, err)
		}
	}
	if err := streams.Err(); err != nil {
		return nil, fmt.Errorf("could not list the streams: %w", err)
	}
	slices.SortStableFunc(out, func(a, b Endless) int { return b.Retrying - a.Retrying })
	return out, nil
}
