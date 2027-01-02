package natsconn

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// ErrObjectExists is returned when an upload would replace an object and was
// not told it may.
var ErrObjectExists = errors.New("an object with this name already exists")

// objectIdle is how long a transfer may make no progress. It is not a limit on
// how long one takes. A var so that the tests do not wait for it.
var objectIdle = 30 * time.Second

// objectJS is a JetStream handle that waits longer than the usual 5 seconds.
// An upload queues its chunks faster than a slow link carries them, and each
// one's wait for an answer starts when it is queued.
func (m *Manager) objectJS() (*nats.Conn, jetstream.JetStream, error) {
	nc, err := m.conn()
	if err != nil {
		return nil, nil, err
	}
	j, err := jetstream.New(nc, jetstream.WithDefaultTimeout(objectIdle))
	if err != nil {
		return nil, nil, fmt.Errorf("JetStream is not available on this server: %w", err)
	}
	return nc, j, nil
}

func (m *Manager) objectStore(ctx context.Context, bucket string) (*nats.Conn, jetstream.ObjectStore, error) {
	nc, j, err := m.objectJS()
	if err != nil {
		return nil, nil, err
	}
	s, err := j.ObjectStore(ctx, bucket)
	if errors.Is(err, jetstream.ErrBucketNotFound) {
		return nil, nil, fmt.Errorf("bucket %q not found", bucket)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("failed to open bucket %q: %w", bucket, err)
	}
	return nc, s, nil
}

// ============================================================================
// BUCKETS
// ============================================================================

// ObjectBucket is one line in the list of buckets.
type ObjectBucket struct {
	Name   string `json:"name"`
	Bytes  uint64 `json:"bytes"`
	Sealed bool   `json:"sealed"`
}

func (m *Manager) ObjectBuckets(ctx context.Context) ([]ObjectBucket, error) {
	_, j, err := m.objectJS()
	if err != nil {
		return nil, err
	}
	list := []ObjectBucket{}
	lister := j.ObjectStores(ctx)
	for st := range lister.Status() {
		list = append(list, ObjectBucket{Name: st.Bucket(), Bytes: st.Size(), Sealed: st.Sealed()})
	}
	if err := lister.Error(); err != nil {
		return nil, fmt.Errorf("failed to list object stores: %w", err)
	}
	return list, nil
}

func (m *Manager) CreateObjectBucket(ctx context.Context, cfg jetstream.ObjectStoreConfig) error {
	_, j, err := m.objectJS()
	if err != nil {
		return err
	}
	if _, err := j.CreateObjectStore(ctx, cfg); err != nil {
		if errors.Is(err, jetstream.ErrBucketExists) {
			return fmt.Errorf("bucket %q already exists", cfg.Bucket)
		}
		return fmt.Errorf("failed to create bucket: %w", err)
	}
	return nil
}

func (m *Manager) UpdateObjectBucket(ctx context.Context, cfg jetstream.ObjectStoreConfig) error {
	_, j, err := m.objectJS()
	if err != nil {
		return err
	}
	if _, err := j.UpdateObjectStore(ctx, cfg); err != nil {
		return fmt.Errorf("failed to update bucket: %w", err)
	}
	return nil
}

func (m *Manager) DestroyObjectBucket(ctx context.Context, bucket string) error {
	_, j, err := m.objectJS()
	if err != nil {
		return err
	}
	if err := j.DeleteObjectStore(ctx, bucket); err != nil {
		return fmt.Errorf("failed to delete bucket %q: %w", bucket, err)
	}
	return nil
}

// ObjectBucketConfig spells storage out, for the reason KvBucketConfig does.
type ObjectBucketConfig struct {
	jetstream.ObjectStoreConfig
	Storage jetstream.StorageType `json:"storage"`
}

