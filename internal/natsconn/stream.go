package natsconn

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// Stream and consumer info are returned as the server's own wire types.
// They marshal to exactly the JSON the UI already reads - config.name,
// state.messages, config.durable_name and so on - so nothing here has to
// re-describe a shape the server already defines.

// ============================================================================
// STREAMS
// ============================================================================

// StreamList is every stream, with those that cannot be reached kept apart.
type StreamList struct {
	Streams     []*jetstream.StreamInfo `json:"streams"`
	Unavailable []Unavailable           `json:"unavailable"`
}

// ConsumerList is a stream's consumers, in the same two parts.
type ConsumerList struct {
	Consumers   []*jetstream.ConsumerInfo `json:"consumers"`
	Unavailable []Unavailable             `json:"unavailable"`
}

// Unavailable is a stream or consumer that exists, but has no leader to answer
// for it: too few of the servers that hold it are up.
type Unavailable struct {
	Name   string `json:"name"`
	Reason string `json:"reason,omitempty"` // only when the server gives one
}

// For one page. Before it calls a stream or consumer missing, the server waits 4
// seconds for it.
var listTimeout = 8 * time.Second

func (m *Manager) Streams(ctx context.Context) (*StreamList, error) {
	nc, err := m.conn()
	if err != nil {
		return nil, err
	}
	list, err := listStreams(ctx, nc, "")
	if err != nil {
		return nil, fmt.Errorf("failed to list streams: %w", err)
	}
	return list, nil
}

// listStreams lists the streams that take a subject, or all of them for "".
func listStreams(ctx context.Context, nc *nats.Conn, subject string) (*StreamList, error) {
	streams, gone, err := listAll(ctx, nc, "STREAM.LIST", subject, func(s *jetstream.StreamInfo) string { return s.Config.Name })
	return &StreamList{Streams: streams, Unavailable: gone}, err
}

func listConsumers(ctx context.Context, nc *nats.Conn, stream string) (*ConsumerList, error) {
	consumers, gone, err := listAll(ctx, nc, "CONSUMER.LIST."+stream, "", func(c *jetstream.ConsumerInfo) string {
		return cmp.Or(c.Name, c.Config.Name, c.Config.Durable)
	})
	return &ConsumerList{Consumers: consumers, Unavailable: gone}, err
}

// listAll asks for every page of a list. The library's own ListStreams and
// ListConsumers leave out the names of those that cannot be reached, and one
// that has lost its servers would just vanish.
func listAll[T any](ctx context.Context, nc *nats.Conn, api, subject string, name func(T) string) ([]T, []Unavailable, error) {
	found, unavailable := []T{}, []Unavailable{}
	ask := func(offset int) (total, limit int, err error) {
		ctx, cancel := context.WithTimeout(ctx, listTimeout)
		defer cancel()
		body, err := json.Marshal(struct {
			Offset  int    `json:"offset"`
			Subject string `json:"subject,omitempty"`
		}{offset, subject})
		if err != nil {
			return 0, 0, err
		}
		msg, err := nc.RequestWithContext(ctx, jetstream.DefaultAPIPrefix+api, body)
		if err != nil {
			return 0, 0, err
		}
		var page struct {
			Error     *jetstream.APIError `json:"error"`
			Total     int                 `json:"total"`
			Limit     int                 `json:"limit"`
			Streams   []T                 `json:"streams"`
			Consumers []T                 `json:"consumers"`
			Missing   []string            `json:"missing"`
			Offline   map[string]string   `json:"offline"`
		}
		if err := json.Unmarshal(msg.Data, &page); err != nil {
			return 0, 0, err
		}
		if page.Error != nil {
			return 0, 0, page.Error
		}

		gone := map[string]string{}
		for _, n := range page.Missing {
			gone[n] = ""
		}
		maps.Copy(gone, page.Offline)
		for _, n := range slices.Sorted(maps.Keys(gone)) {
			unavailable = append(unavailable, Unavailable{Name: n, Reason: gone[n]})
		}
		for _, one := range append(page.Streams, page.Consumers...) {
			// A missing one can be here too, as holding nothing. That is made
			// up: nobody could be asked.
			if _, missing := gone[name(one)]; !missing {
				found = append(found, one)
			}
		}
		return page.Total, page.Limit, nil
	}
	for offset := 0; ; {
		total, limit, err := ask(offset)
		if err != nil {
			return nil, nil, err
		}
		offset += limit
		if limit <= 0 || offset >= total {
			return found, unavailable, nil
		}
	}
}

