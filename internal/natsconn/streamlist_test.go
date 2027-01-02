package natsconn

import (
	"context"
	"fmt"
	"net"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go/jetstream"
)

// A stream or consumer whose only server is down still exists, and must be listed
// as unavailable: not left out, and not as holding nothing.
func TestUnavailableIsListed(t *testing.T) {
	var ports []string
	for range 3 {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		ports = append(ports, l.Addr().String())
		l.Close()
	}
	servers := map[string]*server.Server{}
	for i, p := range ports {
		name := fmt.Sprintf("n%d", i+1)
		servers[name] = confServer(t, `
server_name: `+name+`
listen: "127.0.0.1:-1"
jetstream { store_dir: "STORE" }
cluster { name: c, listen: "`+p+`", routes: ["nats://`+strings.Join(ports, `", "nats://`)+`"] }`)
	}

	ctx := context.Background()
	m := manager(t, servers["n1"].ClientURL())
	j, err := m.js()
	if err != nil {
		t.Fatal(err)
	}
	// One stream on a server that is neither ours nor leading the cluster
	var victim *server.Server
	eventually(t, "the cluster elected a leader", func() bool {
		victim = nil
		led := false
		for name, s := range servers {
			if s.JetStreamIsLeader() {
				led = true
			} else if name != "n1" {
				victim = s
			}
		}
		_, err := j.AccountInfo(ctx)
		return led && err == nil
	})
	var doomed string
	for i := 0; i < 30 && doomed == ""; i++ {
		name := fmt.Sprintf("s%d", i)
		s, err := j.CreateStream(ctx, jetstream.StreamConfig{Name: name, Subjects: []string{name + ".>"}})
		if err != nil {
			t.Fatal(err)
		}
		if s.CachedInfo().Cluster.Leader == victim.Name() {
			doomed = name
		}
	}
	if doomed == "" {
		t.Skip("no stream was placed on " + victim.Name())
	}
	publish(t, m, doomed+".x")

	// And one consumer there, of a stream that outlives it
	kept, err := j.CreateStream(ctx, jetstream.StreamConfig{Name: "KEPT", Subjects: []string{"kept.>"}, Replicas: 3})
	if err != nil {
		t.Fatal(err)
	}
	lost := map[string]bool{}
	for i := range 20 {
		c, err := kept.CreateConsumer(ctx, jetstream.ConsumerConfig{Durable: fmt.Sprintf("c%d", i), Replicas: 1, AckPolicy: jetstream.AckExplicitPolicy})
		if err != nil {
			t.Fatal(err)
		}
		if c.CachedInfo().Cluster.Leader == victim.Name() {
			lost[c.CachedInfo().Name] = true
		}
	}
	if len(lost) == 0 {
		t.Fatal("no consumer was placed on " + victim.Name())
	}
	before, err := m.Streams(ctx)
	if err != nil || len(before.Unavailable) != 0 {
		t.Fatal(before, err)
	}

	victim.Shutdown()
	eventually(t, "the stream was listed as unavailable", func() bool {
		list, err := m.Streams(ctx)
		if err != nil {
			return false // a new leader is being elected
		}
		for _, s := range list.Streams {
			if s.Config.Name == doomed {
				t.Errorf("%s is listed as holding %d messages", doomed, s.State.Msgs)
			}
		}
		return len(list.Unavailable) == 1 && list.Unavailable[0].Name == doomed && len(list.Streams) == len(before.Streams)-1
	})
	eventually(t, "the consumers were listed as unavailable", func() bool {
		list, err := m.Consumers(ctx, "KEPT")
		if err != nil {
			return false // the stream is electing a leader
		}
		for _, c := range list.Consumers {
			if c.Name == "" || lost[c.Name] {
				t.Errorf("%q is listed as an ordinary consumer", c.Name)
			}
		}
		for _, c := range list.Unavailable {
			if !lost[c.Name] {
				return false // still moving its leader
			}
		}
		return len(list.Unavailable) == len(lost) && len(list.Consumers) == 20-len(lost)
	})
	if r, err := m.Receivers(ctx, "kept.x"); err != nil || len(r.Streams) != 1 || r.Streams[0].ConsumersError != "" || len(r.Streams[0].Unavailable) != len(lost) {
		t.Errorf("receivers of a stream with lost consumers: %+v, %v", r, err)
	}
	if e, err := m.EndlessConsumers(ctx); err != nil || slices.ContainsFunc(e, func(e Endless) bool { return e.Consumer == "" }) {
		t.Errorf("endless: %+v, %v", e, err)
	}
	r, err := m.Receivers(ctx, doomed+".x")
	if err != nil || r.StreamsError != "" || len(r.Streams) != 0 || len(r.Unavailable) != 1 {
		t.Errorf("receivers: %+v, %v", r, err)
	}
}

// The server sends 256 streams at a time.
func TestStreamsListsEveryPage(t *testing.T) {
	m := manager(t, confServer(t, `
listen: "127.0.0.1:-1"
jetstream { store_dir: "STORE" }`).ClientURL())
	j, _ := m.js()
	for i := range 300 {
		if _, err := j.CreateStream(context.Background(), jetstream.StreamConfig{Name: fmt.Sprintf("s%d", i), Storage: jetstream.MemoryStorage}); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	list, err := m.Streams(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, s := range list.Streams {
		names[s.Config.Name] = true
	}
	if len(list.Streams) != 300 || len(names) != 300 {
		t.Errorf("%d streams, %d different, in %s", len(list.Streams), len(names), time.Since(start))
	}
}
