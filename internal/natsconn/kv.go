package natsconn

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// js returns a JetStream handle, created once per connection.
func (m *Manager) js() (jetstream.JetStream, error) {
	nc, err := m.conn()
	if err != nil {
		return nil, err
	}

	m.mu.RLock()
	j := m.jsHandle
	m.mu.RUnlock()
	if j != nil {
		return j, nil
	}

	j, err = jetstream.New(nc)
	if err != nil {
		return nil, fmt.Errorf("JetStream is not available on this server: %w", err)
	}
	m.mu.Lock()
	m.jsHandle = j
	m.mu.Unlock()
	return j, nil
}

// kvHandle returns a bucket's handle, looking the bucket up the first time.
func (m *Manager) kvHandle(ctx context.Context, bucket string) (jetstream.KeyValue, error) {
	m.mu.RLock()
	kv := m.kvBuckets[bucket]
	m.mu.RUnlock()
	if kv != nil {
		return kv, nil
	}
	return m.lookupKv(ctx, bucket)
}

func (m *Manager) lookupKv(ctx context.Context, bucket string) (jetstream.KeyValue, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	kv, err := j.KeyValue(ctx, bucket)
	if err != nil {
		if errors.Is(err, jetstream.ErrBucketNotFound) {
			return nil, fmt.Errorf("bucket %q not found", bucket)
		}
		return nil, fmt.Errorf("failed to open bucket %q: %w", bucket, err)
	}
	m.mu.Lock()
	// Not if the connection was replaced meanwhile: the handle is bound to
	// the one it was looked up on.
	if m.jsHandle == j {
		m.kvBuckets[bucket] = kv
	}
	m.mu.Unlock()
	return kv, nil
}

// ============================================================================
// BUCKETS
// ============================================================================

func (m *Manager) KvBuckets(ctx context.Context) ([]string, error) {
	j, err := m.js()
	if err != nil {
		return nil, err
	}
	// Always a slice so the UI renders "0 buckets" rather than choking on null.
	names := []string{}
	lister := j.KeyValueStoreNames(ctx)
	for name := range lister.Name() {
		names = append(names, name)
	}
	if err := lister.Error(); err != nil {
		return nil, fmt.Errorf("failed to list KV buckets: %w", err)
	}
	return names, nil
}

func (m *Manager) CreateKvBucket(ctx context.Context, cfg jetstream.KeyValueConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.CreateKeyValue(ctx, cfg); err != nil {
		if errors.Is(err, jetstream.ErrBucketExists) {
			return fmt.Errorf("bucket %q already exists", cfg.Bucket)
		}
		return fmt.Errorf("failed to create bucket: %w", err)
	}
	return nil
}

// UpdateKvBucket changes an existing bucket's configuration.
//
// The old browser client had to reach around the KV abstraction and edit the
// underlying KV_<bucket> stream by hand. nats.go exposes the operation
// directly, so that indirection is gone.
func (m *Manager) UpdateKvBucket(ctx context.Context, cfg jetstream.KeyValueConfig) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if _, err := j.UpdateKeyValue(ctx, cfg); err != nil {
		return fmt.Errorf("failed to update bucket: %w", err)
	}
	return nil
}

// OpenKvBucket checks that a bucket exists. It selects nothing, because other
// windows share this Manager. It always asks the server, so a bucket that was
// deleted and made again gets a fresh handle.
func (m *Manager) OpenKvBucket(ctx context.Context, bucket string) error {
	_, err := m.lookupKv(ctx, bucket)
	return err
}

// KvBucketStatus is a bucket's configuration and size.
type KvBucketStatus struct {
	Config KvBucketConfig `json:"config"`
	Values uint64         `json:"values"`
	Bytes  uint64         `json:"bytes"`
}

// KvBucketConfig is the library's config with storage always spelled out. Its
// own tag has omitempty, and file storage is the zero value, so a file bucket
// would otherwise not say what it is.
type KvBucketConfig struct {
	jetstream.KeyValueConfig
	Storage jetstream.StorageType `json:"storage"`
}

// KvStatus reports a bucket's configuration and size.
//
// The config is the whole of it, because an update replaces the whole of it:
// a field left out here is one the next edit silently resets.
func (m *Manager) KvStatus(ctx context.Context, bucket string) (*KvBucketStatus, error) {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return nil, err
	}
	st, err := kv.Status(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to read bucket status: %w", err)
	}
	cfg := st.Config()
	return &KvBucketStatus{
		Config: KvBucketConfig{KeyValueConfig: cfg, Storage: cfg.Storage},
		Values: st.Values(),
		Bytes:  st.Bytes(),
	}, nil
}