// ObjectBucketConfig returns the whole config, because an update replaces the
// whole of it. The library's status leaves out the size limit and the
// placement, so those come from the stream.
func (m *Manager) ObjectBucketConfig(ctx context.Context, bucket string) (*ObjectBucketConfig, error) {
	_, j, err := m.objectJS()
	if err != nil {
		return nil, err
	}
	s, err := j.Stream(ctx, "OBJ_"+bucket)
	if err != nil {
		return nil, fmt.Errorf("failed to read bucket %q: %w", bucket, err)
	}
	c := s.CachedInfo().Config
	return &ObjectBucketConfig{
		ObjectStoreConfig: jetstream.ObjectStoreConfig{
			Bucket:      bucket,
			Description: c.Description,
			TTL:         c.MaxAge,
			MaxBytes:    c.MaxBytes,
			Replicas:    c.Replicas,
			Placement:   c.Placement,
			Compression: c.Compression != jetstream.NoCompression,
			Metadata:    c.Metadata,
		},
		Storage: c.Storage,
	}, nil
}

// ============================================================================
// OBJECTS
// ============================================================================

func (m *Manager) Objects(ctx context.Context, bucket string) ([]*jetstream.ObjectInfo, error) {
	_, s, err := m.objectStore(ctx, bucket)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, objectIdle)
	defer cancel()
	list, err := s.List(ctx)
	if errors.Is(err, jetstream.ErrNoObjectsFound) {
		return []*jetstream.ObjectInfo{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("failed to list objects: %w", err)
	}
	return list, nil
}

func (m *Manager) ObjectInfo(ctx context.Context, bucket, name string) (*jetstream.ObjectInfo, error) {
	_, s, err := m.objectStore(ctx, bucket)
	if err != nil {
		return nil, err
	}
	return objectInfo(ctx, s, name)
}

func objectInfo(ctx context.Context, s jetstream.ObjectStore, name string) (*jetstream.ObjectInfo, error) {
	info, err := s.GetInfo(ctx, name)
	if err != nil {
		return nil, fmt.Errorf("%q: %w", name, err)
	}
	return info, nil
}

func (m *Manager) DeleteObject(ctx context.Context, bucket, name string) error {
	_, s, err := m.objectStore(ctx, bucket)
	if err != nil {
		return err
	}
	if err := s.Delete(ctx, name); err != nil {
		return fmt.Errorf("failed to delete %q: %w", name, err)
	}
	return nil
}

// PutObject stores everything r holds. An object of the same name is kept
// until the new one is complete, and is only replaced when replace is set. The
// server has no conditional write for objects, so that is a check made before
// the upload and not a guarantee.
//
// Giving up is done by r returning an error, not through ctx. The library
// removes the chunks already stored when a read fails, and it does that on
// the context it was given, so a cancelled one would leave them behind, using
// up the bucket with nothing to show what they are.
func (m *Manager) PutObject(ctx context.Context, bucket, name string, r io.Reader, replace bool) (*jetstream.ObjectInfo, error) {
	ctx = context.WithoutCancel(ctx)
	nc, s, err := m.objectStore(ctx, bucket)
	if err != nil {
		return nil, err
	}
	meta := jetstream.ObjectMeta{Name: name}
	switch old, err := s.GetInfo(ctx, name); {
	case errors.Is(err, jetstream.ErrObjectNotFound):
	case err != nil:
		return nil, err
	case !replace:
		return nil, ErrObjectExists
	default:
		// New content, but still the same object to whoever described it
		meta.Description, meta.Headers, meta.Metadata = old.Description, old.Headers, old.Metadata
	}

	// The library's chunk size, unless this server takes only smaller messages
	chunk := uint32(128 * 1024)
	if limit := nc.MaxPayload(); limit > 0 && limit < int64(chunk) {
		chunk = uint32(limit)
	}
	meta.Opts = &jetstream.ObjectMetaOptions{ChunkSize: chunk}
	up := m.startUpload()
	defer m.endUpload(up)
	info, err := s.Put(ctx, meta, fullReader{r, up.stop})
	if err != nil {
		return nil, fmt.Errorf("failed to store %q: %w", name, err)
	}
	return info, nil
}

// fullReader fills the buffer it is given. The library makes a chunk of
// whatever one Read returns, and a read from a socket returns a few KB, which
// would make thousands of tiny messages out of one file.
//
// Not io.ReadFull, which reports a short last chunk with the same error that
// an upload cut off half way gives.
type fullReader struct {
	r    io.Reader
	stop <-chan struct{}
}

