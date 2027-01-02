package natsconn

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// eventually waits for the server, which sends advisories in its own time.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("never happened: %s", what)
}

// failTwo makes one message run out of deliveries, one be terminated, and one
// be nakked and then succeed.
func failTwo(t *testing.T, m *Manager) {
	t.Helper()
	ctx := context.Background()
	j, err := m.js()
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"s.stuck", "s.bad", "s.retry"} {
		publish(t, m, s)
	}
	c, err := j.CreateConsumer(ctx, "s", jetstream.ConsumerConfig{
		Durable: "worker", AckPolicy: jetstream.AckExplicitPolicy, MaxDeliver: 2, AckWait: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	cc, err := c.Consume(func(msg jetstream.Msg) {
		md, _ := msg.Metadata()
		switch {
		case msg.Subject() == "s.bad":
			msg.TermWithReason("not valid JSON")
		case msg.Subject() == "s.retry" && md.NumDelivered == 1:
			msg.Nak()
		case msg.Subject() == "s.retry":
			msg.Ack()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cc.Stop)
}

func check(t *testing.T, where string, got []Problem) {
	t.Helper()
	if len(got) != 2 {
		t.Fatalf("%s: %d problems, want 2: %+v", where, len(got), got)
	}
	for _, p := range got {
		if p.Stream != "s" || p.Consumer != "worker" || p.ID == "" || p.Time.IsZero() {
			t.Errorf("%s: incomplete: %+v", where, p)
		}
		switch p.Kind {
		case "max_deliver":
			if p.Seq != 1 || p.Deliveries != 2 {
				t.Errorf("%s: %+v", where, p)
			}
		case "terminated":
			if p.Seq != 2 || p.Reason != "not valid JSON" {
				t.Errorf("%s: %+v", where, p)
			}
		default:
			t.Errorf("%s: kind %q", where, p.Kind)
		}
	}
}

func TestProblemsAreSeenLiveAndFoundStored(t *testing.T) {
	m := streamManager(t, "s")
	ctx := context.Background()
	// The usual recipe, and one that takes a single stream's advisories. The
	// server refuses two streams that take the same one.
	for name, subject := range map[string]string{"DLQ_ADVISORIES": maxDeliverSubject, "REJECTED": "$JS.EVENT.ADVISORY.CONSUMER.MSG_TERMINATED.s.*"} {
		if err := m.CreateStream(ctx, jetstream.StreamConfig{Name: name, Subjects: []string{subject}}); err != nil {
			t.Fatal(err)
		}
	}
	failTwo(t, m)

	var got *Problems
	eventually(t, "both failures", func() bool {
		var err error
		if got, err = m.Problems(ctx, false); err != nil {
			t.Fatal(err)
		}
		return got.Seen >= 2 && len(got.Stores) == 2 && len(got.Stores[0].Problems)+len(got.Stores[1].Problems) >= 2
	})
	check(t, "live", got.Live)
	stored := []Problem{}
	for _, s := range got.Stores {
		if s.Err != "" || s.More || len(s.Subjects) != 1 || s.Partial != (s.Stream == "REJECTED") {
			t.Errorf("%s: %+v", s.Stream, s)
		}
		stored = append(stored, s.Problems...)
	}
	check(t, "stored", stored)
	for _, p := range stored {
		if !slices.ContainsFunc(got.Live, func(l Problem) bool { return l.ID == p.ID }) {
			t.Errorf("%s has another ID live", p.ID)
		}
	}
}

// The newest failures are found in a stream that is mostly something else, and
// no more than the limit come back.
func TestStoredProblemsAreTheNewest(t *testing.T) {
	m := streamManager(t)
	ctx := context.Background()
	if err := m.CreateStream(ctx, jetstream.StreamConfig{Name: "mixed", Subjects: []string{"$JS.EVENT.ADVISORY.>", "noise"}}); err != nil {
		t.Fatal(err)
	}
	j, _ := m.js()
	put := func(subject, body string) {
		if _, err := j.PublishAsync(subject, []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	const all = maxStoredProblems + 50
	for i := 1; i <= all; i++ {
		put("$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.s.c",
			fmt.Sprintf(`{"type":"io.nats.jetstream.advisory.v1.max_deliver","id":"%d","stream":"s","consumer":"c","stream_seq":%d}`, i, i))
		for range 10 {
			put("noise", "x")
		}
	}
	<-j.PublishAsyncComplete()

	store := ProblemStore{Stream: "mixed", Subjects: problemSubjects}
	if err := readStore(ctx, j, &store); err != nil {
		t.Fatal(err)
	}
	got, more := store.Problems, store.More
	if store.Partial {
		t.Error("$JS.EVENT.ADVISORY.> takes all of them")
	}
	if len(got) != maxStoredProblems || !more || got[0].Seq != all || got[len(got)-1].Seq != all-maxStoredProblems+1 {
		t.Errorf("%d problems, more %v, first %+v", len(got), more, got[0])
	}
}

func TestProblemLogKeepsTheNewest(t *testing.T) {
	l := &problemLog{}
	for i := uint64(1); i <= maxLiveProblems+5; i++ {
		l.add(Problem{Seq: i})
	}
	got := l.snapshot()
	if got.Seen != maxLiveProblems+5 || len(got.Live) != maxLiveProblems || got.Live[0].Seq != maxLiveProblems+5 {
		t.Errorf("seen %d, kept %d, newest %d", got.Seen, len(got.Live), got.Live[0].Seq)
	}
}

// Sent again as it was, this message would be dropped as a duplicate.
func TestResendIsANewMessage(t *testing.T) {
	m := streamManager(t, "s")
	ctx := context.Background()
	body := []byte{0, 1, 0xff, 0xfe}
	_, err := m.PublishStored(ctx, "s.a", body, nats.Header{"Nats-Msg-Id": {"one"}, "Nats-Expected-Last-Sequence": {"0"}, "Trace": {"t"}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := m.ResendMsg(ctx, "s", 1)
	if err != nil {
		t.Fatal(err)
	}
	if got.Stream != "s" || got.Seq != 2 || len(got.Dropped) != 2 {
		t.Errorf("%+v", got)
	}
	msg, err := m.StreamMessage(ctx, "s", 2)
	if err != nil || msg == nil {
		t.Fatal(msg, err)
	}
	if !bytes.Equal(msg.Data, body) || msg.Subject != "s.a" || len(msg.Headers) != 1 || msg.Headers["Trace"][0] != "t" {
		t.Errorf("%+v", msg)
	}

	if err := m.DeleteStreamMsg(ctx, "s", 1); err != nil {
		t.Fatal(err)
	}
	if msg, err := m.StreamMessage(ctx, "s", 1); msg != nil || err != nil {
		t.Errorf("a deleted message gave %+v, %v", msg, err)
	}
	if _, err := m.ResendMsg(ctx, "s", 1); err == nil {
		t.Error("sent a message that is gone")
	}
}

func TestProblemsSaysWhenItMayNotListen(t *testing.T) {
	s, err := server.NewServer(&server.Options{
		Host: "127.0.0.1", Port: -1, NoLog: true, NoSigs: true,
		Users: []*server.User{{Username: "u", Password: "p", Permissions: &server.Permissions{
			Subscribe: &server.SubjectPermission{Deny: []string{"$JS.EVENT.>"}},
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	go s.Start()
	if !s.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats-server did not start")
	}
	t.Cleanup(s.Shutdown)
	m := New(nopSink{})
	if err := m.Connect(s.ClientURL(), AuthOptions{User: "u", Pass: "p"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Disconnect)
	eventually(t, "the refusal", func() bool {
		got, err := m.Problems(context.Background(), true)
		return err == nil && strings.Contains(got.WatchErr, "may not subscribe")
	})
	// No JetStream on this server either
	if got, err := m.Problems(context.Background(), false); err != nil || got.StoreErr == "" {
		t.Errorf("without JetStream: %+v, %v", got, err)
	}
}

// A leaf node's server reports its failures to the hub's clients as well. The
// domain is all that says the sequence number belongs to another stream "s".
func TestAProblemNamesItsDomain(t *testing.T) {
	start := func(o *server.Options) *server.Server {
		t.Helper()
		o.Host, o.Port, o.NoLog, o.NoSigs, o.JetStream, o.StoreDir = "127.0.0.1", -1, true, true, true, t.TempDir()
		s, err := server.NewServer(o)
		if err != nil {
			t.Fatal(err)
		}
		go s.Start()
		if !s.ReadyForConnections(5 * time.Second) {
			t.Fatal("nats-server did not start")
		}
		t.Cleanup(s.Shutdown)
		return s
	}
	hubOpts := &server.Options{ServerName: "hub", JetStreamDomain: "hub"}
	hubOpts.LeafNode.Host, hubOpts.LeafNode.Port = "127.0.0.1", -1
	hub := start(hubOpts)
	remote := &url.URL{Scheme: "nats-leaf", Host: fmt.Sprintf("127.0.0.1:%d", hubOpts.LeafNode.Port)}
	leafOpts := &server.Options{ServerName: "leaf", JetStreamDomain: "leaf"}
	leafOpts.LeafNode.Remotes = []*server.RemoteLeafOpts{{URLs: []*url.URL{remote}}}
	leaf := start(leafOpts)
	eventually(t, "the leaf connection", func() bool { return hub.NumLeafNodes() == 1 })

	connect := func(s *server.Server) *Manager {
		m := New(nopSink{})
		if err := m.ConnectWith(s.ClientURL(), nil); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(m.Disconnect)
		return m
	}
	onHub, onLeaf := connect(hub), connect(leaf)
	ctx := context.Background()
	if err := onLeaf.CreateStream(ctx, jetstream.StreamConfig{Name: "s", Subjects: []string{"s.>"}}); err != nil {
		t.Fatal(err)
	}
	failTwo(t, onLeaf)
	for _, c := range []struct {
		m   *Manager
		own string
	}{{onLeaf, "leaf"}, {onHub, "hub"}} {
		var got *Problems
		eventually(t, c.own+" hearing of both", func() bool {
			var err error
			got, err = c.m.Problems(ctx, false)
			return err == nil && got.Seen == 2
		})
		if got.Domain != c.own || got.Live[0].Domain != "leaf" {
			t.Errorf("connected to %s: domain %q, failure in %q", c.own, got.Domain, got.Live[0].Domain)
		}
	}
}

func TestEndlessConsumers(t *testing.T) {
	m := streamManager(t, "a", "b")
	ctx := context.Background()
	j, err := m.js()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		stream string
		cfg    jetstream.ConsumerConfig
	}{
		{"a", jetstream.ConsumerConfig{Durable: "quiet", AckPolicy: jetstream.AckExplicitPolicy}},
		{"a", jetstream.ConsumerConfig{Durable: "limited", AckPolicy: jetstream.AckExplicitPolicy, MaxDeliver: 5}},
		{"a", jetstream.ConsumerConfig{Durable: "noack", AckPolicy: jetstream.AckNonePolicy}},
		{"b", jetstream.ConsumerConfig{Durable: "looping", AckPolicy: jetstream.AckExplicitPolicy}},
	} {
		if _, err := j.CreateConsumer(ctx, c.stream, c.cfg); err != nil {
			t.Fatal(err)
		}
	}
	publish(t, m, "b.x")
	looping, err := j.Consumer(ctx, "b", "looping")
	if err != nil {
		t.Fatal(err)
	}
	cc, err := looping.Consume(func(msg jetstream.Msg) { msg.NakWithDelay(50 * time.Millisecond) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cc.Stop)

	var got []Endless
	eventually(t, "the retry", func() bool {
		if got, err = m.EndlessConsumers(ctx); err != nil {
			t.Fatal(err)
		}
		return len(got) > 0 && got[0].Retrying > 0
	})
	if len(got) != 2 || got[0].Consumer != "looping" || got[0].Retrying != 1 || got[1].Consumer != "quiet" {
		t.Errorf("%+v", got)
	}
}