func (m *Manager) StreamInfo(ctx context.Context, name string) (*jetstream.StreamInfo, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	s, err := j.Stream(ctx, name)
	if err != nil {
		return nil, streamErr(name, err)
	}
	info, err := s.Info(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get stream info: %w", err)
	}
	return info, nil
}

func (m *Manager) CreateStream(ctx context.Context, cfg jetstream.StreamConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.CreateStream(ctx, cfg); err != nil {
		if errors.Is(err, jetstream.ErrStreamNameAlreadyInUse) {
			return fmt.Errorf("stream %q already exists", cfg.Name)
		}
		return fmt.Errorf("failed to create stream: %w", err)
	}
	return nil
}

func (m *Manager) UpdateStream(ctx context.Context, cfg jetstream.StreamConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.UpdateStream(ctx, cfg); err != nil {
		return fmt.Errorf("failed to update stream: %w", err)
	}
	return nil
}

// PurgeStream removes the messages req selects, or all of them when it is
// empty, and returns how many that was. The count is why this is not
// Stream.Purge, which drops it: a mistyped subject purges nothing, and that
// has to look different from a purge that worked.
func (m *Manager) PurgeStream(ctx context.Context, name string, req jetstream.StreamPurgeRequest) (uint64, error) {
	j, err := m.js()
	if err != nil {
		return 0, err
	}
	nc, err := m.conn()
	if err != nil {
		return 0, err
	}
	if _, err := j.Stream(ctx, name); err != nil { // also checks the name
		return 0, streamErr(name, err)
	}

	body, err := json.Marshal(req)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(ctx, purgeTimeout)
	defer cancel()
	msg, err := nc.RequestWithContext(ctx, jetstream.DefaultAPIPrefix+"STREAM.PURGE."+name, body)
	if err != nil {
		return 0, fmt.Errorf("failed to purge stream: %w", err)
	}
	var res struct {
		Error  *jetstream.APIError `json:"error"`
		Purged uint64              `json:"purged"`
	}
	if err := json.Unmarshal(msg.Data, &res); err != nil {
		return 0, fmt.Errorf("failed to purge stream: %w", err)
	}
	if res.Error != nil {
		return 0, fmt.Errorf("failed to purge stream: %w", res.Error)
	}
	return res.Purged, nil
}

// StreamSubjects is how many messages a stream holds on each subject.
type StreamSubjects struct {
	Subjects map[string]uint64 `json:"subjects"`
	// Total is how many subjects match. The server lists 100,000 at most, in
	// name order, so it can be more than are here.
	Total   int    `json:"total"`
	LastSeq uint64 `json:"last_seq"`
}

// StreamSubjects counts a stream's messages by subject. It asks for one page
// and no more, which is why this is not Stream.Info: that fetches every page,
// and a stream can have millions of subjects.
func (m *Manager) StreamSubjects(ctx context.Context, name, filter string) (*StreamSubjects, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	nc, err := m.conn()
	if err != nil {
		return nil, err
	}
	if _, err := j.Stream(ctx, name); err != nil { // also checks the name
		return nil, streamErr(name, err)
	}
	if filter == "" {
		filter = ">"
	}
	body, err := json.Marshal(map[string]string{"subjects_filter": filter})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, subjectsTimeout)
	defer cancel()
	msg, err := nc.RequestWithContext(ctx, jetstream.DefaultAPIPrefix+"STREAM.INFO."+name, body)
	if err != nil {
		return nil, fmt.Errorf("failed to list subjects: %w", err)
	}
	var res struct {
		Error *jetstream.APIError `json:"error"`
		Total int                 `json:"total"`
		State struct {
			LastSeq  uint64            `json:"last_seq"`
			Subjects map[string]uint64 `json:"subjects"`
		} `json:"state"`
	}
	if err := json.Unmarshal(msg.Data, &res); err != nil {
		return nil, fmt.Errorf("failed to list subjects: %w", err)
	}
	if res.Error != nil {
		return nil, fmt.Errorf("failed to list subjects: %w", res.Error)
	}
	if res.State.Subjects == nil {
		res.State.Subjects = map[string]uint64{}
	}
	return &StreamSubjects{Subjects: res.State.Subjects, Total: res.Total, LastSeq: res.State.LastSeq}, nil
}