func (f fullReader) Read(p []byte) (n int, err error) {
	select {
	case <-f.stop:
		return 0, errors.New("disconnected from NATS")
	default:
	}
	for n < len(p) && err == nil {
		var k int
		k, err = f.r.Read(p[n:])
		n += k
	}
	return n, err
}

// uploadCleanup is how long Disconnect waits for uploads to remove what they
// had stored.
const uploadCleanup = 3 * time.Second

type upload struct{ stop, done chan struct{} }

func (m *Manager) startUpload() *upload {
	up := &upload{stop: make(chan struct{}), done: make(chan struct{})}
	m.mu.Lock()
	m.uploads[up] = struct{}{}
	m.mu.Unlock()
	return up
}

func (m *Manager) endUpload(up *upload) {
	m.mu.Lock()
	delete(m.uploads, up)
	m.mu.Unlock()
	close(up.done)
}

// stopUploads ends every upload while there is still a connection to clean up
// over. Without it, disconnecting during one leaves its chunks in the bucket,
// where nothing lists them.
func (m *Manager) stopUploads() {
	m.mu.Lock()
	running := m.uploads
	m.uploads = map[*upload]struct{}{}
	m.mu.Unlock()
	for up := range running {
		close(up.stop)
	}
	timeout := time.After(uploadCleanup)
	for up := range running {
		select {
		case <-up.done:
		case <-timeout:
			return
		}
	}
}

// ObjectReader reads an object's content. Its last Read fails if the content
// does not match the object's digest.
type ObjectReader struct {
	Info   *jetstream.ObjectInfo
	res    jetstream.ObjectResult
	idle   *time.Timer
	cancel context.CancelFunc
}

// OpenObject starts reading an object, or the one it links to.
func (m *Manager) OpenObject(ctx context.Context, bucket, name string) (*ObjectReader, error) {
	_, s, err := m.objectStore(ctx, bucket)
	if err != nil {
		return nil, err
	}
	info, err := objectInfo(ctx, s, name)
	if err != nil {
		return nil, err
	}
	if link := objectLink(info); link != nil {
		if link.Name == "" {
			return nil, fmt.Errorf("%q links to the bucket %q, not to an object", name, link.Bucket)
		}
		if _, s, err = m.objectStore(ctx, link.Bucket); err != nil {
			return nil, err
		}
		if info, err = objectInfo(ctx, s, link.Name); err != nil {
			return nil, fmt.Errorf("the object this links to: %w", err)
		}
		// The library would follow links for ever if they made a loop
		if objectLink(info) != nil {
			return nil, fmt.Errorf("%q links to another link", name)
		}
	}

	ctx, cancel := context.WithCancel(ctx)
	idle := time.AfterFunc(objectIdle, cancel)
	res, err := s.Get(idleContext{ctx}, info.Name)
	idle.Stop()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("failed to read %q: %w", name, err)
	}
	return &ObjectReader{Info: info, res: res, idle: idle, cancel: cancel}, nil
}

func objectLink(info *jetstream.ObjectInfo) *jetstream.ObjectLink {
	if info.Opts == nil {
		return nil
	}
	return info.Opts.Link
}

func (r *ObjectReader) Read(p []byte) (int, error) {
	// Only while we wait for NATS: a download the browser has paused is not
	// reading, and may stay that way
	r.idle.Reset(objectIdle)
	n, err := r.res.Read(p)
	r.idle.Stop()
	return n, err
}

func (r *ObjectReader) Close() error {
	r.idle.Stop()
	r.cancel()
	return r.res.Close()
}

// idleContext has a deadline that moves. With none, the library allows 5
// seconds for a whole download, however large. It asks for the deadline again
// at each read and applies it to that read, so this makes it a limit on one
// wait. Done still comes from the context inside.
type idleContext struct{ context.Context }

func (idleContext) Deadline() (time.Time, bool) { return time.Now().Add(objectIdle), true }
