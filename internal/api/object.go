package api

import (
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"

	"github.com/nats-io/nats.go/jetstream"
	"github.com/stone-age-io/nats-desk/internal/natsconn"
)

const (
	previewBytes = 256 << 10
	// An image is no use in part, so one is sent whole up to this size
	previewImageBytes = 8 << 20
)

// An object's name goes in the query, not the path. Names may hold "//" and
// "..", and both the browser and ServeMux tidy those out of a path.
func (a *API) registerObjects(route func(string, http.HandlerFunc)) {
	route("GET /api/obj/buckets", a.objBuckets)
	route("POST /api/obj/buckets", a.objCreateBucket)
	route("PUT /api/obj/buckets", a.objUpdateBucket)
	route("DELETE /api/obj/buckets/{bucket}", a.objDestroyBucket)
	route("GET /api/obj/buckets/{bucket}/config", a.objBucketConfig)
	route("GET /api/obj/buckets/{bucket}/objects", a.objList)
	route("GET /api/obj/buckets/{bucket}/object", a.objInfo)
	route("PUT /api/obj/buckets/{bucket}/object", a.objPut)
	route("DELETE /api/obj/buckets/{bucket}/object", a.objDelete)
	route("GET /api/obj/buckets/{bucket}/content", a.objDownload)
	route("GET /api/obj/buckets/{bucket}/preview", a.objPreview)
}

// answer writes a result, or the error that came instead of one.
func answer(w http.ResponseWriter, v any, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (a *API) objBuckets(w http.ResponseWriter, r *http.Request) {
	list, err := a.mgr.ObjectBuckets(r.Context())
	answer(w, list, err)
}

func (a *API) objCreateBucket(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.ObjectStoreConfig
	if decodeConfig(w, r, &cfg) {
		answer(w, map[string]any{"ok": true}, a.mgr.CreateObjectBucket(r.Context(), cfg))
	}
}

func (a *API) objUpdateBucket(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.ObjectStoreConfig
	if decodeConfig(w, r, &cfg) {
		answer(w, map[string]any{"ok": true}, a.mgr.UpdateObjectBucket(r.Context(), cfg))
	}
}

func (a *API) objDestroyBucket(w http.ResponseWriter, r *http.Request) {
	answer(w, map[string]any{"ok": true}, a.mgr.DestroyObjectBucket(r.Context(), r.PathValue("bucket")))
}

func (a *API) objBucketConfig(w http.ResponseWriter, r *http.Request) {
	cfg, err := a.mgr.ObjectBucketConfig(r.Context(), r.PathValue("bucket"))
	answer(w, cfg, err)
}

func (a *API) objList(w http.ResponseWriter, r *http.Request) {
	list, err := a.mgr.Objects(r.Context(), r.PathValue("bucket"))
	answer(w, list, err)
}

func (a *API) objInfo(w http.ResponseWriter, r *http.Request) {
	info, err := a.mgr.ObjectInfo(r.Context(), r.PathValue("bucket"), r.URL.Query().Get("name"))
	answer(w, info, err)
}

func (a *API) objDelete(w http.ResponseWriter, r *http.Request) {
	answer(w, map[string]any{"ok": true},
		a.mgr.DeleteObject(r.Context(), r.PathValue("bucket"), r.URL.Query().Get("name")))
}

// objPut stores the request body as it arrives; no more than a chunk of it is
// held here.
func (a *API) objPut(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if q.Get("name") == "" {
		fail(w, errors.New("an object name is required"))
		return
	}
	info, err := a.mgr.PutObject(r.Context(), r.PathValue("bucket"), q.Get("name"), r.Body, q.Get("replace") == "1")
	if errors.Is(err, natsconn.ErrObjectExists) {
		writeJSON(w, http.StatusPreconditionFailed, map[string]string{"error": err.Error()})
		return
	}
	answer(w, info, err)
}

// objDownload streams an object as a file.
//
// Always as an attachment of no particular type. An object is whatever someone
// put in the bucket, and an HTML one opened as a page would run with this
// app's origin, and so with its session.
func (a *API) objDownload(w http.ResponseWriter, r *http.Request) {
	obj, err := a.mgr.OpenObject(r.Context(), r.PathValue("bucket"), r.URL.Query().Get("name"))
	if err != nil {
		fail(w, err)
		return
	}
	defer obj.Close()

	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox")
	h.Set("Content-Disposition", attachment(r.URL.Query().Get("name")))
	h.Set("Content-Length", strconv.FormatUint(obj.Info.Size, 10))
	if err := copyVerified(w, obj); err != nil {
		if r.Context().Err() == nil {
			a.log.Warn("object download failed", "bucket", r.PathValue("bucket"), "err", err)
		}
		// The status has gone out, so cutting the connection is the only way
		// left to tell the browser that this is not the whole file
		panic(http.ErrAbortHandler)
	}
}

func attachment(name string) string {
	file := path.Base(strings.ReplaceAll(name, `\`, "/"))
	if v := mime.FormatMediaType("attachment", map[string]string{"filename": file}); v != "" {
		return v
	}
	return "attachment"
}

// copyVerified stays one read behind. The digest is checked after the last
// byte has been read, and if that byte had been sent by then the browser would
// have a complete download of a corrupt file.
func copyVerified(w io.Writer, r io.Reader) error {
	buf, held := make([]byte, 128<<10), make([]byte, 0, 128<<10)
	for {
		n, err := r.Read(buf)
		if err != nil && err != io.EOF {
			return err
		}
		if n > 0 || err == io.EOF {
			if _, werr := w.Write(held); werr != nil {
				return werr
			}
			held = append(held[:0], buf[:n]...)
		}
		if err == io.EOF {
			_, werr := w.Write(held)
			return werr
		}
	}
}

// objPreview returns the start of an object, or all of it for an image the
// page can show. SVG is not one: it can carry script, and it reads as text.
func (a *API) objPreview(w http.ResponseWriter, r *http.Request) {
	obj, err := a.mgr.OpenObject(r.Context(), r.PathValue("bucket"), r.URL.Query().Get("name"))
	if err != nil {
		fail(w, err)
		return
	}
	defer obj.Close()

	// One more than is shown, so that a small object is read to its end and
	// its digest checked
	data, err := io.ReadAll(io.LimitReader(obj, previewBytes+1))
	image := ""
	if err == nil && obj.Info.Size <= previewImageBytes {
		switch t := http.DetectContentType(data); t {
		case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
			image = t
			var rest []byte
			rest, err = io.ReadAll(obj)
			data = append(data, rest...)
		}
	}
	if err != nil {
		fail(w, err)
		return
	}
	truncated := image == "" && len(data) > previewBytes
	if truncated {
		data = data[:previewBytes]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data":      base64.StdEncoding.EncodeToString(data),
		"image":     image,
		"truncated": truncated,
	})
}