func (m *Manager) DestroyKvBucket(ctx context.Context, bucket string) error {
	j, err := m.js()
	if err != nil {
		return err
	}
	if err := j.DeleteKeyValue(ctx, bucket); err != nil {
		return fmt.Errorf("failed to delete bucket %q: %w", bucket, err)
	}

	// Drop a handle to the bucket we just destroyed rather than leaving a
	// stale one that fails confusingly on the next key operation.
	m.mu.Lock()
	delete(m.kvBuckets, bucket)
	m.mu.Unlock()
	m.stopKvWatches(bucket)
	return nil
}

// ============================================================================
// WATCH
// ============================================================================

type kvWatch struct {
	bucket  string
	watcher jetstream.KeyWatcher
}

// StopKvWatch ends one watch. An ID that is not running is not an error: the
// bucket or the connection may have gone first.
func (m *Manager) StopKvWatch(id uint64) {
	m.mu.Lock()
	w, ok := m.kvWatches[id]
	delete(m.kvWatches, id)
	m.mu.Unlock()
	if ok {
		_ = w.watcher.Stop()
	}
}

// stopKvWatches ends every watch on a bucket, or on all of them for "".
func (m *Manager) stopKvWatches(bucket string) {
	m.mu.RLock()
	var ids []uint64
	for id, w := range m.kvWatches {
		if bucket == "" || w.bucket == bucket {
			ids = append(ids, id)
		}
	}
	m.mu.RUnlock()
	for _, id := range ids {
		m.StopKvWatch(id)
	}
}

// WatchKvBucket streams a bucket's key changes to the sink until StopKvWatch
// is called with the ID it returns, or the connection drops.
//
// Each window starts its own, even on the same bucket, because the replay of
// existing keys is what fills that window's list. Every window hears every
// watch; one that already has the key ignores it.
func (m *Manager) WatchKvBucket(ctx context.Context, bucket string) (uint64, error) {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return 0, err
	}

	// context.Background, not the request context: the watcher outlives the
	// HTTP request that started it.
	//
	// MetaOnly because the key list only needs names and operations. Without
	// it the replay downloads every value in the bucket to throw it away.
	w, err := kv.WatchAll(context.Background(), jetstream.MetaOnly())
	if err != nil {
		return 0, fmt.Errorf("failed to watch bucket: %w", err)
	}

	m.mu.Lock()
	m.nextWatch++
	id := m.nextWatch
	m.kvWatches[id] = kvWatch{bucket: bucket, watcher: w}
	m.mu.Unlock()

	go func() {
		// The channel also closes when the connection does
		defer m.StopKvWatch(id)
		for e := range w.Updates() {
			// WatchAll sends a nil once the initial replay is done; it marks
			// the boundary between existing keys and live changes, and is not
			// an update in its own right.
			if e == nil {
				continue
			}
			m.sink.KvChange(e.Bucket(), e.Key(), kvOpName(e.Operation()))
		}
	}()
	return id, nil
}

// kvOpName returns the operation as it appears on the wire.
//
// KeyValueOp.String() gives Go-flavoured names ("KeyValueDeleteOp"); the
// values NATS actually puts in the KV-Operation header - and that the nats CLI
// and every other client show - are PUT, DEL and PURGE. The UI keys off those.
func kvOpName(op jetstream.KeyValueOp) string {
	switch op {
	case jetstream.KeyValuePut:
		return "PUT"
	case jetstream.KeyValueDelete:
		return "DEL"
	case jetstream.KeyValuePurge:
		return "PURGE"
	default:
		return "UNKNOWN"
	}
}

// ============================================================================
// KEYS
// ============================================================================

type KvEntry struct {
	Key       string    `json:"key"`
	Value     []byte    `json:"-"`
	Revision  uint64    `json:"revision"`
	Created   time.Time `json:"created"`
	Operation string    `json:"operation"`
}