// subjectsTimeout allows for a stream with a great many subjects.
const subjectsTimeout = 30 * time.Second

// purgeTimeout is longer than the library's 5 seconds because a purge by
// subject has to look through the messages.
const purgeTimeout = 30 * time.Second

// DeleteStreamMsg removes one message and overwrites its data on disk. That
// is slower than only marking it deleted, but the usual reason to delete a
// single message is that it should never have been stored.
func (m *Manager) DeleteStreamMsg(ctx context.Context, name string, seq uint64) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	s, err := j.Stream(ctx, name)
	if err != nil {
		return streamErr(name, err)
	}
	if err := s.SecureDeleteMsg(ctx, seq); err != nil {
		return fmt.Errorf("failed to delete message %d: %w", seq, err)
	}
	return nil
}

// storeTimeout bounds the wait for a stream to confirm a publish.
var storeTimeout = 5 * time.Second

// PublishStored publishes and waits for a stream to confirm it kept the
// message. The errors say what is known about a message that was not
// confirmed, because it may still have reached ordinary subscribers.
func (m *Manager) PublishStored(ctx context.Context, subject string, data []byte, headers nats.Header) (*jetstream.PubAck, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	ack, err := j.PublishMsg(ctx, &nats.Msg{Subject: subject, Data: data, Header: headers})
	switch {
	case err == nil:
		return ack, nil
	case errors.Is(err, jetstream.ErrNoStreamResponse):
		return nil, fmt.Errorf("not stored: no stream takes %q, and nothing else is subscribed to it", subject)
	case errors.Is(err, context.DeadlineExceeded):
		return nil, fmt.Errorf("no stream confirmed storing it within %s. Ordinary subscribers to %q may still have received it", storeTimeout, subject)
	case errors.Is(err, jetstream.ErrInvalidJSAck):
		return nil, fmt.Errorf("something other than a stream answered on %q, so it is not known whether the message was stored", subject)
	}
	return nil, fmt.Errorf("not stored: %w", err)
}

func (m *Manager) DeleteStream(ctx context.Context, name string) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if err := j.DeleteStream(ctx, name); err != nil {
		return streamErr(name, err)
	}
	return nil
}

func streamErr(name string, err error) error {
	if errors.Is(err, jetstream.ErrStreamNotFound) {
		return fmt.Errorf("stream %q not found", name)
	}
	return fmt.Errorf("stream %q: %w", name, err)
}

// ============================================================================
// CONSUMERS
// ============================================================================

func (m *Manager) Consumers(ctx context.Context, stream string) (*ConsumerList, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	nc, err := m.conn()
	if err != nil {
		return nil, err
	}
	if _, err := j.Stream(ctx, stream); err != nil { // also checks the name
		return nil, streamErr(stream, err)
	}
	list, err := listConsumers(ctx, nc, stream)
	if err != nil {
		return nil, fmt.Errorf("failed to list consumers: %w", err)
	}
	return list, nil
}

func (m *Manager) ConsumerInfo(ctx context.Context, stream, consumer string) (*jetstream.ConsumerInfo, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	c, err := j.Consumer(ctx, stream, consumer)
	if err != nil {
		return nil, consumerErr(consumer, err)
	}
	info, err := c.Info(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get consumer info: %w", err)
	}
	return info, nil
}

func (m *Manager) CreateConsumer(ctx context.Context, stream string, cfg jetstream.ConsumerConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.CreateConsumer(ctx, stream, cfg); err != nil {
		if errors.Is(err, jetstream.ErrConsumerExists) {
			name := cfg.Durable
			if name == "" {
				name = cfg.Name
			}
			return fmt.Errorf("consumer %q already exists", name)
		}
		return fmt.Errorf("failed to create consumer: %w", err)
	}
	return nil
}

func (m *Manager) UpdateConsumer(ctx context.Context, stream string, cfg jetstream.ConsumerConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.UpdateConsumer(ctx, stream, cfg); err != nil {
		return fmt.Errorf("failed to update consumer: %w", err)
	}
	return nil
}

