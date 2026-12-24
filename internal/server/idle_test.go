package server

import (
	"log/slog"
	"testing"
	"time"
)

// No listener: the idle bookkeeping is only ever driven by the hub's hooks.
func idleServer() *Server {
	return &Server{idle: make(chan struct{}), log: slog.New(slog.DiscardHandler)}
}

func idled(s *Server, within time.Duration) bool {
	select {
	case <-s.Idle():
		return true
	case <-time.After(within):
		return false
	}
}

// Quit-on-close is turned on from a window that is open at the time, so the
// new timeout has to apply to the disconnect that follows.
func TestSetIdleTimeoutAppliesToNextDisconnect(t *testing.T) {
	s := idleServer()
	s.ClientConnected()
	s.SetIdleTimeout(10 * time.Millisecond)
	s.ClientDisconnected()

	if !idled(s, time.Second) {
		t.Fatal("did not go idle after the last client left")
	}
}

// A reload drops the socket and opens a new one. That must not count as the
// window closing.
func TestReconnectWithinTimeoutKeepsRunning(t *testing.T) {
	s := idleServer()
	s.SetIdleTimeout(50 * time.Millisecond)
	s.ClientConnected()
	s.ClientDisconnected()
	s.ClientConnected()

	if idled(s, 150*time.Millisecond) {
		t.Fatal("went idle although a client came back")
	}
}

// Turning the setting off must win over a countdown it had already started.
func TestTurningOffCancelsCountdown(t *testing.T) {
	s := idleServer()
	s.SetIdleTimeout(50 * time.Millisecond)
	s.ClientConnected()
	s.ClientDisconnected()
	s.SetIdleTimeout(0)

	if idled(s, 150*time.Millisecond) {
		t.Fatal("went idle after the timeout was turned off")
	}
}

// A timeout longer than one step has to run every step: not go idle after the
// first, and not stop there either.
func TestCountdownRunsPastOneStep(t *testing.T) {
	s := idleServer()
	s.SetIdleTimeout(idleTick + 200*time.Millisecond)
	s.ClientConnected()
	s.ClientDisconnected()

	if idled(s, idleTick+50*time.Millisecond) {
		t.Fatal("went idle before the timeout was up")
	}
	if !idled(s, 2*time.Second) {
		t.Fatal("never went idle")
	}
}

// A page that reopens its socket late in the countdown, as one does after the
// machine wakes, still has to stop it.
func TestReconnectAfterFirstStepKeepsRunning(t *testing.T) {
	s := idleServer()
	s.SetIdleTimeout(idleTick + 200*time.Millisecond)
	s.ClientConnected()
	s.ClientDisconnected()
	time.Sleep(idleTick + 50*time.Millisecond)
	s.ClientConnected()

	if idled(s, 400*time.Millisecond) {
		t.Fatal("went idle although a client came back")
	}
}

// OnAway drops the NATS connection, so it must not run while any window is open.
func TestAwayOnlyWithNoWindow(t *testing.T) {
	s := idleServer()
	calls := 0
	s.OnAway = func() { calls++ }

	s.ClientConnected()
	s.away()
	if calls != 0 {
		t.Fatal("reported away with a window open")
	}
	s.ClientDisconnected()
	s.away()
	if calls != 1 {
		t.Fatalf("OnAway ran %d times with no window open, want 1", calls)
	}
}

func TestNoTimeoutNeverIdles(t *testing.T) {
	s := idleServer()
	s.ClientConnected()
	s.ClientDisconnected()

	if idled(s, 50*time.Millisecond) {
		t.Fatal("went idle with no timeout set")
	}
}
