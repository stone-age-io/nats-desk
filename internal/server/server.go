// Package server is the local HTTP surface: it serves the embedded app and
// hosts the REST API and WebSocket that the app talks to.
//
// It listens on loopback only and on a fixed port. Fixed is not a preference:
// an installed PWA's identity - and therefore its stored preferences - is its
// origin, and the origin includes the port. A port that moved between runs
// would strand the user's settings on the previous origin every time.
//
// The fixed port also gives us single-instance behaviour for free. Binding is
// the check: if the address is already taken, another copy is running, and the
// caller can simply point a browser at it and exit. No lockfile, no pid to go
// stale, and the OS reclaims the port if we crash.
package server

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

// DefaultPort is the fixed loopback port. Changing it orphans the stored
// preferences of anyone who installed the app from the old one.
const DefaultPort = 4111

type Options struct {
	Port   int
	Assets fs.FS
	Logger *slog.Logger

	// Dev relaxes the checks for frontend iteration: auth is skipped and
	// DevOrigin joins the Host allowlist so Vite's dev server can proxy in.
	Dev       bool
	DevOrigin string

	// IdleTimeout is how long to wait after the last WebSocket client
	// disconnects before shutting down. Zero disables idle shutdown.
	IdleTimeout time.Duration

	// TokenPath is where the session token is stored, so a browser stays
	// authenticated across restarts. Empty means a fresh token per process,
	// which is what -dev and an unresolvable config directory get.
	TokenPath string
}

type Server struct {
	opts  Options
	token string
	hosts []string
	dev   bool
	log   *slog.Logger

	mux *http.ServeMux
	srv *http.Server
	ln  net.Listener

	// OnAway is called when no window has been open for AwayGrace. Set it
	// before Serve.
	OnAway func()

	mu       sync.Mutex
	clients  int
	stopIdle func() // cancels the countdown to quitting, nil when there is none
	stopAway func() // the same for OnAway
	idleOnce sync.Once
	idle     chan struct{}
}

// AwayGrace is how long after the last window goes we believe it. All we can
// see is the push channel dropping, which a reload does, and so does a machine
// waking from sleep. This is the time an open window has to reconnect.
const AwayGrace = 30 * time.Second

// idleTick is the longest single step of the idle countdown. See countDown.
const idleTick = time.Second

// ErrAddrInUse reports that another instance already holds the port.
var ErrAddrInUse = errors.New("address already in use")

// New binds the listener and builds the routes. Binding here rather than in
// Serve is deliberate: the caller needs to distinguish "port taken" from any
// other failure before it decides whether to launch a browser and exit.
func New(opts Options) (*Server, error) {
	if opts.Port == 0 {
		opts.Port = DefaultPort
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}

	addr := fmt.Sprintf("127.0.0.1:%d", opts.Port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if isAddrInUse(err) {
			return nil, fmt.Errorf("%w: %s", ErrAddrInUse, addr)
		}
		return nil, err
	}

	s := &Server{
		opts:  opts,
		token: resolveToken(opts.TokenPath, opts.Logger),
		dev:   opts.Dev,
		log:   opts.Logger,
		mux:   http.NewServeMux(),
		ln:    ln,
		idle:  make(chan struct{}),
		hosts: []string{
			addr,
			fmt.Sprintf("localhost:%d", opts.Port),
			fmt.Sprintf("[::1]:%d", opts.Port),
		},
	}
	if opts.Dev && opts.DevOrigin != "" {
		s.hosts = append(s.hosts, opts.DevOrigin)
	}

	s.routes()
	s.srv = &http.Server{
		Handler:           s.checkHost(s.mux),
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: the WebSocket is a long-lived response and any
		// deadline here would sever it mid-stream.
	}
	return s, nil
}

