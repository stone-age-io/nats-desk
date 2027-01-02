package natsconn

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

func seqs(t *testing.T, m *Manager, since time.Time) []uint64 {
	t.Helper()
	msgs, err := m.StreamMessageRange(context.Background(), "s", 1, 1000, since, "", 200)
	if err != nil {
		t.Fatal(err)
	}
	out := []uint64{}
	for _, msg := range msgs {
		out = append(out, msg.Seq)
	}
	return out
}

func TestPurgeTakesOnlyWhatWasAskedFor(t *testing.T) {
	m := streamManager(t, "s")
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		publish(t, m, "s.a")
		publish(t, m, "s.b")
	}
	for _, c := range []struct {
		name string
		req  jetstream.StreamPurgeRequest
		want uint64
		left int
	}{
		{"nothing matches", jetstream.StreamPurgeRequest{Subject: "s.typo"}, 0, 10},
		{"before a sequence", jetstream.StreamPurgeRequest{Sequence: 3}, 2, 8},
		{"a subject", jetstream.StreamPurgeRequest{Subject: "s.a"}, 4, 4},
		{"all but the newest", jetstream.StreamPurgeRequest{Keep: 1}, 3, 1},
		{"everything", jetstream.StreamPurgeRequest{}, 1, 0},
	} {
		n, err := m.PurgeStream(ctx, "s", c.req)
		if err != nil || n != c.want {
			t.Errorf("%s: purged %d, %v, want %d", c.name, n, err, c.want)
		}
		if left := len(seqs(t, m, time.Time{})); left != c.left {
			t.Errorf("%s: %d left, want %d", c.name, left, c.left)
		}
	}
	if _, err := m.PurgeStream(ctx, "s", jetstream.StreamPurgeRequest{Sequence: 2, Keep: 2}); err == nil {
		t.Error("the server's refusal was not reported")
	}
	if _, err := m.PurgeStream(ctx, "none", jetstream.StreamPurgeRequest{}); err == nil {
		t.Error("purging a stream that does not exist worked")
	}
}

func TestDeleteStreamMsg(t *testing.T) {
	m := streamManager(t, "s")
	for i := 0; i < 3; i++ {
		publish(t, m, "s.a")
	}
	if err := m.DeleteStreamMsg(context.Background(), "s", 2); err != nil {
		t.Fatal(err)
	}
	if got := seqs(t, m, time.Time{}); len(got) != 2 || got[0] != 3 || got[1] != 1 {
		t.Errorf("left %v, want [3 1]", got)
	}
	if err := m.DeleteStreamMsg(context.Background(), "s", 2); err == nil {
		t.Error("deleting a message twice worked")
	}
}

func TestMessageRangeSinceATime(t *testing.T) {
	m := streamManager(t, "s")
	publish(t, m, "s.a")
	publish(t, m, "s.a")
	time.Sleep(20 * time.Millisecond)
	mid := time.Now()
	time.Sleep(20 * time.Millisecond)
	publish(t, m, "s.a")

	if got := seqs(t, m, mid); len(got) != 1 || got[0] != 3 {
		t.Errorf("since the middle = %v, want [3]", got)
	}
	if got := seqs(t, m, mid.Add(-time.Hour)); len(got) != 3 {
		t.Errorf("since before the first = %v, want all 3", got)
	}
	start := time.Now()
	if got := seqs(t, m, mid.Add(time.Hour)); len(got) != 0 {
		t.Errorf("since the future = %v, want none", got)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("an empty range took %s", took)
	}
}

func TestPublishStoredSaysWhatIsKnown(t *testing.T) {
	old := storeTimeout
	storeTimeout = time.Second
	t.Cleanup(func() { storeTimeout = old })

	m := streamManager(t, "s")
	ctx := context.Background()
	h := nats.Header{"Nats-Msg-Id": {"one"}}
	ack, err := m.PublishStored(ctx, "s.a", []byte("x"), h)
	if err != nil || ack.Stream != "s" || ack.Sequence != 1 || ack.Duplicate {
		t.Fatalf("ack = %+v, %v", ack, err)
	}
	if ack, err = m.PublishStored(ctx, "s.a", []byte("x"), h); err != nil || !ack.Duplicate || ack.Sequence != 1 {
		t.Errorf("the same ID again = %+v, %v, want a duplicate of 1", ack, err)
	}

	nc, err := m.conn()
	if err != nil {
		t.Fatal(err)
	}
	listener, err := nc.SubscribeSync("plain.heard")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nc.Subscribe("plain.answered", func(msg *nats.Msg) { msg.Respond([]byte("hello")) }); err != nil {
		t.Fatal(err)
	}
	for subject, want := range map[string]string{
		"plain.nobody":   "no stream takes",
		"plain.heard":    "may still have received it",
		"plain.answered": "other than a stream",
	} {
		if _, err := m.PublishStored(ctx, subject, nil, nil); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", subject, err, want)
		}
	}
	if n, _, _ := listener.Pending(); n != 1 {
		t.Errorf("the listener got %d messages, want 1", n)
	}
}

