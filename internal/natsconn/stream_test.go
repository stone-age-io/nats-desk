package natsconn

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

func streamManager(t *testing.T, names ...string) *Manager {
	t.Helper()
	m := kvManager(t)
	for _, n := range names {
		err := m.CreateStream(context.Background(), jetstream.StreamConfig{Name: n, Subjects: []string{n + ".>"}})
		if err != nil {
			t.Fatal(err)
		}
	}
	return m
}

func publish(t *testing.T, m *Manager, subject string) {
	t.Helper()
	j, err := m.js()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := j.Publish(context.Background(), subject, []byte("x")); err != nil {
		t.Fatal(err)
	}
}

// A fetch for more messages than exist waits out its timeout, so every load of
// the last 50 used to take 3 seconds. Each of these has fewer messages than it
// has room for.
func TestMessageRangeDoesNotWait(t *testing.T) {
	m := streamManager(t, "s")
	for i := 0; i < 100; i++ {
		publish(t, m, fmt.Sprintf("s.%d", i%10))
	}
	// A gap, so the range spans more sequences than it has messages
	j, _ := m.js()
	s, err := j.Stream(context.Background(), "s")
	if err != nil {
		t.Fatal(err)
	}
	for seq := uint64(60); seq < 70; seq++ {
		if err := s.DeleteMsg(context.Background(), seq); err != nil {
			t.Fatal(err)
		}
	}

	for _, c := range []struct {
		name        string
		start, end  uint64
		filter      string
		max, want   int
		first, last uint64 // the newest and oldest sequence, newest first
	}{
		{"the last 20", 81, 100, "", 200, 20, 100, 81},
		{"the middle", 11, 20, "", 200, 10, 20, 11},
		{"across a gap to the end", 51, 100, "", 200, 40, 100, 51},
		{"across a gap, not to the end", 51, 80, "", 200, 20, 80, 51},
		{"filtered", 1, 100, "s.3", 200, 9, 94, 4},
		{"filtered, nothing matches", 1, 100, "s.none", 200, 0, 0, 0},
		{"past the end", 101, 150, "", 200, 0, 0, 0},
		{"end past the last", 91, 500, "", 200, 10, 100, 91},
		{"more than the cap", 1, 100, "", 5, 5, 5, 1},
	} {
		t0 := time.Now()
		got, err := m.StreamMessageRange(context.Background(), "s", c.start, c.end, c.filter, c.max)
		took := time.Since(t0)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if len(got) != c.want {
			t.Errorf("%s: got %d messages, want %d", c.name, len(got), c.want)
		} else if c.want > 0 && (got[0].Seq != c.first || got[len(got)-1].Seq != c.last) {
			t.Errorf("%s: got %d..%d, want %d..%d", c.name, got[0].Seq, got[len(got)-1].Seq, c.first, c.last)
		}
		if took > 2*time.Second {
			t.Errorf("%s: took %v", c.name, took)
		}
	}
}

type tailSink struct {
	nopSink
	msgs chan string
}

func (s tailSink) TailMessage(m TailMsg) { s.msgs <- m.TailID + " " + m.Subject }

// Two windows tailing used to share one tail, so either could end the other's
// and each was shown both streams.
func TestTailsAreIndependent(t *testing.T) {
	m := streamManager(t, "a", "b")
	ctx := context.Background()
	sink := tailSink{msgs: make(chan string, 16)}
	m.sink = sink

	expect := func(want ...string) {
		t.Helper()
		left := map[string]bool{}
		for _, w := range want {
			left[w] = true
		}
		for range want {
			select {
			case got := <-sink.msgs:
				if !left[got] {
					t.Fatalf("unexpected %q", got)
				}
				delete(left, got)
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out; still waiting for %v", left)
			}
		}
		select {
		case got := <-sink.msgs:
			t.Fatalf("one too many: %q", got)
		case <-time.After(200 * time.Millisecond):
		}
	}
	start := func(id, stream string) {
		t.Helper()
		if err := m.StartStreamTail(ctx, id, stream, ""); err != nil {
			t.Fatal(err)
		}
	}

	start("one", "a")
	start("two", "b")
	start("three", "a")
	publish(t, m, "a.1")
	publish(t, m, "b.1")
	expect("one a.1", "three a.1", "two b.1")

	m.StopStreamTail("one")
	m.StopStreamTail("one")
	publish(t, m, "a.2")
	publish(t, m, "b.2")
	expect("three a.2", "two b.2")

	m.Disconnect()
	m.mu.RLock()
	defer m.mu.RUnlock()
	if len(m.tails) != 0 {
		t.Errorf("%d tails left after a disconnect", len(m.tails))
	}
}
