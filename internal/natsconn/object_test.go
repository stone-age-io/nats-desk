package natsconn

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

func objectManager(t *testing.T) *Manager {
	t.Helper()
	m := kvManager(t)
	if err := m.CreateObjectBucket(context.Background(), jetstream.ObjectStoreConfig{Bucket: "files"}); err != nil {
		t.Fatal(err)
	}
	return m
}

func putObject(t *testing.T, m *Manager, name string, data []byte) *jetstream.ObjectInfo {
	t.Helper()
	info, err := m.PutObject(context.Background(), "files", name, bytes.NewReader(data), false)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func readObject(t *testing.T, m *Manager, name string) []byte {
	t.Helper()
	r, err := m.OpenObject(context.Background(), "files", name)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func shortIdle(t *testing.T, d time.Duration) {
	old := objectIdle
	objectIdle = d
	t.Cleanup(func() { objectIdle = old })
}

// A socket hands over a few KB at a time, and the library makes a message out
// of each read.
func TestUploadFillsItsChunks(t *testing.T) {
	m := objectManager(t)
	data := bytes.Repeat([]byte("0123456789abcdef"), 20000) // 320 KB, so 3 chunks
	info, err := m.PutObject(context.Background(), "files", "a", iotest.HalfReader(bytes.NewReader(data)), false)
	if err != nil {
		t.Fatal(err)
	}
	if info.Chunks != 3 {
		t.Errorf("stored in %d chunks, want 3", info.Chunks)
	}
	if !bytes.Equal(readObject(t, m, "a"), data) {
		t.Error("what came back is not what went in")
	}
}

func TestObjectNamesSurvive(t *testing.T) {
	m := objectManager(t)
	for _, name := range []string{"/lead//double", "../up", "spa ce?&#%.txt", "données.json"} {
		putObject(t, m, name, []byte(name))
		if got := readObject(t, m, name); string(got) != name {
			t.Errorf("%q came back as %q", name, got)
		}
	}
	list, err := m.Objects(context.Background(), "files")
	if err != nil || len(list) != 4 {
		t.Errorf("listed %d objects (%v), want 4", len(list), err)
	}
}

// An upload that is given up must leave no chunks behind, and must leave the
// object it was going to replace.
func TestAbandonedUploadLeavesNothing(t *testing.T) {
	m := objectManager(t)
	putObject(t, m, "a", []byte("old"))
	size := func() uint64 {
		list, err := m.ObjectBuckets(context.Background())
		if err != nil || len(list) != 1 {
			t.Fatal(list, err)
		}
		return list[0].Bytes
	}
	before := size()

	// As it happens for real: the request's context goes with its body
	ctx, cancel := context.WithCancel(context.Background())
	body := io.MultiReader(bytes.NewReader(make([]byte, 1<<20)), readerFunc(func([]byte) (int, error) {
		cancel()
		return 0, io.ErrUnexpectedEOF
	}))
	if _, err := m.PutObject(ctx, "files", "a", body, true); err == nil {
		t.Fatal("a cut-off upload was stored")
	}
	if after := size(); after != before {
		t.Errorf("bucket went from %d to %d bytes", before, after)
	}
	if got := readObject(t, m, "a"); string(got) != "old" {
		t.Errorf("the old object is now %d bytes", len(got))
	}
}

func TestDisconnectingCleansUpAnUpload(t *testing.T) {
	m := objectManager(t)
	nc, err := m.conn()
	if err != nil {
		t.Fatal(err)
	}
	url := nc.ConnectedUrl()

	started, result := make(chan struct{}), make(chan error, 1)
	sent := 0
	endless := readerFunc(func(p []byte) (int, error) {
		if sent += len(p); sent > 2<<20 && started != nil {
			close(started)
			started = nil
		}
		time.Sleep(time.Millisecond)
		return len(p), nil
	})
	wait := started
	go func() {
		_, err := m.PutObject(context.Background(), "files", "a", endless, false)
		result <- err
	}()
	<-wait
	m.Disconnect()
	if err := <-result; err == nil {
		t.Error("the upload claims to have finished")
	}

	if err := m.ConnectWith(url, nil); err != nil {
		t.Fatal(err)
	}
	list, err := m.ObjectBuckets(context.Background())
	if err != nil || len(list) != 1 || list[0].Bytes != 0 {
		t.Errorf("left behind: %+v %v", list, err)
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func TestReplacingHasToBeAskedFor(t *testing.T) {
	m := objectManager(t)
	putObject(t, m, "a", []byte("one"))
	ctx := context.Background()
	if _, err := m.PutObject(ctx, "files", "a", strings.NewReader("two"), false); !errors.Is(err, ErrObjectExists) {
		t.Fatalf("got %v, want ErrObjectExists", err)
	}
	if _, err := m.PutObject(ctx, "files", "a", strings.NewReader("two"), true); err != nil {
		t.Fatal(err)
	}
	if got := readObject(t, m, "a"); string(got) != "two" {
		t.Errorf("got %q", got)
	}
}

// The library allows 5 seconds for a whole download unless told otherwise. The
// limit here is on one wait, so a download may take many times as long as it.
func TestSlowDownloadIsNotCutOff(t *testing.T) {
	m := objectManager(t)
	data := bytes.Repeat([]byte("x"), 1<<20)
	putObject(t, m, "a", data)
	shortIdle(t, 300*time.Millisecond)

	r, err := m.OpenObject(context.Background(), "files", "a")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	var got, reads int
	buf := make([]byte, 200<<10)
	for {
		n, err := r.Read(buf)
		got += n
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("after %d bytes: %v", got, err)
		}
		// Longer than the limit, and more than once
		if reads++; reads <= 2 {
			time.Sleep(400 * time.Millisecond)
		}
	}
	if got != len(data) {
		t.Errorf("read %d of %d bytes", got, len(data))
	}
}

func TestMissingContentTimesOut(t *testing.T) {
	m := objectManager(t)
	info := putObject(t, m, "a", []byte("gone soon"))
	j, _ := m.js()
	s, err := j.Stream(context.Background(), "OBJ_files")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Purge(context.Background(), jetstream.WithPurgeSubject("$O.files.C."+info.NUID)); err != nil {
		t.Fatal(err)
	}
	shortIdle(t, 300*time.Millisecond)
	r, err := m.OpenObject(context.Background(), "files", "a")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	start := time.Now()
	if b, err := io.ReadAll(r); err == nil {
		t.Errorf("read %q from an object with no content", b)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("took %v to give up", took)
	}
}

func TestLinksAreFollowedOnce(t *testing.T) {
	m := objectManager(t)
	ctx := context.Background()
	info := putObject(t, m, "real", []byte("content"))
	_, s, err := m.objectStore(ctx, "files")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddLink(ctx, "link", info); err != nil {
		t.Fatal(err)
	}
	if got := readObject(t, m, "link"); string(got) != "content" {
		t.Errorf("the link gave %q", got)
	}
	if err := m.DeleteObject(ctx, "files", "real"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.OpenObject(ctx, "files", "link"); !errors.Is(err, jetstream.ErrObjectNotFound) {
		t.Errorf("a dangling link gave %v", err)
	}
}

func TestEditingAnObjectBucketKeepsItsConfig(t *testing.T) {
	m := kvManager(t)
	ctx := context.Background()
	if err := m.CreateObjectBucket(ctx, jetstream.ObjectStoreConfig{
		Bucket: "full", TTL: time.Hour, MaxBytes: 1 << 20, Compression: true, Metadata: map[string]string{"owner": "ops"},
	}); err != nil {
		t.Fatal(err)
	}
	st, err := m.ObjectBucketConfig(ctx, "full")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(st)
	var cfg jetstream.ObjectStoreConfig
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Description = "edited"
	if err := m.UpdateObjectBucket(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	got, err := m.ObjectBucketConfig(ctx, "full")
	if err != nil {
		t.Fatal(err)
	}
	if got.Description != "edited" || got.TTL != time.Hour || got.MaxBytes != 1<<20 || !got.Compression ||
		got.Metadata["owner"] != "ops" {
		t.Errorf("the edit changed more than the description: %+v", got)
	}
}

func TestFullBucketRefusesAndKeepsWhatItHas(t *testing.T) {
	m := kvManager(t)
	ctx := context.Background()
	if err := m.CreateObjectBucket(ctx, jetstream.ObjectStoreConfig{Bucket: "files", MaxBytes: 300 << 10}); err != nil {
		t.Fatal(err)
	}
	putObject(t, m, "a", make([]byte, 100<<10))
	if _, err := m.PutObject(ctx, "files", "b", bytes.NewReader(make([]byte, 1<<20)), false); err == nil {
		t.Fatal("stored more than the bucket holds")
	}
	if list, err := m.ObjectBuckets(ctx); err != nil || list[0].Bytes > 110<<10 {
		t.Errorf("the failed upload left chunks behind: %+v %v", list, err)
	}
	if got := readObject(t, m, "a"); len(got) != 100<<10 {
		t.Errorf("a is now %d bytes", len(got))
	}
}