func TestSubjectCountsAreWhatPurgeTakes(t *testing.T) {
	m := streamManager(t, "orders")
	ctx := context.Background()
	for subject, n := range map[string]int{"orders.eu": 1, "orders.eu.new": 3, "orders.eu.old": 2, "orders.us.new": 1} {
		for range n {
			publish(t, m, subject)
		}
	}

	all, err := m.StreamSubjects(ctx, "orders", "")
	if err != nil {
		t.Fatal(err)
	}
	if all.Total != 4 || all.LastSeq != 7 || all.Subjects["orders.eu"] != 1 || all.Subjects["orders.eu.new"] != 3 {
		t.Errorf("got %+v", all)
	}

	// A branch does not include the subject it hangs from
	eu, err := m.StreamSubjects(ctx, "orders", "orders.eu.>")
	if err != nil {
		t.Fatal(err)
	}
	var listed uint64
	for _, n := range eu.Subjects {
		listed += n
	}
	purged, err := m.PurgeStream(ctx, "orders", jetstream.StreamPurgeRequest{Subject: "orders.eu.>"})
	if err != nil {
		t.Fatal(err)
	}
	if listed != 5 || purged != listed {
		t.Errorf("listed %d messages, purged %d, want 5 of both", listed, purged)
	}

	none, err := m.StreamSubjects(ctx, "orders", "nothing.here")
	if err != nil || none.Subjects == nil || len(none.Subjects) != 0 {
		t.Errorf("no match gave %+v, %v", none, err)
	}
	if _, err := m.StreamSubjects(ctx, "gone", ""); err == nil {
		t.Error("a stream that does not exist gave no error")
	}
}

func TestPauseResumeAndResetConsumer(t *testing.T) {
	m := streamManager(t, "s")
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		publish(t, m, "s.a")
	}
	if err := m.CreateConsumer(ctx, "s", jetstream.ConsumerConfig{Durable: "c", AckPolicy: jetstream.AckExplicitPolicy}); err != nil {
		t.Fatal(err)
	}
	info := func() *jetstream.ConsumerInfo {
		t.Helper()
		i, err := m.ConsumerInfo(ctx, "s", "c")
		if err != nil {
			t.Fatal(err)
		}
		return i
	}

	if err := m.PauseConsumer(ctx, "s", "c", time.Hour); err != nil {
		t.Fatal(err)
	}
	if i := info(); !i.Paused || i.PauseRemaining < 59*time.Minute || i.PauseRemaining > time.Hour {
		t.Errorf("after pausing an hour: paused %v, %s left", i.Paused, i.PauseRemaining)
	}
	if err := m.ResumeConsumer(ctx, "s", "c"); err != nil {
		t.Fatal(err)
	}
	if info().Paused {
		t.Error("still paused after resuming")
	}
	if err := m.PauseConsumer(ctx, "s", "c", 0); err == nil {
		t.Error("a pause of no length was accepted")
	}
	if err := m.PauseConsumer(ctx, "s", "none", time.Hour); err == nil {
		t.Error("pausing a consumer that does not exist worked")
	}

	// Take all five, acknowledge the first two
	j, _ := m.js()
	c, err := j.Consumer(ctx, "s", "c")
	if err != nil {
		t.Fatal(err)
	}
	batch, err := c.Fetch(5, jetstream.FetchMaxWait(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for msg := range batch.Messages() {
		if n++; n <= 2 {
			if err := msg.DoubleAck(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	if i := info(); n != 5 || i.NumPending != 0 || i.NumAckPending != 3 {
		t.Fatalf("setup: fetched %d, pending %d, unacknowledged %d", n, i.NumPending, i.NumAckPending)
	}

	if seq, err := m.ResetConsumer(ctx, "s", "c", 0); err != nil || seq != 3 {
		t.Errorf("reset = %d, %v, want 3", seq, err)
	}
	if i := info(); i.NumPending != 3 || i.NumAckPending != 0 {
		t.Errorf("after a reset: pending %d, unacknowledged %d, want 3 and 0", i.NumPending, i.NumAckPending)
	}
	if seq, err := m.ResetConsumer(ctx, "s", "c", 1); err != nil || seq != 1 || info().NumPending != 5 {
		t.Errorf("reset to 1 = %d, %v, pending %d, want all 5", seq, err, info().NumPending)
	}
}