func (m *Manager) DeleteConsumer(ctx context.Context, stream, consumer string) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if err := j.DeleteConsumer(ctx, stream, consumer); err != nil {
		return consumerErr(consumer, err)
	}
	return nil
}

// PauseConsumer stops delivery for d. The API takes an end time, which is
// worked out on the server's clock: on ours, a fast server would end a short
// pause early, or refuse it as already over.
func (m *Manager) PauseConsumer(ctx context.Context, stream, consumer string, d time.Duration) error {
	if d <= 0 {
		return errors.New("a pause needs a length")
	}
	j, err := m.js()
	if err != nil {
		return err
	}
	info, err := m.ConsumerInfo(ctx, stream, consumer)
	if err != nil {
		return err
	}
	now := info.TimeStamp
	if now.IsZero() {
		now = time.Now()
	}
	res, err := j.PauseConsumer(ctx, stream, consumer, now.Add(d))
	if err != nil {
		return newerServerErr("pause", consumer, "2.11", err)
	}
	if !res.Paused {
		return fmt.Errorf("the server did not pause consumer %q", consumer)
	}
	return nil
}

func (m *Manager) ResumeConsumer(ctx context.Context, stream, consumer string) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.ResumeConsumer(ctx, stream, consumer); err != nil {
		return newerServerErr("resume", consumer, "2.11", err)
	}
	return nil
}

// ResetConsumer moves a consumer to deliver from seq, or with 0 from just
// after its last acknowledged message. It returns where it went.
func (m *Manager) ResetConsumer(ctx context.Context, stream, consumer string, seq uint64) (uint64, error) {
	j, err := m.js()
	if err != nil {
		return 0, err
	}
	var res *jetstream.ConsumerResetResponse
	if seq == 0 {
		res, err = j.ResetConsumer(ctx, stream, consumer)
	} else {
		res, err = j.ResetConsumerToSequence(ctx, stream, consumer, seq)
	}
	if errors.Is(err, jetstream.ErrConsumerInvalidReset) {
		return 0, fmt.Errorf("consumer %q cannot be reset to %d: its deliver policy does not allow it", consumer, seq)
	}
	if err != nil {
		return 0, newerServerErr("reset", consumer, "2.14", err)
	}
	return res.ResetSeq, nil
}

// newerServerErr explains silence. A server that does not know a request
// does not answer it, so an old one looks exactly like a timeout.
func newerServerErr(what, consumer, version string, err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, nats.ErrTimeout) || errors.Is(err, jetstream.ErrJetStreamNotEnabled) {
		return fmt.Errorf("could not %s consumer %q: no answer. This needs nats-server %s or later", what, consumer, version)
	}
	if errors.Is(err, jetstream.ErrConsumerNotFound) {
		return consumerErr(consumer, err)
	}
	return fmt.Errorf("could not %s consumer %q: %w", what, consumer, err)
}

func consumerErr(name string, err error) error {
	if errors.Is(err, jetstream.ErrConsumerNotFound) {
		return fmt.Errorf("consumer %q not found", name)
	}
	return fmt.Errorf("consumer %q: %w", name, err)
}

// ============================================================================
// STREAM MESSAGES
// ============================================================================

// StreamMsg is one stored message. Data is carried separately so the API layer
// can base64 it rather than letting encoding/json mangle raw bytes.
type StreamMsg struct {
	Seq     uint64              `json:"seq"`
	Subject string              `json:"subject"`
	Data    []byte              `json:"-"`
	Time    time.Time           `json:"time"`
	Headers map[string][]string `json:"headers,omitempty"`
}

// consumerIdle is how long the server keeps the consumer behind a load or a
// tail once nothing is using it. The default is 5 minutes, which filled the
// Consumers tab with our own leftovers. A tail always has a request waiting on
// the server, which counts as use, so a quiet stream does not end it.
var consumerIdle = 10 * time.Second

