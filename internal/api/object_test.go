package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
	"github.com/stone-age-io/nats-desk/internal/natsconn"
)

type quietSink struct{ natsconn.Sink }

func (quietSink) Status(string, error) {}
func (quietSink) Stats(float64)        {}

type muxMounter struct{ *http.ServeMux }

func (m muxMounter) Mount(p string, h http.Handler) { m.Handle(p, h) }

func objectServer(t *testing.T) (base string, mgr *natsconn.Manager) {
	t.Helper()
	s, err := server.NewServer(&server.Options{
		Host: "127.0.0.1", Port: -1, NoLog: true, NoSigs: true, JetStream: true, StoreDir: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	go s.Start()
	if !s.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats-server did not start")
	}
	t.Cleanup(s.Shutdown)
	mgr = natsconn.New(quietSink{})
	if err := mgr.ConnectWith(s.ClientURL(), nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(mgr.Disconnect)
	if err := mgr.CreateObjectBucket(context.Background(), jetstream.ObjectStoreConfig{Bucket: "b"}); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	New(mgr, nil, slog.New(slog.DiscardHandler)).Register(muxMounter{mux})
	web := httptest.NewServer(mux)
	t.Cleanup(web.Close)
	return web.URL + "/api/obj/buckets/b/", mgr
}

func upload(t *testing.T, base, name, body string) {
	t.Helper()
	req, _ := http.NewRequest("PUT", base+"object?name="+url.QueryEscape(name), strings.NewReader(body))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("upload gave %s", res.Status)
	}
}

// The browser only learns that a download is corrupt by not getting all of it.
func TestCorruptDownloadNeverCompletes(t *testing.T) {
	base, mgr := objectServer(t)
	upload(t, base, "a", "some content")
	info, err := mgr.ObjectInfo(context.Background(), "b", "a")
	if err != nil {
		t.Fatal(err)
	}
	info.Digest = "SHA-256=" + base64.URLEncoding.EncodeToString(make([]byte, 32))
	meta, _ := json.Marshal(info)
	msg := nats.NewMsg("$O.b.M." + base64.URLEncoding.EncodeToString([]byte("a")))
	msg.Header.Set("Nats-Rollup", "sub")
	nc, _ := mgr.Conn()
	msg.Data = meta
	if _, err := nc.RequestMsg(msg, time.Second); err != nil {
		t.Fatal(err)
	}

	res, err := http.Get(base + "content?name=a")
	if err != nil {
		return // refused outright is as good
	}
	defer res.Body.Close()
	if b, err := io.ReadAll(res.Body); err == nil {
		t.Errorf("a corrupt object downloaded as a complete file: %q", b)
	}
}

// An object is not ours, and a page from our origin could drive this API.
func TestObjectsAreNeverServedAsPages(t *testing.T) {
	base, _ := objectServer(t)
	upload(t, base, "/site/é page.html", "<script>alert(1)</script>")
	res, err := http.Get(base + "content?name=" + url.QueryEscape("/site/é page.html"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if ct := res.Header.Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("served as %s", ct)
	}
	if cd := res.Header.Get("Content-Disposition"); cd != "attachment; filename*=utf-8''%C3%A9%20page.html" {
		t.Errorf("Content-Disposition is %q", cd)
	}
	if b, err := io.ReadAll(res.Body); err != nil || string(b) != "<script>alert(1)</script>" {
		t.Errorf("got %q, %v", b, err)
	}

	res, err = http.Get(base + "preview?name=" + url.QueryEscape("/site/é page.html"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var p struct{ Image string }
	if err := json.NewDecoder(res.Body).Decode(&p); err != nil || p.Image != "" {
		t.Errorf("previewed as an image: %+v %v", p, err)
	}
}
