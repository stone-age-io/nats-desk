package natsconn

import (
	"context"
	"fmt"
	"testing"
	"time"
)

type kvSink struct {
	nopSink
	changes chan [3]string
}

func (s kvSink) KvChange(bucket, key, op string) { s.changes <- [3]string{bucket, key, op} }

// The watch asks the server for headers only. A delete is told from a write by
// a header, so this checks that both kinds still arrive as what they are, in
// the replay and live, and that every key of a bigger bucket is replayed.
func TestWatchReportsEveryKeyAndDelete(t *testing.T) {
	m := kvManager(t)
	ctx := context.Background()

	const keys = 1000
	for i := 0; i < keys; i++ {
		put(t, m, fmt.Sprintf("k.%d", i), "value", nil)
	}
	if err := m.KvDelete(ctx, "cas", "k.0"); err != nil {
		t.Fatal(err)
	}
	if err := m.KvPurge(ctx, "cas", "k.1"); err != nil {
		t.Fatal(err)
	}

	sink := kvSink{changes: make(chan [3]string, 2*keys)}
	m.sink = sink
	if _, err := m.WatchKvBucket(ctx, "cas"); err != nil {
		t.Fatal(err)
	}
	next := func() (key, op string) {
		t.Helper()
		select {
		case c := <-sink.changes:
			if c[0] != "cas" {
				t.Fatalf("change is tagged with bucket %q, want cas", c[0])
			}
			return c[1], c[2]
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for a key change")
			return "", ""
		}
	}

	ops := map[string]string{}
	for len(ops) < keys {
		k, op := next()
		ops[k] = op
	}
	for i := 0; i < keys; i++ {
		want := "PUT"
		switch i {
		case 0:
			want = "DEL"
		case 1:
			want = "PURGE"
		}
		if k := fmt.Sprintf("k.%d", i); ops[k] != want {
			t.Errorf("%s replayed as %q, want %q", k, ops[k], want)
		}
	}

	put(t, m, "live", "value", nil)
	if k, op := next(); k != "live" || op != "PUT" {
		t.Errorf("live write arrived as %s %s", k, op)
	}
	if err := m.KvDelete(ctx, "cas", "live"); err != nil {
		t.Fatal(err)
	}
	if k, op := next(); k != "live" || op != "DEL" {
		t.Errorf("live delete arrived as %s %s", k, op)
	}
}
