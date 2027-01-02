package natsconn

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

func confServer(t *testing.T, text string) *server.Server {
	t.Helper()
	conf := filepath.Join(t.TempDir(), "s.conf")
	text = strings.ReplaceAll(text, "STORE", filepath.ToSlash(t.TempDir()))
	if err := os.WriteFile(conf, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	opts, err := server.ProcessConfigFile(conf)
	if err != nil {
		t.Fatal(err)
	}
	opts.NoLog, opts.NoSigs = true, true
	s, err := server.NewServer(opts)
	if err != nil {
		t.Fatal(err)
	}
	go s.Start()
	if !s.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats-server did not start")
	}
	t.Cleanup(s.Shutdown)
	return s
}

func client(t *testing.T, url, name string, subs ...string) {
	t.Helper()
	nc, err := nats.Connect(url, nats.Name(name))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(nc.Close)
	for _, s := range subs {
		subject, queue, _ := strings.Cut(s, " ")
		if _, err := nc.QueueSubscribeSync(subject, queue); err != nil {
			t.Fatal(err)
		}
	}
	if err := nc.Flush(); err != nil {
		t.Fatal(err)
	}
}

func manager(t *testing.T, url string) *Manager {
	t.Helper()
	m := New(nopSink{})
	t.Cleanup(m.Disconnect)
	if err := m.ConnectWith(url, nil); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestReceivers(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0") // the server does not say which port a -1 became
	if err != nil {
		t.Fatal(err)
	}
	leafAddr := l.Addr().String()
	l.Close()
	hub := confServer(t, `
server_name: hub
listen: "127.0.0.1:-1"
jetstream { store_dir: "STORE" }
leafnodes { listen: "`+leafAddr+`" }`)
	leaf := confServer(t, `
server_name: edge
listen: "127.0.0.1:-1"
leafnodes { remotes: [ { url: "nats-leaf://`+leafAddr+`" } ] }`)

	client(t, hub.ClientURL(), "audit", "orders.>", "other.>")
	client(t, hub.ClientURL(), "w1", "orders.* workers")
	client(t, hub.ClientURL(), "w2", "orders.new workers")
	client(t, hub.ClientURL(), "elsewhere", "orders.old", "orders")
	client(t, leaf.ClientURL(), "sensor", "orders.new")

	m := manager(t, hub.ClientURL())
	ctx := context.Background()
	j, _ := m.js()
	for _, c := range []jetstream.StreamConfig{
		{Name: "ORDERS", Subjects: []string{"orders.>"}},
		{Name: "MOVED", Subjects: []string{"raw.*"}, SubjectTransform: &jetstream.SubjectTransformConfig{Source: "raw.*", Destination: "clean.{{wildcard(1)}}"}},
		{Name: "UNRELATED", Subjects: []string{"x.>"}},
	} {
		if _, err := j.CreateStream(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	for stream, cs := range map[string][]jetstream.ConsumerConfig{
		"ORDERS": {{Durable: "all"}, {Durable: "new", FilterSubjects: []string{"orders.new", "orders.x"}}, {Durable: "old", FilterSubject: "orders.old"}},
		"MOVED":  {{Durable: "clean", FilterSubject: "clean.a"}, {Durable: "raw", FilterSubject: "raw.a"}},
	} {
		for _, c := range cs {
			if _, err := j.CreateConsumer(ctx, stream, c); err != nil {
				t.Fatal(err)
			}
		}
	}

	var r *Receivers
	eventually(t, "the leaf node's interest reached the hub", func() bool {
		var err error
		if r, err = m.Receivers(ctx, "orders.new"); err != nil || r.SubscribersError != "" || r.StreamsError != "" {
			t.Fatal(err, r)
		}
		return len(r.LeafLinks) == 1 && len(r.Subscribers) == 4
	})
	got := []string{}
	for _, s := range r.Subscribers {
		got = append(got, s.Client+" "+s.Pattern+" "+s.Queue)
	}
	if want := "audit orders.> |sensor orders.new |w1 orders.* workers|w2 orders.new workers"; strings.Join(got, "|") != want {
		t.Errorf("subscribers %q", strings.Join(got, "|"))
	}
	if !slices.Contains(r.LeafLinks, LeafLink{Server: "hub", Peer: "edge"}) {
		t.Errorf("leaf links %+v", r.LeafLinks)
	}
	if fmt.Sprintf("%+v", r.Streams) != "[{Name:ORDERS StoredAs: Retention:limits Consumers:[{Name:all Filters:[] Paused:false} {Name:new Filters:[orders.new orders.x] Paused:false}] ConsumersError: Unavailable:[]}]" {
		t.Errorf("streams %+v", r.Streams)
	}

	// The consumers of a stream that changes the subject see the new one
	r, err = m.Receivers(ctx, "raw.a")
	if err != nil || len(r.Streams) != 1 || r.Streams[0].StoredAs != "clean.a" || len(r.Streams[0].Consumers) != 1 || r.Streams[0].Consumers[0].Name != "clean" {
		t.Errorf("transformed: %+v, %v", r, err)
	}
	// What the hub wants is not someone listening beyond the leaf link, from
	// the hub. From the leaf node it is.
	if r, err := m.Receivers(ctx, "x.y"); err != nil || len(r.Streams) != 1 || len(r.LeafLinks) != 0 {
		t.Errorf("the hub's own stream: %+v, %v", r, err)
	}
	edge := manager(t, leaf.ClientURL())
	if r, err := edge.Receivers(ctx, "x.y"); err != nil || len(r.LeafLinks) != 1 || r.LeafLinks[0].Server != "edge" {
		t.Errorf("the hub's stream from the leaf: %+v, %v", r, err)
	}
	if r, err := edge.Receivers(ctx, "orders.new"); err != nil || len(r.Subscribers) != 4 || len(r.LeafLinks) != 1 || r.LeafLinks[0].Server != "edge" {
		t.Errorf("from the leaf: %+v, %v", r, err)
	}
	if r, err := m.Receivers(ctx, "nobody.here"); err != nil || len(r.Subscribers)+len(r.Streams) != 0 {
		t.Errorf("nobody: %+v, %v", r, err)
	}
	for _, bad := range []string{"", "a.*", "a.>", "a..b", "a b"} {
		if _, err := m.Receivers(ctx, bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

// Not being allowed to ask must not read as nobody listening.
func TestReceiversRefused(t *testing.T) {
	defer func(a, b time.Duration) { receiversTimeout, listTimeout = a, b }(receiversTimeout, listTimeout)
	receiversTimeout, listTimeout = time.Second, time.Second
	s := confServer(t, `
listen: "127.0.0.1:-1"
jetstream { store_dir: "STORE" }
authorization { users: [ {user: u, password: p, permissions: {publish: "orders.>"}} ] }`)
	r, err := manager(t, strings.Replace(s.ClientURL(), "nats://", "nats://u:p@", 1)).Receivers(context.Background(), "orders.new")
	if err != nil || !strings.Contains(r.SubscribersError, "PING.CONNZ") || !strings.Contains(r.StreamsError, "STREAM.LIST") {
		t.Errorf("%+v, %v", r, err)
	}

	// A server with no JetStream has no streams, and that is an answer
	r, err = manager(t, startServer(t).ClientURL()).Receivers(context.Background(), "orders.new")
	if err != nil || r.SubscribersError != "" || r.StreamsError != "" {
		t.Errorf("no JetStream: %+v, %v", r, err)
	}
}