// StreamMessageRange fetches stored messages by sequence.
//
// One ephemeral ordered consumer with a batch fetch, rather than a GetMsg per
// sequence: a 50-message window is one round trip instead of fifty.
//
// A non-zero since replaces start: the range then begins at the first message
// stored at or after that time.
func (m *Manager) StreamMessageRange(ctx context.Context, name string, start, end uint64, since time.Time, subjectFilter string, max int) ([]*StreamMsg, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	byTime := !since.IsZero()
	if start < 1 || byTime {
		start = 1
	}
	if end < start || max <= 0 {
		return []*StreamMsg{}, nil
	}

	cfg := jetstream.OrderedConsumerConfig{
		DeliverPolicy:     jetstream.DeliverByStartSequencePolicy,
		OptStartSeq:       start,
		InactiveThreshold: consumerIdle,
	}
	if byTime {
		cfg.DeliverPolicy, cfg.OptStartSeq, cfg.OptStartTime = jetstream.DeliverByStartTimePolicy, 0, &since
	}
	if subjectFilter != "" {
		cfg.FilterSubjects = []string{subjectFilter}
	}

	consumer, err := j.OrderedConsumer(ctx, name, cfg)
	if err != nil {
		return nil, streamErr(name, err)
	}

	// Ask for no more than there is. A fetch that asks for more waits its whole
	// timeout for messages that are not coming, and that was every load: the
	// last 50 messages took 3 seconds to show.
	if span := end - start + 1; uint64(max) > span {
		max = int(span)
	}
	if info := consumer.CachedInfo(); info != nil && uint64(max) > info.NumPending {
		max = int(info.NumPending)
	}
	if max == 0 {
		return []*StreamMsg{}, nil
	}

	// Still bounded, because messages can expire or be purged meanwhile
	batch, err := consumer.Fetch(max, jetstream.FetchMaxWait(3*time.Second))
	if err != nil {
		return nil, fmt.Errorf("failed to fetch messages: %w", err)
	}

	out := []*StreamMsg{}
	for msg := range batch.Messages() {
		meta, err := msg.Metadata()
		if err != nil {
			continue
		}
		if meta.Sequence.Stream > end {
			break
		}
		out = append(out, &StreamMsg{
			Seq:     meta.Sequence.Stream,
			Subject: msg.Subject(),
			Data:    msg.Data(),
			Time:    meta.Timestamp,
			Headers: msg.Headers(),
		})
		if len(out) >= max {
			break
		}
	}
	if err := batch.Error(); err != nil {
		return nil, fmt.Errorf("failed to fetch messages: %w", err)
	}

	// Newest first, matching the live log's default direction.
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

// ============================================================================
// STREAM TAIL
// ============================================================================

// StartStreamTail follows new messages on a stream, pushing them to the sink
// tagged with id until StopStreamTail is called with it. The caller makes the
// ID up, because the first message can arrive before this returns.
func (m *Manager) StartStreamTail(ctx context.Context, id, name, subjectFilter string) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	cfg := jetstream.OrderedConsumerConfig{
		DeliverPolicy:     jetstream.DeliverNewPolicy,
		InactiveThreshold: consumerIdle,
	}
	if subjectFilter != "" {
		cfg.FilterSubjects = []string{subjectFilter}
	}

	consumer, err := j.OrderedConsumer(ctx, name, cfg)
	if err != nil {
		return streamErr(name, err)
	}

	cc, err := consumer.Consume(func(msg jetstream.Msg) {
		meta, err := msg.Metadata()
		if err != nil {
			return
		}
		m.sink.TailMessage(TailMsg{
			TailID:  id,
			Seq:     meta.Sequence.Stream,
			Subject: msg.Subject(),
			Data:    msg.Data(),
			Time:    meta.Timestamp,
			Headers: msg.Headers(),
		})
	})
	if err != nil {
		return fmt.Errorf("failed to tail stream: %w", err)
	}

	m.mu.Lock()
	old := m.tails[id]
	m.tails[id] = cc
	m.mu.Unlock()
	if old != nil {
		old.Stop()
	}
	return nil
}

// StopStreamTail ends one tail. An ID that is not running is not an error.
func (m *Manager) StopStreamTail(id string) {
	m.mu.Lock()
	t := m.tails[id]
	delete(m.tails, id)
	m.mu.Unlock()
	if t != nil {
		t.Stop()
	}
}

func (m *Manager) stopAllTails() {
	m.mu.Lock()
	tails := m.tails
	m.tails = map[string]jetstream.ConsumeContext{}
	m.mu.Unlock()
	for _, t := range tails {
		t.Stop()
	}
}
