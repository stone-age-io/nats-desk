package monitor

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
)

type dataConn struct{ nc *nats.Conn }

func (d dataConn) Conn() (*nats.Conn, error) { return d.nc, nil }

// An ordinary user is told its account's limits and use, and a part it cannot
// have does not cost it the others.
func TestAccountReportsJetStreamLimits(t *testing.T) {
	conf := filepath.Join(t.TempDir(), "s.conf")
	store := strings.ReplaceAll(t.TempDir(), `\`, `/`)
	err := os.WriteFile(conf, []byte(`
listen: "127.0.0.1:-1"
jetstream { store_dir: "`+store+`" }
accounts {
  APP {
    jetstream { max_file: 1000000, max_mem: 0, max_streams: 3 }
    users: [
      {user: app, password: p, permissions: {publish: {deny: "secret.>"}}}
      {user: shut, password: p, permissions: {publish: {deny: "$JS.>"}}}
    ]
  }
  PLAIN { users: [{user: plain, password: p}] }
}`), 0o600)
	if err != nil {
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
	defer func(d time.Duration) { accTimeout = d }(accTimeout)
	accTimeout = time.Second

	view := func(user string) *AccountView {
		t.Helper()
		nc, err := nats.Connect(s.ClientURL(), nats.UserInfo(user, "p"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(nc.Close)
		if user == "app" {
			js, _ := nc.JetStream()
			if _, err := js.AddStream(&nats.StreamConfig{Name: "s", MaxBytes: 250000}); err != nil {
				t.Fatal(err)
			}
		}
		v, err := New(dataConn{nc}, &fakeSink{}, discard()).Account()
		if err != nil {
			t.Fatal(err)
		}
		if v.UserError != "" || v.StatzError != "" || v.ConnzError != "" || v.ServerID != s.ID() || v.ClientID == 0 {
			t.Errorf("%s: %+v", user, v)
		}
		return v
	}

	app := view("app")
	var js server.JetStreamAccountStats
	if err := json.Unmarshal(app.JetStream, &js); err != nil {
		t.Fatal(err, app.JetStreamError)
	}
	if js.Limits.MaxStore != 1000000 || js.Limits.MaxStreams != 3 || js.ReservedStore != 250000 || js.Streams != 1 {
		t.Errorf("%+v", js)
	}
	if !strings.Contains(string(app.User), `"deny":["secret.`) {
		t.Errorf("permissions: %s", app.User)
	}
	if len(app.Connz) != 1 || !strings.Contains(string(app.Connz[0]), `"authorized_user":"app"`) {
		t.Errorf("who is connected: %s", app.Connz)
	}
	if v := view("plain"); v.JetStream != nil || !strings.Contains(v.JetStreamError, "not enabled for account") {
		t.Errorf("no JetStream: %s, %q", v.JetStream, v.JetStreamError)
	}
	if v := view("shut"); v.JetStream != nil || !strings.Contains(v.JetStreamError, "may not be allowed") {
		t.Errorf("refused: %s, %q", v.JetStream, v.JetStreamError)
	}
}
