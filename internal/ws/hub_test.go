package ws

import (
	"encoding/json"
	"slices"
	"strconv"
	"testing"
)

// batchFrame splices pre-marshalled frames together by hand rather than
// re-encoding them, which is fast but means a mistake produces invalid JSON
// that only shows up as a silently ignored frame in the browser.
func TestBatchFrameIsValidJSON(t *testing.T) {
	batch := [][]byte{
		[]byte(`{"type":"msg","subject":"a.b","data":"aGk="}`),
		[]byte(`{"type":"msg","subject":"c.d","data":""}`),
	}

	var out struct {
		Type   string            `json:"type"`
		Frames []json.RawMessage `json:"frames"`
	}
	if err := json.Unmarshal(batchFrame(batch), &out); err != nil {
		t.Fatalf("batchFrame produced invalid JSON: %v", err)
	}
	if out.Type != "batch" {
		t.Errorf("type = %q, want %q", out.Type, "batch")
	}
	if len(out.Frames) != len(batch) {
		t.Fatalf("got %d frames, want %d", len(out.Frames), len(batch))
	}
	for i := range batch {
		if string(out.Frames[i]) != string(batch[i]) {
			t.Errorf("frame %d = %s, want %s", i, out.Frames[i], batch[i])
		}
	}
}

func TestBatchFrameSingle(t *testing.T) {
	b := batchFrame([][]byte{[]byte(`{"type":"msg"}`)})
	if !json.Valid(b) {
		t.Fatalf("invalid JSON for a single-frame batch: %s", b)
	}
}

// The cap is what stops a firehose reaching the renderer. Dropping must take
// from the front so the newest messages survive - a tail viewer wants the live
// edge - and must count what it dropped, because a silent gap in a message log
// is a lie.
func TestQueueDropsOldestAndCounts(t *testing.T) {
	c := &client{}
	total := maxBatch + 50
	for i := 0; i < total; i++ {
		c.queue([]byte{byte(i)})
	}

	batch, dropped := c.take()
	if len(batch) != maxBatch {
		t.Errorf("kept %d frames, want %d", len(batch), maxBatch)
	}
	if dropped != uint64(total-maxBatch) {
		t.Errorf("dropped = %d, want %d", dropped, total-maxBatch)
	}
	// The survivors must be the newest, so the first kept frame is the one
	// queued at index total-maxBatch.
	if got, want := batch[0][0], byte(total-maxBatch); got != want {
		t.Errorf("oldest kept frame = %d, want %d (newest should survive)", got, want)
	}

	// take() must reset, or the next window would re-report the same drops.
	batch, dropped = c.take()
	if batch != nil || dropped != 0 {
		t.Errorf("take() after drain = (%v, %d), want (nil, 0)", batch, dropped)
	}
}

// Opening a bucket replays every key at once. Key changes used to go through
// the 64-frame control channel, which dropped what did not fit, and a bucket
// of 2500 keys listed 973 of them.
func TestKvChangesAreNeverDropped(t *testing.T) {
	h := NewHub(nil)
	c := &client{ctrl: make(chan []byte, ctrlBuffer)}
	h.clients[c] = struct{}{}

	const total = 5000
	for i := 0; i < total; i++ {
		h.KvChange("policy", strconv.Itoa(i), "PUT")
	}
	got := c.takeKv()
	if len(got) != total {
		t.Fatalf("kept %d changes, want %d", len(got), total)
	}
	for i, ch := range got {
		if ch.Key != strconv.Itoa(i) {
			t.Fatalf("change %d is for key %s: the replay order was lost", i, ch.Key)
		}
	}
	if left := c.takeKv(); len(left) != 0 {
		t.Errorf("%d changes left after a take, want none", len(left))
	}
}

// Only a key's latest operation matters to a list of names, so a key written
// in a loop must not grow the batch. The same key in another bucket is a
// different key.
func TestKvChangesCollapsePerKey(t *testing.T) {
	c := &client{}
	for i := 0; i < 1000; i++ {
		c.queueKv(kvChange{"a", "busy", "PUT"})
	}
	c.queueKv(kvChange{"b", "busy", "PUT"})
	c.queueKv(kvChange{"a", "busy", "DEL"})

	want := []kvChange{{"a", "busy", "DEL"}, {"b", "busy", "PUT"}}
	if got := c.takeKv(); !slices.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestProblemCountsCollapseToTheLatest(t *testing.T) {
	h := NewHub(nil)
	c := &client{}
	h.clients[c] = struct{}{}
	for i := uint64(1); i <= 5000; i++ {
		h.ProblemsSeen(i)
	}
	if n := c.takeProblems(); n == nil || *n != 5000 {
		t.Fatalf("got %v, want 5000", n)
	}
	if c.takeProblems() != nil {
		t.Error("the count was sent twice")
	}
}
