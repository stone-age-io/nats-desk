package natsconn

import (
	"context"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// Every window shares one Manager. These stand in for two of them, one on
// bucket "cas" and one that opens "other".

func twoBuckets(t *testing.T) *Manager {
	t.Helper()
	m := kvManager(t)
	if err := m.CreateKvBucket(context.Background(), jetstream.KeyValueConfig{Bucket: "other"}); err != nil {
		t.Fatal(err)
	}
	return m
}

// There used to be one open bucket, so opening another in a second window sent
// the first window's next save there.
func TestOpeningABucketDoesNotRedirectWrites(t *testing.T) {
	m := twoBuckets(t)
	ctx := context.Background()

	put(t, m, "k", "one", nil)
	if err := m.OpenKvBucket(ctx, "other"); err != nil {
		t.Fatal(err)
	}
	put(t, m, "k", "two", nil)

	if e, err := m.KvGet(ctx, "cas", "k"); err != nil || e == nil || string(e.Value) != "two" {
		t.Errorf("cas has %v (err %v), want the second write", e, err)
	}
	if e, err := m.KvGet(ctx, "other", "k"); err != nil || e != nil {
		t.Errorf("other has %v (err %v), want nothing", e, err)
	}
	if _, err := m.KvPut(ctx, "missing", "k", nil, nil); err == nil {
		t.Error("a write to a bucket that does not exist succeeded")
	}
}

// Watches used to be one per connection too, so a second window opening a
// bucket froze the first one's key list.
func TestWatchesAreIndependent(t *testing.T) {
	m := twoBuckets(t)
	ctx := context.Background()
	sink := kvSink{changes: make(chan [3]string, 64)}
	m.sink = sink

	watch := func(bucket string) uint64 {
		t.Helper()
		id, err := m.WatchKvBucket(ctx, bucket)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	// expect waits for exactly these changes, in any order, and then for
	// quiet, so a watch that should have ended cannot go unnoticed.
	expect := func(want ...[3]string) {
		t.Helper()
		left := map[[3]string]int{}
		for _, w := range want {
			left[w]++
		}
		for range want {
			select {
			case c := <-sink.changes:
				if left[c] == 0 {
					t.Fatalf("unexpected change %v", c)
				}
				left[c]--
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out; still waiting for %v", left)
			}
		}
		select {
		case c := <-sink.changes:
			t.Fatalf("one change too many: %v", c)
		case <-time.After(200 * time.Millisecond):
		}
	}
	write := func(bucket, key string) {
		t.Helper()
		if _, err := m.KvPut(ctx, bucket, key, nil, nil); err != nil {
			t.Fatal(err)
		}
	}

	first, second := watch("cas"), watch("cas")
	watch("other")
	write("cas", "a")
	write("other", "b")
	expect([3]string{"cas", "a", "PUT"}, [3]string{"cas", "a", "PUT"}, [3]string{"other", "b", "PUT"})

	// One window leaves; the one still on the bucket keeps its updates
	m.StopKvWatch(first)
	m.StopKvWatch(first)
	write("cas", "c")
	expect([3]string{"cas", "c", "PUT"})

	// Deleting a bucket ends its own watches and no others
	if err := m.DestroyKvBucket(ctx, "other"); err != nil {
		t.Fatal(err)
	}
	write("cas", "d")
	expect([3]string{"cas", "d", "PUT"})

	m.Disconnect()
	m.mu.RLock()
	defer m.mu.RUnlock()
	if len(m.kvWatches) != 0 || len(m.kvBuckets) != 0 {
		t.Errorf("after a disconnect: %d watches and %d buckets left (last watch %d)",
			len(m.kvWatches), len(m.kvBuckets), second)
	}
}