func (s *Server) routes() {
	// The app shell. claimToken runs first so the startup URL can trade its
	// one-time token for a cookie before anything else looks at the request.
	app := spaHandler(s.opts.Assets)
	s.mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.claimToken(w, r) {
			return
		}
		app.ServeHTTP(w, r)
	}))
}

// Mount registers a handler behind the auth gate. Used by the API and
// WebSocket packages so the gate cannot be forgotten at a call site.
func (s *Server) Mount(pattern string, h http.Handler) {
	s.mux.Handle(pattern, s.requireAuth(h))
}

// MountFunc is Mount for a bare handler function.
func (s *Server) MountFunc(pattern string, h http.HandlerFunc) {
	s.Mount(pattern, h)
}

// BaseURL is the address to open for an instance that is already running.
func (s *Server) BaseURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/", s.opts.Port)
}

// StartURL is BaseURL plus the one-time token, for the browser we launch.
func (s *Server) StartURL() string {
	return fmt.Sprintf("%s?token=%s", s.BaseURL(), s.token)
}

// Serve runs until Shutdown is called. Returns nil on clean shutdown.
func (s *Server) Serve() error {
	s.log.Info("listening", "url", s.BaseURL())
	err := s.srv.Serve(s.ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (s *Server) Shutdown(ctx context.Context) error {
	return s.srv.Shutdown(ctx)
}

// Idle is closed once the idle timeout elapses with no clients connected.
// main selects on it to exit when the last browser tab goes away.
func (s *Server) Idle() <-chan struct{} { return s.idle }

// SetIdleTimeout changes the idle timeout while running, which is what lets
// the quit-on-close setting take effect without a restart. The new value
// applies from the next time the last client disconnects. Turning it off also
// cancels a countdown already under way, so one started under the old value
// cannot shut the process down after the user said not to.
func (s *Server) SetIdleTimeout(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.opts.IdleTimeout = d
	if d <= 0 {
		cancel(&s.stopIdle)
	}
}

// ClientConnected and ClientDisconnected bracket a WebSocket session.
//
// Browsers drop the socket on navigation and reload, so the timeout has to be
// long enough to survive a refresh without killing the process underneath the
// user. Counting sockets rather than watching for process exit also means a
// second tab keeps us alive.
func (s *Server) ClientConnected() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clients++
	cancel(&s.stopIdle)
	cancel(&s.stopAway)
}

func (s *Server) ClientDisconnected() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clients > 0 {
		s.clients--
	}
	if s.clients > 0 {
		return
	}
	if s.OnAway != nil {
		s.stopAway = countDown(AwayGrace, s.away)
	}
	if s.opts.IdleTimeout > 0 {
		s.log.Info("last window gone, quitting unless one comes back", "in", s.opts.IdleTimeout)
		s.stopIdle = countDown(s.opts.IdleTimeout, s.goIdle)
	}
}

func (s *Server) goIdle() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clients == 0 && s.opts.IdleTimeout > 0 {
		s.idleOnce.Do(func() { close(s.idle) })
	}
}

// away holds the lock across OnAway, so a window that opens at that moment is
// counted only once OnAway has finished.
func (s *Server) away() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clients == 0 {
		s.OnAway()
	}
}

// countDown calls done once d has passed, unless the returned function is
// called first.
//
// It counts in short steps rather than setting one timer, because of sleep. A
// timer that comes due while the machine is asleep fires the moment it wakes,
// before the page has had a chance to reopen the socket that sleep broke.
// Counting in steps, a sleep of any length costs one step.
func countDown(d time.Duration, done func()) (stop func()) {
	quit := make(chan struct{})
	go func() {
		for d > 0 {
			step := min(d, idleTick)
			select {
			case <-quit:
				return
			case <-time.After(step):
				d -= step
			}
		}
		done()
	}()
	return func() { close(quit) }
}

// cancel stops a countdown if there is one, and forgets it.
func cancel(stop *func()) {
	if *stop != nil {
		(*stop)()
		*stop = nil
	}
}