func (m *Manager) KvGet(ctx context.Context, bucket, key string) (*KvEntry, error) {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return nil, err
	}
	e, err := kv.Get(ctx, key)
	if err != nil {
		if errors.Is(err, jetstream.ErrKeyNotFound) {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to get key %q: %w", key, err)
	}
	return &KvEntry{
		Key:       e.Key(),
		Value:     e.Value(),
		Revision:  e.Revision(),
		Created:   e.Created(),
		Operation: kvOpName(e.Operation()),
	}, nil
}

func (m *Manager) KvHistory(ctx context.Context, bucket, key string) ([]*KvEntry, error) {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return nil, err
	}
	hist, err := kv.History(ctx, key)
	if err != nil {
		if errors.Is(err, jetstream.ErrKeyNotFound) {
			return []*KvEntry{}, nil
		}
		return nil, fmt.Errorf("failed to get history for %q: %w", key, err)
	}

	// Newest first, matching how the UI lists revisions.
	out := make([]*KvEntry, 0, len(hist))
	for i := len(hist) - 1; i >= 0; i-- {
		e := hist[i]
		out = append(out, &KvEntry{
			Key:       e.Key(),
			Value:     e.Value(),
			Revision:  e.Revision(),
			Created:   e.Created(),
			Operation: kvOpName(e.Operation()),
		})
	}
	return out, nil
}

// KvConflictError is a conditional write that found the key somewhere other
// than where the caller last saw it. Current is the revision it is at now, or
// 0 when it does not exist - never written, deleted or purged - which is
// exactly the state a create-only write expects.
type KvConflictError struct {
	Key      string
	Expected uint64
	Current  uint64
}

func (e *KvConflictError) Error() string {
	switch {
	case e.Expected == 0:
		return fmt.Sprintf("key %q already exists (revision %d)", e.Key, e.Current)
	case e.Current == 0:
		return fmt.Sprintf("key %q was deleted after revision %d was loaded", e.Key, e.Expected)
	default:
		return fmt.Sprintf("key %q changed after revision %d was loaded - it is now at revision %d",
			e.Key, e.Expected, e.Current)
	}
}

// KvPut writes a key.
//
// last makes the write conditional, which is what stops an editor silently
// discarding someone else's change: open a key at revision 5, someone writes
// 6, and an unconditional save would replace 6 without either side knowing.
//
//   - nil writes unconditionally.
//   - 0 writes only if the key does not exist. A deleted key counts as not
//     existing - jetstream's Create handles the tombstone itself.
//   - anything else writes only if that is still the key's latest revision.
//
// Both refusals come back as *KvConflictError carrying the revision the key
// is at now, so the caller can offer to overwrite that one specifically.
func (m *Manager) KvPut(ctx context.Context, bucket, key string, value []byte, last *uint64) (uint64, error) {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return 0, err
	}

	var rev uint64
	switch {
	case last == nil:
		rev, err = kv.Put(ctx, key, value)
	case *last == 0:
		rev, err = kv.Create(ctx, key, value)
	default:
		rev, err = kv.Update(ctx, key, value, *last)
	}
	if err == nil {
		return rev, nil
	}

	// Both sentinels, because the two calls report a conflict differently:
	// Update wraps ErrKeyRevisionMismatch and Create wraps ErrKeyExists. Do
	// not match on ErrKeyExists alone - on a replicated bucket a failed
	// Update carries a different error code and would not match it.
	if last != nil && (errors.Is(err, jetstream.ErrKeyRevisionMismatch) || errors.Is(err, jetstream.ErrKeyExists)) {
		conflict := &KvConflictError{Key: key, Expected: *last}
		if e, gerr := kv.Get(ctx, key); gerr == nil {
			conflict.Current = e.Revision()
		}
		return 0, conflict
	}
	return 0, fmt.Errorf("failed to put key %q: %w", key, err)
}

func (m *Manager) KvDelete(ctx context.Context, bucket, key string) error {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return err
	}
	if err := kv.Delete(ctx, key); err != nil {
		return fmt.Errorf("failed to delete key %q: %w", key, err)
	}
	return nil
}

// KvPurge removes the key and its revision history. Delete only writes a
// tombstone and leaves history in place.
func (m *Manager) KvPurge(ctx context.Context, bucket, key string) error {
	kv, err := m.kvHandle(ctx, bucket)
	if err != nil {
		return err
	}
	if err := kv.Purge(ctx, key); err != nil {
		return fmt.Errorf("failed to purge key %q: %w", key, err)
	}
	return nil
}
