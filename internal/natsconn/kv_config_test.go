package natsconn

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// An update replaces a bucket's whole config, so what the edit dialog is given
// has to be all of it. It once left out compression among others, and changing
// a description turned compression off.
func TestEditingABucketKeepsTheRestOfItsConfig(t *testing.T) {
	m := kvManager(t)
	ctx := context.Background()
	if err := m.CreateKvBucket(ctx, jetstream.KeyValueConfig{
		Bucket:         "full",
		History:        3,
		Compression:    true,
		LimitMarkerTTL: time.Hour,
		RePublish:      &jetstream.RePublish{Source: ">", Destination: "copy.>"},
		Metadata:       map[string]string{"owner": "ops"},
	}); err != nil {
		t.Fatal(err)
	}

	// The same trip the dialog makes: status to JSON, one change, and back.
	st, err := m.KvStatus(ctx, "full")
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(st.Config)
	if err != nil {
		t.Fatal(err)
	}
	var cfg jetstream.KeyValueConfig
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Description = "edited"
	if err := m.UpdateKvBucket(ctx, cfg); err != nil {
		t.Fatal(err)
	}

	st, err = m.KvStatus(ctx, "full")
	if err != nil {
		t.Fatal(err)
	}
	got := st.Config
	if got.Description != "edited" || got.History != 3 || !got.Compression ||
		got.LimitMarkerTTL != time.Hour || got.RePublish == nil || got.Metadata["owner"] != "ops" {
		t.Errorf("the edit changed more than the description: %+v", got)
	}
}

func TestBucketConfigAlwaysNamesItsStorage(t *testing.T) {
	m := kvManager(t)
	st, err := m.KvStatus(context.Background(), "cas")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(st.Config)
	var got map[string]any
	_ = json.Unmarshal(b, &got)
	if got["storage"] != "file" {
		t.Errorf("storage = %v, want file", got["storage"])
	}
}
