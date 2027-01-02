# CLAUDE.MD - nats-desk Project Guide

## Project Overview

A local NATS client: a Go binary that serves its own web UI on loopback and
talks to NATS over the **native protocol**, so it works against any server
without the `websocket {}` listener a browser-only client needs.

This is the successor to `stone-age-io/nats-client`, which connects with
`wsconnect` from the browser. That client still exists and still works; this
one exists because requiring server-side websocket configuration ruled out most
real deployments.

**Key Design Principles:**

- **Boring transport.** REST for request/response, one WebSocket for push. No
  RPC bridge, no codegen. NUI - the leading OSS NATS GUI - ships a Wails app
  whose `BindApi()` returns an empty struct and routes everything over HTTP to
  its own local server; and Wails issue #4418 (open 14 months, P1) has WebView2
  silently dropping promises under sustained bridge load, with the reporter's
  fix being a move to HTTP RPC. Two independent routes to the same conclusion.
- **No webview.** `CGO_ENABLED=0` everywhere, so every platform cross-compiles
  from one machine. No per-platform CI runner, no cgo toolchain, and - because
  Gatekeeper only fires on the `com.apple.quarantine` bit that `curl`, `brew`
  and `scoop` do not set - no code signing or notarization.
- **App feel from the binary, not from the PWA.** The exe opens a Chromium
  `--app=` window: chromeless, its own taskbar button, nothing to install. The
  PWA install still works and is still offered - `localhost` is a secure
  context - but it is no longer the way in, because a PWA shortcut only
  navigates and cannot start the process it needs. See "The PWA cannot be the
  entry point" below.
- **Loopback only, and authenticated.** The backend opens NATS connections with
  the user's stored credentials, so an open port here would be a credential
  exfiltration primitive.
- **Bounded work reaching the browser.** A firehose must degrade honestly, not
  freeze the tab.

## Build & Test Commands

```bash
# Build frontend + binary for this platform
make build

# Every supported target, from this one machine
make build-all VERSION=1.0.0

# Frontend iteration with HMR: run this, then `npm run dev` in frontend/
make dev

# Rebuild frontend/dist after any frontend change, and commit it with the
# change. Without make: `npm run build` in frontend/, then
# `go test ./frontend -run TestDistIsCurrent -update`
make ui

# Tests. make test has no -race on purpose (see Testing below)
make test
make test-race       # needs cgo + a C compiler
make test-coverage

# Regenerate the Windows icon and version resources; commit the .syso output.
# Not part of build - see the Makefile comment for why.
make winres VERSION=1.0.0

make fmt
make lint
make deps
make clean
make install-tools
```

## Releasing

Push a `v*` tag and `.github/workflows/release.yml` does the rest: tests, then
goreleaser builds every target in `.goreleaser.yaml`, archives them with
checksums, and publishes a GitHub release whose notes are the commits in the
tag. Before tagging:

1. `make winres VERSION=x.y.z` and commit the `.syso` files, so the Windows
   properties dialog shows the release's version and not the last one's.
2. Push to `main` and let CI go green. CI runs the same goreleaser config in
   snapshot mode, so a broken config fails there and not on the tag.
3. `git tag -a vx.y.z -m "<one line>"` and push the tag.

`goreleaser build --snapshot --clean` reproduces CI's build locally; output
goes to `dist/` at the repo root, which is ignored and is not `frontend/dist`.

## Project Structure

```
nats-desk/
├── cmd/nats-desk/main.go       # flags, single-instance, browser open, wiring
├── frontend/
│   ├── embed.go                # //go:embed all:dist  (must live beside dist)
│   ├── dist/                   # the built app - committed, see below
│   ├── api.js                  # replaces the old nats-client.js
│   ├── main.js ui.js dom.js dialogs.js splitters.js utils.js storage.js
│   ├── subjecttree.js          # dotted names with counts, as a tree
│   ├── problems.js             # messages a consumer gave up on
│   ├── streamhealth.js         # a stream's copies, and how far behind its mirror is
│   ├── receivers.js            # who a message on a subject would reach
│   ├── account.js              # JetStream limits, permissions, the account's connections
│   ├── configform.js           # the form half of the stream, consumer and bucket dialogs
│   ├── index.html style.css
│   └── public/                 # manifest.json, icons, sw.js, offline.html
├── internal/
│   ├── server/                 # HTTP: embed + SPA fallback, token, Host allowlist
│   │   ├── server.go           # fixed port, single instance, idle shutdown
│   │   ├── security.go         # token -> cookie, Host allowlist
│   │   ├── spa.go              # asset caching, SPA fallback
│   │   └── addrinuse_*.go      # EADDRINUSE detection, per platform
│   ├── api/                    # REST handlers
│   ├── ws/                     # push channel: batching, drop accounting
│   ├── natsconn/               # the NATS connection, pub/sub, KV, streams, objects
│   ├── browse/                 # open a URL: a tab, or a chromeless app window
│   ├── contexts/               # the nats CLI's own context store
│   ├── monitor/                # three monitoring sources, a grid and a feed
│   ├── services/               # $SRV discovery: the census, one instance's stats
│   ├── appdir/                 # the two per-user directories we write to
│   ├── applog/                 # stderr, or a file when there is no console
│   ├── autostart/              # start at sign-in: Run key, plist, .desktop
│   ├── tray/                   # the Windows tray icon; a no-op elsewhere
│   ├── settings/               # process preferences: quit-on-close, auto-connect
│   ├── scheme/                 # the natsdesk:// handler
│   └── buildinfo/              # the version, stamped in by the linker
└── Makefile
```

## Things that are the way they are for a reason

**The PWA cannot be the entry point, and that is not fixable from the browser
side.** An installed PWA's shortcut only *navigates* to
`http://127.0.0.1:4111`. With nothing listening it lands on the browser's own
connection error, inside a chromeless window with no address bar - a dead end
with nothing in it to press. A page cannot start a process. So the binary owns
the lifecycle and the binary is what you click; three separate mechanisms
patch the remaining gap, and each is needed for a different reason:

- an **app window** (`--app=`), so clicking the exe already gives the
  chromeless window the PWA was wanted for, with nothing installed
- a **persisted token**, so a window that outlives the process still
  authenticates when the process comes back
- **autostart** and a **`natsdesk://` handler**, so the PWA shortcut has
  something running to reach, or a way to start it

**The Windows binary is linked `-H=windowsgui`, so it has no standard handles
at all.** That is what stops a console flashing up on every launch, and it
means `fmt.Print` and a stderr logger both write into a void. `internal/applog`
picks the destination by calling `os.Stderr.Stat()` and falling back to a file
- not by a build tag, because `make dev` runs `go run` and produces a console
binary from the same source, which must keep printing to the terminal. The
same check does the right thing for a shell that redirects our output: a pipe
stats fine, so the log follows the pipe.

**A build without `-H=windowsgui` closes its own console, and that is a safety
net, not the fix.** A plain `go build` - which is what you get on a Windows box
without `make`, or from a `go install` that was not given
`-ldflags=-H=windowsgui` (it accepts build flags, `@latest` included) - is a
console program, and Windows opens a console for it that stays for the life
of the process; closing that window kills the app. This shipped once and was
reported as "a console window pops up". `detachConsole` in `cmd/nats-desk`
calls `FreeConsole` when `GetConsoleProcessList` says we are the console's
only process, which is exactly the Explorer, Run key and `natsdesk://` cases;
a terminal we were run
from has the shell attached too and is left alone. It cannot stop the window
appearing, only close it again, so such a build still flashes. Only std
handles that were the console are cleared afterwards - a pipe a parent handed
us still works. It runs before `applog.Setup`, because clearing them is what
sends the log to its file. To check a binary, read the PE subsystem field - the
`uint16` 92 bytes past the offset stored at `0x3c` - which is 2 for GUI and 3
for console. `go version -m` can only hint: a `make` build shows
`-trimpath=true`, and `-trimpath` also stops it recording the ldflags.

**`detachConsole` keeps the `os.File`s it replaces, and must.** It used to set
`os.Stdin`, `os.Stdout` and `os.Stderr` to nil and forget them. `FreeConsole`
has already closed those handles, and a forgotten `os.File` closes its handle
again at the first garbage collection. By then Windows may have reused the
number for one of the Go runtime's own handles, and the process dies with
`semasleep wait_failed`, or with nothing at all. It showed up as "the backend
is not running" seconds after a launch: 14 of 41 runs in one log ended that
way, and 4 of 12 copies in a 45 second test. `consoleFiles` holds the
references. `applog` also hands its file to `debug.SetCrashOutput`, because a
fatal error goes to a stderr this process does not have.

**The log is appended to, not truncated per run, because runs overlap.** Every
double-click of an already-running copy starts a second process that lives
just long enough to find the port taken and exit. Truncating on open would
mean each of those wiped the log of the instance actually doing the work.
Growth is bounded by a size check at open instead.

**The startup URL is printed to stdout and never logged.** It carries the
token. The log is now a file that outlives the run.

**The default browser is read out of the registry, not scanned for.** Edge is
installed on every Windows machine, so any fixed-order path scan hands a
Chrome user an Edge window - a different profile, none of their extensions,
and any installed PWA living somewhere else entirely. `browse` follows the
same two hops Explorer does, `UserChoice` then the ProgId's open command, and
only falls back to a scan when that resolves to something with no `--app`
flag, which in practice means Firefox.

**The session token is persisted, and the cookie is persistent too.** Both
halves are required and neither is sufficient. A token that changed per
process would 401 every open window on restart; a session cookie would be
discarded when the browser closed, so the installed app would still come back
unauthenticated every morning. This is a real if narrow weakening of the token
guard, and `internal/server/security.go` carries the argument for why it is
worth it - in short, the credentials the token protects are already files in
the same user profile. Deleting the token file is the revoke.

**A token file is length-checked, not just decoded.** Go's base64 decoder
*ignores* embedded newlines rather than rejecting them, so a token with a
newline in it decodes to exactly 32 bytes and passes a decode check - and then
never matches anything, because `http.SetCookie` strips the newline back out
of the cookie it writes. The symptom is an app that is permanently
unauthenticated for no visible reason. A *trailing* newline is trimmed rather
than rejected, because any editor opening that file adds one.

**Autostart is a registry Run value, and deliberately not a service.** A
service runs as another account, and every credential this app opens NATS with
- `.creds` files, `nats` CLI contexts - lives in the user's own profile. It
would also mean an installer, administrator rights, and one shared port for
every user signed in to the machine, which is a credential leak across
accounts in a program whose whole security model is "loopback only, and
authenticated". The Run key needs none of that. A Startup folder shortcut
would have done equally well but requires building a `.lnk` through COM; this
is a string.

**Autostart and the scheme handler are both re-checked on every start.** Both
record an absolute path to the executable. A binary that is moved, renamed or
re-downloaded silently stops being the one that gets launched, and the failure
is invisible - nothing happens at sign-in, and nothing says why. `Sync` only
rewrites when the stored string differs, so the entry must be byte-stable
between calls or it would rewrite on every start forever.

**Quit-on-close is the idle timeout, set from a setting.** The backend cannot
see a window close; it sees the last push-channel socket go. So the setting
just picks the idle timeout - a 30 second grace when on, which a reload's
dropped-and-reopened socket fits inside, and none when off - and
`Server.SetIdleTimeout` applies a change at once. `--idle-timeout`, when given,
wins for that run, and `-dev` ignores the setting so closing the Vite tab does
not take the backend with it. It is stored in `settings.json` beside the token
rather than in the browser, because every window must get the same answer and
a different browser would not share storage. Off by default: a process that
outlives its windows is what autostart and the persisted token are built for.

**The push channel opens at page load, not on first use.** It used to open only
when something needed it - connecting to NATS, or monitoring - so a window that
never did either was invisible to the socket count, and closing it could never
trigger an idle shutdown. That was already a latent bug in `--idle-timeout`;
quit-on-close made it the main path.

**A dropped socket is reopened, and the idle countdown counts in steps.** A
socket going is not the same as a window closing, and it used to be treated
as if it were: the page never reopened one, so the backend quit under a
window that was still open, and the window went on looking normal. Details:

- The first retry is immediate, not on a timer, because a hidden window's
  timers can be held for a minute. After that it retries every 2s and shows a
  banner with a Start button (`natsdesk://start`, as on the offline page).
- When the socket is back the page asks `/api/status` and re-registers the
  `:8222` URLs, because the backend may be a new process.
- `countDown` runs one second at a time. A single timer that comes due while
  the machine sleeps fires the moment it wakes, before the page can
  reconnect. In steps, a sleep of any length costs one step.
- "last window gone" is logged, so the log can tell a drop from a close.

**With no window open for 30 seconds, the NATS connection is dropped.** A
message that arrives with no window open is shown to nobody, and a window
opened later makes its own subscriptions. Keeping the connection only kept
the old ones running, using up the 200 messages per window cap.
`Server.OnAway` does it, on the same countdown as quit-on-close. The `$SYS`
connection and the `:8222` URLs stay, because their credentials may have been
typed and are stored nowhere.

**The window title is how the backend finds the window.** It is the
connection's name and then the title in `index.html`, "prod - NATS Client",
and `browse.Focus` looks for that ending. The tray click and a second launch
both use it to bring back the open window. `natsdesk://open` does not: it is
the way out for a window whose session has expired, so it must open a fresh
one. An ordinary browser tab never matches, because the browser puts its own
name after ours.

**The banner has two cases.** A refused socket gives no reason, so the page
asks `/api/status`: a 401 means the backend is up and has forgotten this
session, and Start would do nothing. That case offers `natsdesk://open`
instead. The fresh window's cookie is shared, so the old window gets back in
at its next retry and reloads.

**A window that opens takes up the connection that is already there.** It used
to start as "Disconnected" whatever the backend was doing. `takeUpConnection`
asks `/api/status`, which carries the URL and context the connection was made
with, and only connects by itself when there is none, because a second connect
would cut off the window that made the first. A page also drops its own
subscriptions on `pagehide`, or every reload would leave a copy running.

**Auto-connect is one chosen context, not the last one used.** A quick look
at prod must not mean the next window opens on prod. Only the name is stored,
in `settings.json`; a typed URL cannot be chosen, because its credentials
would have to be stored somewhere. It acts when a window opens and at no other
time, so it never undoes a Disconnect. A backend that restarts under an open
window is a separate case: the page goes back to the context it was using.

**The tray icon is Windows only and written out by hand.** It exists because a
background process with nothing on screen could be stopped only from Task
Manager. `fyne.io/systray` needs cgo on macOS, and on Linux a tray depends on
the desktop, so those have the Quit button in settings instead. Details:

- The hidden window is an ordinary one, not message-only. Message-only windows
  do not receive `TaskbarCreated`, and without that the icon is gone for good
  when Explorer restarts, or never comes when we start before the taskbar.
- The icon is removed on exit. Windows leaves a dead one there otherwise.
- A click brings the open app window to the front, found by its title
  (`browse.Focus`), and only opens one when there is none. Chrome was seen to
  open a second window for the same `--app` URL. A second click within a
  second is ignored, because people double-click tray icons.
- `-dev` has none.

**`sw.js` is no longer empty, and it never actually shipped when it was.** It
sat at `frontend/` rather than `frontend/public/`, so vite never copied it and
nothing registered it; the PWA was installable on the manifest and icons
alone. It is now a real worker with exactly one job: serve `offline.html` when
a *navigation* fails. Nothing else is cached, and that restraint is the point
- an app shell served from cache while the backend is down looks like a
working app and then fails every single call. Non-navigation requests are not
intercepted at all, so a failed API call still surfaces as the transport error
`api.js` already reports.

**The offline page polls as well as offering a button.** The button navigates
to `natsdesk://start`, which is the only way a page can ask an operating
system to start a program. The poll is what recovers the window when the
backend comes up some other way - the binary double-clicked, or a sign-in
autostart finishing late - and it only runs while the document is visible, so
an abandoned tab is not left hitting the port forever.

**`natsdesk://start` must not open a window; `natsdesk://open` must.** Start is
sent by a page that is already open and polling, so a second window would be
noise. Open is the recovery path for the one case start cannot fix: a browser
that has lost its cookie, where reloading in place reaches the app shell and
then 401s. Note that the shell delivers the URL with a trailing slash added -
`natsdesk://start/` - which is the common form, not the odd one.

**macOS gets no URL scheme.** Schemes come from `CFBundleURLTypes` in an
application bundle's `Info.plist`, and a bare executable has no bundle.
Building one would mean shipping a directory instead of a file, which is the
packaging this project is arranged to avoid. The offline page's button simply
does nothing there, and the page says so.

**An `--app=` window's taskbar icon comes from the *favicon*, not from the
manifest.** That is why `index.html` points `rel="icon"` at `icon-192/512.png`
and not at `logo.svg`. The bare mark is edge to edge with a knocked-out
transparent interior, which is correct inside the UI - on a surface we control
- and wrong on a taskbar, where it rendered as a hollow ring with no padding
beside properly treated icons. The PNGs carry the launcher treatment: opaque
white behind the knockout and margin around the disc, matching the other
Stone-Age.io apps. `logo.svg` stays in `public/` as the vector source and is
deliberately referenced by nothing.

Three surfaces take an icon and they resolve differently, which is why getting
one right does not get the others right: the **exe and any pinned shortcut**
use the committed `.syso`, the **app window** uses the favicon, and an
**installed PWA** uses the manifest icons. All three now come from the same
PNG. To check the taskbar one for real rather than by eye, send `WM_GETICON`
to the window and save the handle through `Icon.FromHandle` - the padding and
the opaque corners are the tell.

**The `.syso` resources are committed.** That is what makes a plain `go build`
produce an exe with an icon, and it keeps the release build free of a
downloaded tool. `make winres` regenerates them. One trap: Windows ignores the
entire version string block unless `FileVersion` **and** `ProductVersion`
appear in `StringFileInfo` as strings - the numeric `FixedFileInfo` values are
not enough, and without them the properties dialog shows nothing at all while
the icon still works, which makes it look like the resource did not build.

**The built frontend is committed too, for the same reason.** `go install
...@latest` compiles the module as published - the committed files and nothing
else - and cannot run npm. While `frontend/dist` was ignored, that embedded a
directory holding only `.gitkeep`, and the app window showed a bare file
listing of it; the README had been recommending that install since phase 1.
Committing `dist` makes `go install` work and lets a fresh clone build with Go
alone. Three things keep it honest:

- `TestDistIsCurrent` in `frontend/` hashes the sources and compares them with
  `dist/.source-sha256`, which `make ui` writes after each build. A frontend
  change committed without its rebuilt `dist` fails `make test`. Line endings
  are normalised before hashing, because this checkout has CRLF and Linux has
  LF. `package-lock.json` is left out, because npm rewrites it with no change
  in the output.
- `.gitattributes` marks `dist` `-diff linguist-generated`, so minified output
  stays out of `git diff` and is collapsed in pull requests.
- `make clean` no longer deletes `dist/assets`: that is committed content now,
  and an index pointing at missing assets is a broken app.

A build must come out byte-identical whichever OS ran it, or `dist` churns with
every change of machine. The bundles already do: they contain no CR even from
a CRLF checkout, so their hashed names match. `index.html` did not. Vite
strips the dev-time `<link>` and `<script>` tags with their LF but not their
CR, and those stray CRs make git classify the file as binary, so autocrlf
leaves it alone and it is committed with whatever endings the build produced.
A `transformIndexHtml` hook in `vite.config.js` drops every CR. It drops them
rather than turning a stray one into a newline, because that would add blank
lines an LF checkout's build does not have. Verified by building from all-LF
and all-CRLF copies of the sources and comparing the output byte for byte.

**The port is fixed (4111) and must stay fixed.** An installed PWA's identity -
and therefore its stored preferences - is its origin, and the origin includes
the port. A port that moved between runs would strand the user's settings every
time. The fixed port is also the entire single-instance mechanism: if `bind`
returns `EADDRINUSE`, another copy is running, so open a browser at it and exit.
No lockfile, no stale pid, and the OS reclaims the port on a crash.

**`syscall.EADDRINUSE` does not match on Windows.** Winsock reports 10048
(`WSAEADDRINUSE`) and stdlib `syscall` exports no name for it on Windows.
Verified against a real double-bind. See `internal/server/addrinuse_windows.go`.

**Two security guards, and both are needed.** The token stops another local
process from driving the API just by knowing the port. The `Host` allowlist
stops a hostile web page reaching us by resolving its own domain to 127.0.0.1 -
DNS rebinding, which the browser performs happily and which `SameSite` does not
prevent. Vite shipped a CVE for omitting exactly this check.

**Messages are batched, and drops are reported.** Measured: ~1,000,000 msg/sec
published against a UI that forwarded every message as its own frame showed
**3.7 seconds** of main-thread lag. Batching per 50ms window plus a hard cap of
200 messages per window brought that to **5.7ms** under the same load. The log
only keeps a couple of hundred entries on screen, so forwarding more is work
whose result is discarded before anyone can read it. Excess is dropped
oldest-first (a firehose viewer wants the live edge) and **counted**, because a
silent gap in a message log is a lie. See `internal/ws/hub.go`.

**Payloads cross the wire base64-encoded.** The old client decoded to a string
on arrival and could only ever show a hex stub for binary. Now the bytes
survive end to end and only the *display* falls back to hex.

**The reply subject travels with every message.** Without it a request in the
log looks like any other message and nothing can answer it. The log shows it,
and Reply loads it into the composer's subject. Reply also *clears* the
reply-to box, because an answer that itself asks for an answer is almost never
meant, and a stale reply-to left over from an earlier publish would go out
with it unseen. Reply-to applies to Publish only; a request always makes its own inbox.
nats.go rejects a bad reply subject with the same `ErrBadSubject` as a bad
subject, so the error names both fields rather than blaming the wrong one.

**The composer is in one mode, Publish or Request.** It shows that mode's options
and button only, because in one row nothing said that Reply-to and Confirm stored do
nothing for a request. Ctrl+Enter does what the mode says. Anything that fills the
composer for one of them has to call `setSendMode`: Reply publishes, and Open in
Messaging from Services requests. A template keeps its mode.

**The subscribe options are closed, so the line says what they would do.** A queue
group, or system subjects hidden, changes what the next subscription shows.

**A request takes the first reply unless asked for all of them.** That is core NATS
request-reply: every subscriber gets the request and the requester keeps
whichever answer arrives first, so `$SRV.PING` with three services shows one.
"All replies" is a scatter-gather on its own inbox, and it waits for the
*whole* timeout. That matches `nats req --replies=0` (measured). It does not
stop when replies stall, as jsm.go's `DoReq` does for the services census.
A stall rule suits `$SYS` and `$SRV`, where every responder answers within
milliseconds of the rest. An application responder 800ms behind the others
would be cut off with nothing to say so, and that is a gap in the log.
Details:

- The inbox is `nc.NewInbox()`, not `NewRespInbox()`. The second matches the
  `_INBOX.<mux>.*` subscription that `Request` shares, which would get a
  copy of every reply only to discard it.
- A micro *endpoint* still answers once in "all" mode, because micro
  subscribes endpoints in queue group `q` by default. The `$SRV.*` control
  subjects have no queue group, and that is why they fan out.
- Replies past 200 (the log's on-screen limit) are counted and reported, not
  kept.
- No responders is still reported at once. `NextMsg` turns the server's 503
  into `ErrNoResponders`. The server sends the 503 only when nothing
  subscribes, so it never comes after real replies.
- Replies are pushed over the push channel as they arrive, tagged with a
  gather ID. They used to come back in one REST response when the window
  closed, and that felt broken: a 5s window with responders answering in
  milliseconds meant five seconds of "…" and then everything at once. The
  REST call still lasts the whole window, and the button still shows "…"
  until it closes. What it returns now is only the tally, `{count,
  truncated}`, plus the errors.
- The browser makes the gather ID (`crypto.randomUUID()`) and sends it with
  the request. The first reply can be pushed before the REST call returns,
  so an ID the backend handed back would arrive too late to label it. Every
  window gets every gather frame and ignores IDs it did not make.
- Replies take the batched path, not the control path. 200 replies can land
  in one 50ms window, and the control channel holds 64 frames and drops the
  rest without telling anyone. On the batched path a reply squeezed out by a
  busy subscription is at least counted in the "dropped" toast.
- The handler stays registered for 2s after the REST call returns
  (`GATHER_LINGER_MS`). The push channel holds frames for up to 50ms, so the
  last replies can arrive after the HTTP answer that ends the gather.

**A queue subscription is tagged, and the queue box clears after every
subscribe.** A queue member gets only its share of the traffic, which looks
exactly like lost messages unless the row says why. Clearing the box means
joining a group has to be asked for each time, never carried over unnoticed.
Saved subscriptions are keyed by subject *and* queue: `orders.>` alone and
`orders.>` in a group deliver different things and can both exist at once.

**The three monitoring sources are not interchangeable, and one of them cannot
be merged with the data connection even in principle.** A `nats.Conn` is bound
to one account for its lifetime, so a system-account view is *mandatorily* a
second connection. Only `$SYS` fans out across a cluster in one request and
pushes events as they happen; only `:8222` works where nobody has provisioned a
system user; only the data connection needs no configuration at all, because
the server auto-imports `$SYS.REQ.ACCOUNT.PING.{STATZ,CONNZ}` and
`$SYS.REQ.USER.INFO` into every account, scoped to that account.

**The cluster grid is pushed, not polled.** `$SYS.SERVER.*.STATSZ` arrives from
every server every ten seconds by default, which is a live grid for free. The
scatter-gather (`$SYS.REQ.SERVER.PING`) runs only on connect - so the grid is
populated at once instead of after a ten second wait - and when someone presses
refresh.

**A rate is a pointer.** "We have not seen a second sample yet" and "the rate is
zero" are different facts, and showing 0 msg/s for a busy server we have only
just met is a made-up number presented as a measurement.

**Rates are measured on the server's own clock**, from `ServerInfo.Time` or
`Varz.Now`, never ours. The interval that matters is the one the counters
accumulated over, and in a cluster the samples come from several machines whose
clocks may not agree with ours or with each other. A counter that goes backwards
means the process restarted, so that interval is skipped rather than reported as
a large negative rate.

**A scatter-gather is a census, so `RefreshServers` prunes.** Two things make
this necessary: a server that is killed rather than shut down never sends
`SHUTDOWN`, and a server that restarts comes back with a **new ID** - NATS
generates one per process - so its old row would sit in the grid forever. Pruning
only touches rows from the same family of sources; a `$SYS` census knows nothing
about servers reached over `:8222`. Between censuses the UI dims a row whose
`seen` is older than three heartbeats rather than dropping it, because a grid
that silently loses a line does not tell you anything went away.

**A fresh inbox per scatter-gather, deliberately.** nats-surveyor keeps one
long-lived inbox with a per-poll key, and the original plan called for the same.
It is not worth it here: the grid is pushed, so a scatter happens on connect and
on an explicit refresh, and one subscribe/unsubscribe at that rate costs nothing
against the bookkeeping. Revisit only if something ever polls faster than about
once a second.

**`:8222` has no authentication of any kind**, and setting `https_port` forces
the server to `ClientAuth = NoClientCert`, so client certificates cannot gate it
either. Anything it returns is readable by whoever can reach the port. Its TLS
settings are its own in the UI, because the monitoring port routinely has a
different certificate - often a private CA - from the client port.

**The system-account panel takes a `.creds` file, and needs to.** Operator
mode is exactly where a `$SYS` user exists at all, so JWT is the *likeliest*
way to authenticate that connection, not an edge case. It reuses
`natsconn.AuthOptions.Option` - which is why that method is exported - so the
resolution order is identical to the main connection form: creds, then token,
then user/password.

**Only the monitoring URLs are remembered; the system-account credentials are
not.** URLs are addresses. Credentials belong in the NATS CLI context that
already holds them, which is why the system-account panel offers the context
picker first. The backend holds the system connection for the life of the
process only, so the saved URLs are re-registered on load - otherwise the form
would show URLs that are not actually in use.

**Monitoring events take the batched WebSocket path; the grid and status take
the control path.** On a cluster with connection churn,
`$SYS.ACCOUNT.*.{CONNECT,DISCONNECT}` arrives as fast as clients come and go,
which is a firehose by any other name. A grid update or a source going down is
rare and must not be dropped.

**An endpoint loads when it is picked, and picking a server only filters it.**
There is no Load button: changing the endpoint or the source asks at once,
opening the tab asks again, and ⟳ is the explicit re-ask. Every endpoint is a
scatter-gather, so the answer already holds each server's reply, and the
server picker (or a click on a grid row) filters it without a second request.
Choices to keep:

- The source picker offers only sources that can answer, and hides itself
  when there is one. When the chosen source goes away the view moves to the
  other one, or clears, rather than showing a cluster it can no longer see.
- Answers are sorted by server name. They arrive in reply order, which moves a
  server around between refreshes.
- A `:8222` answer carries `server_id`/`server_name`, added by the backend
  (`httpSource.identify`). healthz does not name its server, and it is the one
  where "which server" matters most, so the ID last seen at that base fills in.
- A stale answer for the same endpoint stays on screen while it refreshes,
  under a meta line that says when it was asked. A different endpoint never
  sits under a header naming the new one.
- Disconnecting `$SYS` prunes only the rows `$SYS` supplied. It used to clear
  the whole grid, which left it empty while `:8222` still saw every server.
  Clearing `:8222` does the same the other way round; its rows used to stay
  in the grid as if still watched.

**All servers get a summary line each; one server gets a card.** Above an
all-servers answer, `ENDPOINT_SUMMARY` in `ui.js` picks per endpoint the few
fields worth comparing across servers: a different version, a failed health
check, the meta leader. Clicking a line selects that server. A selected
server instead gets a card built from its grid row, which re-renders on every
heartbeat and so stays live, unlike the answer below it. Choices to keep:

- Neither shows a route *count*. Route pooling (three connections per peer
  by default since 2.10) makes a three-node cluster report 8. The routez line
  shows peers next to route connections, so the 8 is explained where it
  appears.
- The connz line says how many of the total this answer lists. connz answers
  one page of 1024 by default, and a page must not read as everything.
- The card's uptime is the server's `seen` minus its `start`, both server
  timestamps, so local clock skew cannot touch it.
- A summary line for a server the grid does not know cannot be clicked,
  because there would be no row to filter to.

**Monitor opens on Account, and the Servers pane is hidden until something can
fill it.** Account is the only part that works with no setup. Each source is one
line with a Set up button, and connecting one brings the pane back and switches
to Server.

**A source that is set up collapses to one line.** The system-account card
shows the context name, or the host when there is none, with the server
count and Disconnect. The `:8222` card shows the first URL and how many more,
with Edit and Clear. The forms used to fill the panel for the life of the
connection while none of their fields did anything. The status carries the
context name and the `:8222` insecure flag, so every window shows the same
thing, and "TLS not verified" stays visible on the collapsed card. Edit
reopens the form on the URLs actually in use, not on leftover edits, and only
a URL the backend accepts collapses it again.

**The topology map is built to show what is broken, not to look busy.** A
NATS cluster is a full mesh by design, so a healthy one always draws as every
server joined to every other, and the picture carries information only where
that breaks. So a working route is a faint line weighted by measured traffic,
and a missing one is red and dashed. The map is the server pane's other view
(Grid | Map, remembered per viewer), so clicking a node selects that server
exactly as a grid row does. `frontend/topology.js` has three parts kept
apart: `buildTopology` (rows to a model), `layoutTopology` and
`renderTopology`. It imports only `utils.js`, so the model loads in Node
without a DOM, which is how its failure cases were checked: a missing route
cannot be produced on a local rig, because routes gossip. Choices to keep:

- **Route data rides the grid rows**, from STATSZ: `route_links` grouped per
  peer (the pool, three connections per peer by default, would read as 8
  routes in a three-node cluster), `gateway_links`, and the meta leader and
  its peers. Link rates follow the row's rules: the server's clock, none on
  first sight, none across a reset. Leaf nodes are not in STATSZ and no event
  covers them (`LEAFNODE.CONNECT` is internal), so the map asks leafz when it
  opens, on ⟳, and every 30s while it is on screen and the window visible.
  Over `:8222` nothing is pushed, so it asks routez and gatewayz too, and says
  those routes have no rates.
- **Only a known empty list is a missing route.** `route_links_known` is false
  for a `:8222` row and for a server that does not name its route peers, and
  unknown is never drawn as missing. Expected pairs are within one cluster,
  between servers that are both up and both known; "N of M routes" counts the
  same pairs on both sides.
- **A server that has stopped reporting is not believed about its routes.**
  Its last report lists routes its peers dropped when it died, and drawing
  those as up was the first bug the live kill test found. Its routes are grey
  and down, not red and missing, because the reason is already on screen. Its
  peers' fresh reports still count. It also comes first in its label and in
  the status line, ahead of its JetStream standing, which follows from it.
- **A route to a server nobody can see is a ghost node**, and a gateway to a
  cluster the source cannot see is a ghost cluster. Seeing that n1 and n2
  route to an n4 that says nothing is the point.
- **Gateways are per pair of clusters.** Every server keeps its own outbound
  connection to every other cluster, so a server lacking one while its
  neighbours have it turns the line amber and is named in the tooltip. A
  gateway's name is taken to be its cluster's name, which nats-server
  requires.
- **The meta leader is decided by vote**, among servers that are up, and a
  split is reported rather than resolved silently.
- **More than six leaf nodes on one hub become one counted node.** An edge
  fleet can hang hundreds off a server. A leaf whose server is already on the
  map is a line to that node, not a second circle.
- **The layout is deterministic** (rings in name order) so nothing moves
  between heartbeats. Two clusters stack along the pane's long side. The SVG
  is drawn 1:1 and only scaled down, never up; scaling three servers up to
  fill a wide pane blew the labels up to headline size.
- **Heartbeats redraw the map, so a redraw is held while the pointer is over
  it**, or the tooltip being read would vanish every few seconds. A click or
  a fresh leafz answer redraws at once. Keyboard focus is restored by node
  key across redraws.
- **Every refresh supersedes the one in flight**, and only the latest clears
  `topologyAsking`. Its idle value is `null`, not `""`: `""` is also "no
  source", and once made a disconnect look like a request already out, so
  nothing was asked again after a reconnect. Leafz answers are keyed by the
  server ID they carry, not by grid row; on a fresh connect they can land
  before the grid does.

**The Account view needs no setup, and says what runs out.** It asks the data
connection for `$JS.API.INFO`, `$SYS.REQ.USER.INFO`, and the account's own STATZ
and CONNZ, all at once, and each part fails by itself. `frontend/account.js` has
the model and the drawing. Details:

- Used and reserved are drawn apart, because the server checks each against the
  whole limit. A stream with a maximum size reserves all of it when it is made,
  so an empty account can refuse a new stream.
- A byte limit of 0 means none is allowed, and a negative one means no limit. For
  streams and consumers both mean no limit.
- An account can have a limit per replica count (`tiers`). The totals beside them
  then carry no limits, so each tier is drawn and the totals are not.
- The reserved part is striped, so it does not depend on telling two blues apart.
- Both ends of a leaf link answer CONNZ, and STATZ counts it at both. The end that
  accepted it knows the other server's name and the end that dialled has none, so
  `accountConnections` leaves out a dialled end whose own server is among the
  accepted. Links are listed apart from the clients.
- A client that gave no name is shown by its login, which CONNZ sends only when
  asked (`auth`). With a JWT the login is a public key and the name is in the JWT.
  `name_tag` is the account's name and not the user's.
- A WebSocket client behind a proxy has the proxy's address, often 127.0.0.1. The
  server reads `X-Forwarded-For` but puts it only in its own log, and its
  `proxy_protocol` option is not for WebSocket. So the view says so instead.

**An event row says who and why.** The backend always sent the whole event
body; the row showed only the kind and the server. It now picks account, user,
client name, IP and the disconnect reason out of the client block, on a second
line so a narrow pane wraps it instead of truncating it, and a click expands
the full event.

**A context is edited as its own file, not through a form.** The settings
struct has two dozen fields and grows with the CLI; a form would silently drop
whatever it had not been taught about, so the dialog round-trips the file's raw
JSON and `internal/contexts.Save` hands it back through natscontext for
validation. Two consequences to keep: `Get` reads the **raw backend payload**
rather than a loaded Context, because a load has already expanded `~` and
`$VARS` and saving that back would rewrite a portable `~/x.creds` into an
absolute path belonging to this machine; and `Save` goes through
`NewFromBytesRaw`, the library's own "faithful roundtrip" entry point.

**`With*` options cannot clear a field.** Every one of them is
`if v != "" { s.X = v }`, so a load-then-apply-options editor can set a
password but never remove one. That is the other reason the editor is
JSON-shaped.

**Selecting a context to connect with is not the same as selecting it for the
CLI.** `context.txt` is read by every NATS tool on the machine, so changing it
is its own endpoint and its own button. Picking one in the popover only affects
this connection.

**The pill opens a list of connections, not a form.** Picking a saved
connection is the common job and typing a new server is the rare one, and the
popover used to lead with the form. Switching took four steps: open,
Disconnect, pick, Connect. Now NATS CLI contexts and profiles share one list,
because to someone switching they are the same thing. One click on a row
disconnects and connects, and arrow keys and Enter do the same from the
filter box. The form is behind "+ New connection", a profile's ✎ and its
Convert button (a context's ✎ opens its file, as everywhere else). Choices
to keep:

- The form's Connect always connects and replaces whatever is live, the same
  as a row. It no longer turns into Disconnect, and the URL is not locked
  while connected, because the form is now where you add or change a
  connection, and that has to work while connected. Disconnect is in the
  list's footer.
- A typed-URL connection gets a "not saved" row at the top while it is live.
  Without it the list would show nothing as connected, and the Disconnect
  button would have nowhere to appear. Its ✎ reopens the form as it was
  connected, credentials included. That is the way to save it, because "+ New
  connection" clears them. Saving it as a context makes the row that context.
- "+ New connection" clears the credentials but keeps the URL. Credentials
  left over from the last profile would go to a server nobody meant to give
  them to, out of sight below the URL.
- The pill shows the live connection, not the form's selection. The name
  beats the host, because "prod" says whether it is safe to publish and
  `mq.internal.example.com` does not. A context's `color_scheme` (blue,
  cyan, green, magenta, red, yellow, the CLI's own names for its table
  colours) colours the pill. That reuses a field the CLI already has instead
  of storing one of our own. A quick switch is also an easy mistake, and a
  red ring is the guard against it.
- The log gets a divider when the connection changes and there are messages
  above it. A divider with nothing after it is replaced, not stacked.
- Contexts are re-listed each time the pill opens, because they are files
  the CLI can change while the app runs.

**Save makes a NATS CLI context; profiles are left over.** A profile lived in
one browser origin's `localStorage`, with its secrets in plaintext, and only
nats-desk could use it. A context is a file the CLI shares. So the form's
button is "Save as context", and converting a profile is the same action:
its row's Convert loads it into the form and saves. Profiles still connect,
can be deleted, and show their picker only while any are left. Nothing new
is saved as one. Details that bite:

- **A profile's .creds becomes a file at `<config>/nats/creds/<name>.creds`**,
  worked out from `natscontext.ContextPath`, so it follows `XDG_CONFIG_HOME`
  like the contexts do. A profile holds the file's text, because a browser
  can only read an upload, and a context can only point at a file. jsm.go
  can inline creds as `data:;base64,…`, but nats CLI 0.3.0 reads that as a
  path and fails with "cannot find the file specified" (tested). Such a
  context would work here and break the CLI.
- **`POST /api/contexts/{name}` creates; `PUT` saves.** Create refuses an
  existing context (409) and an existing creds file. A creds file left
  behind by a deleted context is not ours to overwrite. It parses the creds
  before writing them, and removes the file again if natscontext then
  refuses the context. Watch for `:=` shadowing the named `err` in
  `Create`: the cleanup `defer` reads it, and a shadowed one once left the
  file behind. `TestCreateRemovesCredsWhenTheContextIsRefused` caught that.
- **Only the credential a connect would use goes in**: creds, then token,
  then user and password, the order `AuthOptions.Option` applies. natscontext
  refuses two kinds, and the others were never used anyway.
- **A context keeps its password.** A profile could leave it out and have it
  typed at each connect, and a context cannot ask. A user with no password
  therefore stops for a confirmation instead of saving an empty one.
- **Any modal dialog closes the popover.** So a save that stops to ask, is
  cancelled, or fails (most often a taken name) reopens the form with the
  field that needs attention focused (`reopenConnForm`). Otherwise nothing
  would be left on screen to correct.
- **Converting the live connection re-keys it** to the new context, and the
  profile is deleted only if the user agrees afterwards.

**A switch must not hear from the connection it replaced.** `nc.Close()`
queues the disconnected and closed callbacks to run asynchronously. Before
the switcher existed, Disconnect and Connect were separate clicks seconds
apart, so the old connection's "reconnecting" and "disconnected" always
landed first. Back to back, they can land after the new connection is up and
mark it dead. So the handlers report only for the manager's current
connection (`isCurrent`), and `Disconnect` reports "disconnected" itself,
synchronously, before it returns. Other windows learn of a disconnect from
that report. `TestSwitchingDropsTheOldConnectionsReports` fails without
this: it sees `[reconnecting disconnected]` arrive after the switch.

**`DeleteContext` refuses to delete the active context** unless it is the only
one. That refusal is the library's, and the UI shows it verbatim rather than
pre-empting it - the message names the problem exactly.

**Contexts are listed from raw payloads, never loaded.** `Registry.Load`
eagerly resolves the deprecated `nsc` field, which shells out to the `nsc`
binary. Listing five contexts must not run five subprocesses.

**`jsm.go`, not `orbit.go`, for contexts.** `orbit.go/natscontext` exports one
function - `Connect` - and cannot enumerate contexts, which a GUI picker needs.
It also parses `user_jwt` and never uses it, resolves `nsc` lookups and discards
the result, and hard-errors on Windows cert-store contexts.
`github.com/nats-io/jsm.go/natscontext` is what the `nats` CLI itself runs, and
`jsm.go/serverdata` then comes free in the same module for `$SYS` scatter-gather.
Measured cost: `nats.go` alone links to 6.3MB stripped; adding `natscontext`
takes it to 12MB; adding `serverdata` and the `nats-server` response types costs
only **1MB more**. Measured again when phase 3 landed it for real: the binary
went from 12.1MB to 14.6MB, so `natscontext` costs about **2.5MB**.

**`serverdata` is not in a tagged jsm.go release.** v0.4.1 does not contain the
package; it only exists on later commits, which is why `natscli` pins a
pseudo-version. We do the same.

**`serverdata.DoReqAsync` panics on a nil logger.** It calls `log.Debugf` with
no nil check. Pass `api.NewDiscardLogger()`.

**A KV watch must not start before its listener exists.** `WatchAll` replays
every existing key the instant it opens, and that replay is the *only* thing
that populates the key list. Opening the bucket and starting the watch were
originally one endpoint, so the whole replay landed before the browser had
registered its handler and the list came up empty. `POST /api/kv/open` and
`POST /api/kv/buckets/{bucket}/watch` are separate for that reason - do not recombine them.

**Key changes are batched but never dropped, and carry no values.** They used
to take the control path one frame at a time. Its channel holds 64 frames, so
opening a 2500 key bucket on a local server listed 973 keys and said nothing
(measured). `client.queueKv` in `internal/ws/hub.go` keeps every key and
flushes with the 50ms tick; a key that changes twice in a window is one entry,
so a busy key cannot grow the batch. Details:

- The watch is `MetaOnly`. The list needs names and operations, and the
  replay otherwise downloads every value in the bucket. The delete marker is a
  header, so it still arrives.
- Each change names its bucket and the page ignores another bucket's, because
  a batch can be flushed after the user has switched.
- `filterList` reads `textContent`, never `innerText`. `innerText` forces a
  layout, and hiding the previous row has just invalidated it, so one keystroke
  over 2500 keys took 35 seconds.
- Key rows are `content-visibility: auto`, which is what makes a plain list
  good enough here. No virtual scrolling is needed at this size.

**Every key operation names its bucket; the backend has no open bucket.** It
used to have one, and every window shares the backend. A second window opening
another bucket sent the first window's next Put there, and clicking quickly
through three buckets in one window did the same over a 20ms link: 1000 writes
made with one bucket on screen landed in another (measured). Do not bring back
a "current bucket" on the Go side. Details:

- `Manager.kvBuckets` is only a cache of handles, saving a lookup per call.
- Each window starts its own watch and stops it by ID, on switch and on
  `pagehide`. One watch per connection meant a second window froze the first
  one's key list while it still said "Watching".
- Switches are still queued in the page (`kvSwitch`), because a page keeps one
  watch and two opens in flight could stop the wrong one.
- A key's value or history that arrives after another key or bucket was picked
  is dropped (`kvLoadSeq`), or the editor would show a value under a name that
  is not its own.

**The key list is sorted, by plain string order.** The replay arrives in the
order keys were last written, which is no order to look for one in.
`addKvKeys` sorts each batch and walks the list once to place it. Not
`localeCompare`, which ignores punctuation and mixes the branches of a dotted
name together.

**Every window has its own stream tail, under an ID the page makes up.** There
used to be one: clicking any stream in a second window stopped the first one's
tail while its button still said Stop, and two windows tailing at once each
showed both streams. The page makes the ID, as for a gather, because the first
message can arrive before the call that starts the tail returns. A stop that
overtakes its start is sent again once the start returns.

**A stream answer that something newer has overtaken is dropped**
(`streamLoadSeq`, `streamViewSeq`), or the pane would show one stream while
Purge and Delete act on another. `stopTailUi` runs before anything else fills
the message pane, so that is where the second one is counted.

**A message fetch asks for no more than there is.** `Fetch(200)` for a 50
message range waits its whole 3 second timeout for the other 150, which was
every load. `StreamMessageRange` caps it by the range and by the consumer's
`NumPending`, which also covers a subject filter and an empty range.

**A purge reports how many messages went, and its selector is decoded
strictly.** A mistyped subject purges nothing and must not look like success,
and `Stream.Purge` throws the count away, so `PurgeStream` makes the API
request itself. `decodeConfig` refuses an unknown field there because a
dropped selector would purge everything.

**A pause ends on the server's clock.** The API takes an end time, not a
length. `PauseConsumer` adds the length to the consumer info's own timestamp.
Pause needs nats-server 2.11 and reset needs 2.14; an older server does not
answer at all, so `newerServerErr` turns that silence into a version.

**"Who gets this?" takes one whole subject and sends nothing.** `Receivers` asks
the data connection for the account's CONNZ, filtered by subject, and for the
streams that take it and their consumers. Details:

- The CONNZ request crosses a leaf link, because both sides are one account to it.
  So both sides answer, and a leaf connection's interest repeats subscribers
  already listed. Clients are listed once and the links are shown apart. The far
  end also reports what this side wants, and that link is dropped.
- A refused question and nobody listening look alike, so a part that could not be
  checked says so, and then the answer never says that nobody gets it.
- A stream that changes the subject is matched to its consumers by the new one.
- A stream with interest retention and no consumer for the message drops it, so it
  is not said to store it.
- Accounts that import the subject cannot be seen from here, and the dialog says so.

**"Confirm stored" is a choice, not how Publish works.** A plain publish cannot
know whether a stream kept the message, and waiting for an answer would fail
on every subject no stream takes. `PublishStored` words each failure by what is
known: with a timeout, ordinary subscribers may well have had the message. It
uses the reply subject, so Reply-to is disabled with it, and answering a
logged request turns it off.

**"To composer" is not offered for a binary message.** What the page holds is a
hex preview, and sending that in place of the bytes is the bug the KV editor
had. `entryMessages` in `ui.js` keeps each entry's message, because the entry on
screen may be truncated or laid out differently. Headers always open with it:
a `Nats-Msg-Id` sent again makes the stream drop the message as a duplicate.

**The stream list hides `KV_` and `OBJ_` streams behind a checkbox with their
count.** Hidden without the count would read as missing. A row shows its size as
well as its name, so `filterList` matches `data-filter` when a row has one.

**A stream or consumer with no leader to answer for it is listed, as unavailable.**
The library's `ListStreams` and `ListConsumers` drop the names the server puts under
`missing`, so one with too few of its servers up vanished from the list. `listAll`
asks for the pages itself; use it instead of the library's. Details:

- The server can also send it as an ordinary one that holds 0 messages, and a
  consumer then has no name outside its config. Nobody could be asked, so that is
  made up, and it is left out.
- The server waits 4 seconds for a missing one before it answers, so `listTimeout`
  has to be longer.
- A page can hold fewer than its limit, because of the missing ones. So the
  next page starts at the limit and not at the count.
- It has no details to open, so its row does nothing.

**Stream health is in the overview and on the list row, not in a tab of its own.**
`streamHealth` in `frontend/streamhealth.js` has the rules. Details:

- A replica's lag is counted in Raft operations and not messages.
- With exactly a majority of copies current, the stream works until one more fails,
  and the summary says so. One copy is how many streams are meant to be, so it is
  explained and not marked as a problem.
- A mirror that is behind is normal. One that has heard nothing for 30 seconds is
  not, and its lag is then only what it was when it last heard. The server reports
  a lag of 0 for an origin it has never reached, so that is checked first.
- A server that is not in a cluster shows no copies.
- The overview refreshes like the consumer strips do. The list does not.

**In the subject tree, a count is exactly what its row's pattern selects.**
`orders.eu.>` does not match `orders.eu`, so a name that is both a subject and a
branch gets two rows. Purge starts from the row's pattern, so one combined row
would show a number that Purge does not take. `frontend/subjecttree.js` has the
model, which touches no DOM, and the drawing. Details:

- Steps with only one way on are joined (`a.b.c.>`, or `a.b.c` when one subject
  is all there is), but never past a subject that holds messages itself.
- `StreamSubjects` asks for one page of 100,000 and the page says when there are
  more. `Stream.Info` in the library fetches every page, and a stream can have
  millions of subjects.
- A branch is drawn when it is opened, 200 rows at a time.
- It is not refreshed on a timer, because the answer can be several MB.
- It covers streams only. Live traffic would have to be counted in the backend,
  because the page does not get every message.

**The tabs are in three groups:** live traffic (Messaging, Services), stored data
(Streams, then KV Store and Objects, which are built on them), and what needs
attention (Failed messages, Monitor). A new tab goes in its group, not at the end.

**The Failed messages tab lists what consumers gave up on, from two places.**
(The code calls them problems.) The
server publishes an advisory when a message runs out of deliveries or is
terminated, and keeps neither. So the backend listens from the moment it
connects (`problemLog`, the newest 500), and reads any stream that captures
the advisories, such as the usual `DLQ_ADVISORIES`. The advisory ID merges the
two. Details:

- A nak is left out. It asks for a retry, which is not a failure.
- The log is in the backend because an advisory is sent once. One that came
  while a window was closed or reloading would be lost to the page.
- Only a running count is pushed, and only the latest one (`ProblemsSeen`). A
  consumer that fails everything reports as fast as it reads. The page asks for
  the list, once a second at most.
- The server refuses two streams that capture the same advisory. So "Record
  failures…" asks only for the kinds nothing captures, and a stream that takes some
  consumers' only is called partial. It opens the create dialog and makes
  nothing by itself.
- The advisory holds a sequence number, not the message. A message stored
  *after* it failed means the stream was made again, and is not shown. One in
  another JetStream domain is not looked up, because the number would find
  another message.
- "Send again" runs in the backend, because the page has only a preview of a
  binary payload. It leaves out every `Nats-` header: with `Nats-Msg-Id` the
  stream would drop the copy as a duplicate. The dialog says that every consumer
  of the subject gets it, not only the one that failed.
- A leaf node's failures do reach clients of the hub, with the leaf's domain on
  them. That is why the domain is checked.
- A consumer with no delivery limit, which is the default, never gives up, so its
  failures are never reported. `EndlessConsumers` names them, or an empty list
  would read as nothing failing. It asks about every stream, so it is a request
  of its own and runs only on a full load.
- It is a record of failures and not a dead-letter queue, and must not be worded
  as one: the stream holds reports, and the message is gone when its own stream
  drops it. Copying messages needs something that is always running, and this
  app is not. Automatic retries and bulk resend are left out for the same reason.

**A consumer's strip is placed by its counts, not only its sequences.** Every
strip runs from the stream's first message to its last, so they compare down
the list. `consumerProgress` in `utils.js` has the rules. Details:

- A consumer that filters by subject stays at the last message it matched.
  Drawn from its sequence alone, one with nothing left to read looked 100
  messages behind (seen on a live server). So no pending messages means it is
  at the end, and none unacknowledged means it has acknowledged up to there.
- The amber stretch runs from the oldest unacknowledged message to the last
  delivered. Acks can come out of order, so some inside it may be acknowledged
  already; the tooltip and the row give the real count.
- "Stalled" means it has messages to deliver and is at `max_ack_pending`. It
  looks the same as a consumer nobody is reading from, and the fix is
  different.
- The colours are blue and amber rather than the UI's green and amber, which
  colour-blind readers cannot tell apart.
- The list refreshes every 3 seconds, only while it is on screen and the window
  visible, and waits ten times as long as the last answer took. Rows are
  updated in place, because replacing one under the pointer loses the click.

**Our stream consumers expire after 10 seconds unused, not the library's 5
minutes.** Every load and tail makes one, and they filled the Consumers tab.
A tail always has a pull waiting on the server, which counts as use, so a
quiet stream does not end it.

**An unsaved KV edit is never replaced without asking.** `setKvValue` is the
only code that fills the editor, and it remembers what it put there, so an
edit is simply a value that differs from that. `okToDropKvEdit` guards
picking a key, Get, viewing a revision, switching bucket and disconnecting. A
new way to replace the value needs it too. Closing the window is not guarded.
Switching bucket empties the editor, because a value left on screen under
another bucket's name is not that bucket's. Opening the *same* bucket again
keeps it.

**The KV editor shows a value; it is not the value.** Saving what was on
screen once replaced a binary value with its own hex preview, and a JSON one
with every large number rounded. `setKvValue` takes the loaded value with its
bytes, and a save that changed nothing writes those bytes back. That covers
restoring an old revision too. A binary value leaves the editor empty, so
there is no preview text in it to save; typing replaces the whole value.

**JSON is laid out by `prettyJson`, never by
`JSON.stringify(JSON.parse(text))`.** The second rounds every integer past
2^53, and a message viewer that shows the wrong ID is worse than one that
shows raw text. `prettyJson` copies numbers as they were written.

**`IgnoreDeletes` would break the key list.** The UI removes rows on DEL and
PURGE, so those events have to arrive.

**Two jetstream String() methods lie about the wire format.**
`KeyValueOp.String()` gives "KeyValueDeleteOp" where the KV-Operation header
says "DEL" - the UI keys off the latter, so `kvOpName` maps them.
`StorageType.String()` gives "File", but `StorageType.UnmarshalJSON` accepts
only the lowercase `"file"`, so reporting the String() form produced a config
the edit dialog could show and the server would then reject on save. Marshal
the value itself and both directions agree.

**The stream, consumer and bucket dialogs are a form and JSON over one object.** The
form does not own the config. A field writes its own key when it is edited and
touches nothing else, so whatever the form has no field for survives, and a
line under the form names it. That is what makes a form safe here, where the
context editor stays JSON only. `frontend/configform.js` has the fields. Keep
nested settings (mirror, sources, placement, republish) out of it. Details:

- Durations and sizes are typed with units (`7d`, `10GB`) and shown in the
  largest unit that divides exactly, so nothing on screen is rounded. A
  duration with no unit is refused, because the JSON counts nanoseconds.
- Leaving the form is refused while a field has an error. The config still
  holds the value from before it, and the JSON would show that as current.
- A value a dropdown does not list (two replicas) is added to it, or the form
  would show a setting the config does not have.
- An update goes to whatever stream or bucket the config names, so an edit that
  changes the name is refused in the page. In JSON it could otherwise
  overwrite another stream's config.
- `max_ack_pending` is the odd one: blank is the server's 1000 and -1 is
  unlimited, so -1 is shown and typed as "unlimited". For the other limits
  blank already means that.
- One consumer filter is sent as `filter_subject`, several as
  `filter_subjects`. The server refuses both at once. It also refuses a start
  sequence or time left over from another deliver policy, so changing the
  policy removes it.
- A dialog with no `onSave` is read-only, which is how an ephemeral consumer
  is shown.
- A new stream carries no `duplicate_window`. The server's default shrinks to
  fit a short `max_age`; an explicit 2m is refused.

**A bucket update replaces the whole config, so `KvStatus` returns all of it.**
It used to list fields by hand and left out compression, republish and others,
and changing a description turned compression off.

**A dialog's title wraps and is not in capitals.** It often ends in a name. The
base `h3` style does neither, and a consumer called after a UUID pushed the
form out of its own dialog.

**Config endpoints refuse a field they do not know** (`decodeConfig`). A
misspelt `max_msgs` used to be dropped, and the stream was made unlimited with
a success message. It also names the field when an enum value is wrong, which
nats.go's own error does not.

**An object store transfer is streamed, and the library's defaults would break
it.** `internal/natsconn/object.go` works round three things in nats.go:

- With no deadline on its context, `Get` allows 5 seconds for a whole
  download. `idleContext` has a deadline that moves, so the limit is on one
  wait for NATS. The timer runs only during a read, because a paused download
  is not reading.
- `Put` makes a chunk of whatever one `Read` returns, which from a socket is a
  few KB. `fullReader` fills each chunk.
- `Put` removes the chunks of a failed upload on the context it was given. With
  the request's own, a cancelled upload would leave them in the bucket with
  nothing to show what they are. So giving up comes from the body's read error,
  and the context is never cancelled. `Disconnect` stops uploads first and waits
  up to 3 seconds for the same reason. A connection that is lost, or a process
  that is killed, does still leave the chunks.

A paused download logs "slow consumer". The library asks again from where it
was, which costs about 1 MB/s while paused and loses nothing (measured).

Other choices to keep:

- The digest is checked after the last byte is read. `copyVerified` holds the
  last read back until then and cuts the connection on a mismatch, because a
  short body is the only way to fail a download that has started.
- Content is only ever served as an attachment. An HTML object opened as a page
  would have this app's origin and so its session. The preview shows raster
  images, by their bytes and not their name; SVG is shown as text.
- An object's name goes in the query. `//` and `..` do not survive in a path.
- "Replace?" is a check before the upload and not a guarantee. The server has no
  conditional write for objects.
- A disconnect aborts the queue of uploads, or the rest would go to the bucket of
  the same name on the next connection.
- The list is refreshed by hand, by opening the tab and after a change made
  here. It is not watched, unlike KV keys.

**KV keys can contain "/".** The routes use `{key...}` trailing wildcards, and
the client encodes each slash-separated segment individually, so
`config/db/host` keeps its structure while everything else is escaped.

**A KV save only goes through if the key is still at the revision the editor
loaded.** An unconditional Put lets two editors overwrite each other: open a
key at revision 5, someone writes 6, and Save replaces 6 with neither side
told. `lastRevision` has three meanings: absent writes unconditionally, `0`
means create-only, and anything else means update only at that revision. A key typed
by name and never loaded is a create, so it cannot silently replace one that
exists. A refusal is **412**, not 400, carrying the revision the key is at
now (0 if deleted or purged), and the "Save anyway" that follows is
conditional on *that* revision, so a key that moves again while the dialog
is open is asked about again. Details that bite:

- Match both `ErrKeyRevisionMismatch` (from Update) and `ErrKeyExists` (from
  Create). Not `ErrKeyExists` alone: it matches by error code 10071, and a
  replicated bucket reports a failed Update as 10164.
- Create over a tombstone succeeds - jetstream handles the delete marker - so
  deleting your own key resets the editor to revision 0 and the next save
  recreates it, rather than conflicting with what you just deleted.
- Viewing an old revision from History does not change the loaded revision.
  Saving it is "restore this", and must still be refused if HEAD has moved.
- A KV revision is the bucket's *stream sequence*, shared by every key, so
  one key's revisions go 1, 3, 4 when another key wrote 2. A conflict
  dialog saying "now at revision 3" after a single outside write is correct.

**`ui.js` takes headers as a plain object.** They used to arrive as a NATS
`MsgHdrs`, which iterates as `[key, value]` pairs; `ui.js` was already
inconsistent about this, using `Object.entries` for stream messages and bare
iteration for live ones. It now uses `Object.entries` throughout. The UI has no
NATS library any more and should not expect one of its types.

**The Services tab is $SRV over the data connection, and needs nothing else.**
`$SRV.PING|INFO|STATS` are ordinary subjects in the user's own account, not
system subjects, so unlike `$SYS` monitoring there is no second connection and
no system user. A credential without publish rights on `$SRV.>` simply cannot
use the tab, and is told so (below).

**A census is INFO and STATS together, and never PING.** INFO says what each
instance is and what it serves, STATS how it is doing; the two scatter-gathers
run concurrently and are joined on the instance ID. Everything PING carries is
in INFO. Both replies are passed through raw, for the same reason the monitor
passes the server's endpoints through: a service may add to them (STATS
carries a custom `data` per endpoint), and re-modelling them would show less
than the service said. An instance that answered INFO but not STATS has no
`stats` at all, not zeros - the same rule as a rate being a pointer.

**Silence is not an empty account.** With nothing subscribed to `$SRV.INFO`,
the server answers "no responders" at once, and that is a complete answer: no
services. A publish the server *refuses* produces no such reply, only a timeout.
So zero replies with no "no responders" is reported as an error that names
`$SRV.>` permissions, never shown as an empty list. jsm.go's `DoReq` - the same
helper the account view uses - reports exactly that distinction, which is why
it is reused rather than reimplemented.

**The backend stores nothing about services.** `services.Discover` and
`services.Stats` are plain functions over the data connection: asked, answered,
handed back. The UI holds the census and the next one replaces it, so a
restarted instance - micro mints a new ID per process - shows as its old row
going and a new one arriving. An earlier version kept the census server-side
and marked missing instances "gone" for one census; it needed a connection
check, a merge and a cap exception, and bought a nicety. Do not bring it back
without a real need. Asked directly for its stats, a stopped instance answers
"no responders" (`ErrStopped`); a timeout stays a separate error, because the
instance may be alive and slow.

**An endpoint is a subject, not an address, and the request form says so.**
Instances usually share an endpoint's subject, so a request opened from one
instance reaches whichever answers: one of a queue group, or the fastest of
all of them with no queue group. The form shows who a request will actually
reach rather than implying the selected instance. Requests go through the
ordinary `/api/request`, so there is one request path with one set of timeout
and no-responder messages.

**The subject follows the selected instance.** In a fleet where each instance
has its own subjects - a device fleet registering `<prefix>.<device>.cmd.*` per
device - switching instance with an endpoint selected moves the subject to the
same endpoint on the new instance, and clears it if there is none. Leaving the
old one in the box would send a request meant for one device to another. The
payload is the user's and stays.

## Testing notes

Drive the **real UI** against a **real `nats-server`**. Do not verify through
`await import('/api.js')` in the console: that loads a separate module graph
from the app's own `<script type="module">`, so it reports on an instance the
app is not using.

`requestAnimationFrame` does not fire while the Browser pane is hidden, so it is
useless as a responsiveness probe there. Use `setTimeout` lag instead.

**Service workers cannot be tested in the Browser pane at all.**
`'serviceWorker' in navigator` is true and `isSecureContext` is true, but
`register()` fails with "An unknown error occurred when fetching the script"
while the same script fetches fine with 200 and the right content type. The
worker registers normally in real Chrome. Two ways to check it from outside
the browser, both used to verify this for real:

- Chrome's own registration store, `%LOCALAPPDATA%\Google\Chrome\User
  Data\Default\Service Worker\Database` - grep the `.log`/`.ldb` files for the
  origin, and a `REG:` entry naming `/sw.js` means it registered.
- **Window titles**, which is the good one. `offline.html` is titled
  "nats-desk is not running" and the app is titled "NATS Client", and an
  `--app=` window's title has no " - Google Chrome" suffix where an ordinary
  tab's does. So `EnumWindows` proves three separate things without driving a
  browser: that the launch produced an *app* window rather than a tab, that
  the offline page rendered with nothing listening, and that it recovered
  itself once the backend came up.

To produce the cold-PWA-click case by hand, stop the backend and run
`chrome.exe --app=http://127.0.0.1:<port>/` directly. That is exactly what the
installed shortcut does.

`--app=` windows are sometimes deduplicated by Chrome: asking for one whose
URL already has a window can focus that window instead of opening a second.
Close the window first or a launch test may look like it did nothing. Do not
rely on it either: a launch with `?token=` in the URL opened a second one.

To run a test copy beside the real one, give it another `-port` and point
`APPDATA` and `LOCALAPPDATA` at the scratchpad: the token, `settings.json` and
the log all follow, so the copy cannot change the real ones. Launch it from
the repo-root exe path, or with `-dev`, because a normal start re-registers
the `natsdesk://` handler to whichever exe is running. Point `XDG_CONFIG_HOME`
at the scratchpad too, and the copy sees only test contexts. natscontext
honours it on Windows, and `nats context add` run with the same variable
writes them there. Without it the copy lists, and can edit, the real ones.
A copy on another port is also another origin, so it starts with empty
browser storage: no profiles, no saved subscriptions.

To see a console window come and go, `EnumWindows` for visible windows of
class `ConsoleWindowClass` *or* `CASCADIA_HOSTING_WINDOW_CLASS`. This machine
hosts consoles in Windows Terminal, so the old class alone finds nothing.

Test rig config lives in the scratchpad, not the repo. Two rigs, on separate
ports so both run at once:

- a single server on 4222 with JetStream, `http_port: 8222`, an `APP` account
  and a `SYS` account with `system_account: SYS`. `APP` also carries an **nkey
  user**, which is what makes "the backend reads a credential file the browser
  could never touch" testable locally - a `.creds` file would need the server in
  operator mode.
- a three node cluster on 4322-4324 (monitoring 8322-8324, routes 6322-6324),
  same accounts, for the fan-out and the live grid.
- an **operator-mode** server on 4422 (monitoring 8422) for `.creds` auth,
  which plain accounts/users config cannot express. `nsc` is not installed on
  this machine and is not needed: `jwt/v2` and `nkeys` are already dependencies,
  and about a hundred lines generates an operator, a SYS and an APP account
  (APP with `Limits.JetStreamLimits.{Disk,Memory}Storage = -1`), a user per
  account written with `jwt.FormatUserConfig`, and a config carrying
  `operator:`, `system_account:`, `resolver: MEMORY` and `resolver_preload`.
  Generate it into the scratchpad; it must not ship in `cmd/`.
- for the topology map, the three node cluster with a `gateway` block (c1,
  7322-7324) and a `leafnodes` listener (7422-7424), a second cluster c2 on
  4521-4522 (monitoring 8521-8522, routes 6521-6522, gateway 7521-7522), and
  three leaf servers on 4621-4623 whose `remotes` log in as an `APP` user, so
  the hub binds them to `APP`. Hard-kill one c1 server to see the stale and
  down states; a graceful shutdown cannot be produced here (see below).

Set `server_name` in any test rig. Without it NATS reports the 56-character
server ID as the name, which is worth seeing once - it is what caught the grid's
name column pushing every other column out of the pane - but is unreadable
otherwise.

**nats-server on Windows accepts `--signal` only when installed as a service**,
so `ldm` and `stop` return "Access is denied" against a console-run server and a
*graceful* shutdown cannot be produced on this machine. `$SYS.REQ.SERVER.<id>.LDM`
is not an alternative - despite the name it is a *client* operation, and sending
it an empty body logs "Error unmarshalling kick client request". So the
SHUTDOWN and LAMEDUCK grid marking is covered by a unit test that feeds
`handleEvent` a crafted message, while the pushed-event path itself is proven
live with CONNECT, DISCONNECT and AUTH.ERR. The hard-kill case - no event at
all, row goes stale, census prunes it - is the one verified end to end, and is
also the more common one in practice.

Context tests must call `t.Setenv("XDG_CONFIG_HOME", t.TempDir())` first.
natscontext reads that on every call and caches nothing, so it is enough to
keep a test off the developer's real `nats` contexts - and running them
against those would be destructive.

Checking that a converted context really connects needs servers that check
credentials, and none of them need config files: `nats-server --user alice
--pass s3cret` and `nats-server --auth tok123`. A .creds file does not need
an operator-mode server either. A server with no auth accepts any creds, and
the client still has to read and parse the file to send them, which is the
part that can go wrong here. A throwaway user creds is about fifteen lines
with `jwt/v2` and `nkeys` (see `testCreds` in `internal/contexts`). Test
profiles are put straight into the test origin's `localStorage` under
`nats_profiles`, since the UI no longer creates them.

## Testing

`make test` runs without the race detector on purpose - `-race` needs cgo and a
C compiler, which the global `CGO_ENABLED=0` and a typical Windows dev box do
not provide. Use `make test-race` where a toolchain exists.

Coverage is currently thin and concentrated on the logic that is easy to get
silently wrong: the subject filter rules, the KV operation mapping, KV write conflicts,
purging only what was selected, what a publish that was not confirmed says,
where a consumer reset lands, key changes never being dropped on the way to the browser, which failures count as
problems and whose stream they name, which consumers never give up and finding the newest stored ones, sending a message again, one window's
bucket never redirecting another's writes or ending its watch, the same for
stream tails, a message fetch not waiting for messages that do not exist, our
stream consumers not outliving their use,
a bucket edit keeping the settings it did not touch, config errors naming the
field, object uploads and downloads (abandoned, slow, corrupt, never served as a page),
request scatter-gather, dropping a replaced connection's status reports, the
batching/drop accounting, the context editor's round-trip fidelity, creating
a context (where its creds land, never overwriting, cleaning up), the
monitoring rate arithmetic, who a subject reaches, listing streams and consumers that cannot be reached, what an ordinary user is told about its account, folding STATSZ route pools into one link per peer
(and their rates across a reset), which server a `:8222` answer came from, the
`natsdesk://` argument parsing, the token
file's accept/reject rules, and the idle countdown quit-on-close relies on -
that a reload survives it, that it runs its full length in steps, and that
turning it off cancels one already running.
`TestDistIsCurrent` is not a logic test but a guard on the repository: it is
what fails when `frontend/dist` falls behind its sources. The HTTP and NATS
layers are covered by driving the real UI against a real server, not by unit
tests.

`internal/services` is the exception, and so are `internal/natsconn`'s
`kv_*_test.go` (all but `kv_test.go`), `object_test.go` (here and in
`internal/api`), `stream_test.go`, `stream_ops_test.go`, `problems_test.go`, `streamlist_test.go`, `receivers_test.go` and `request_test.go`: they start a real
`nats-server` in the test process (loopback, random port; JetStream in a temp dir for the KV
tests). The KV tests pin down which error a stale revision produces and what
a tombstone does to a create-only write. The request tests pin down that a
gather hands each reply on as it arrives yet still waits for a slow
responder, that no responders fails at once while silence is a timeout, and
that the cap counts what it drops. The services tests register real micro services,
and what those check is mostly the server's behaviour - what "no responders" looks
like, what a refused publish looks like, when an unsubscribe takes effect - and
a fake would only encode guesses about all three. `censusTimeout` and
`maxInstances` are vars so the refusal and cap tests do not wait seconds or
start thousands of services. To stop an instance deterministically, `Stop()`
it and `Flush()` its connection: the flush returns only after the server has
processed the unsubscribes.

No test writes to the real Run key, the real `Software\Classes`, or the real
token path. Turning autostart on for whoever is running the suite is not a
side effect a test is entitled to, so `internal/autostart` tests only the
entry string - including that it is byte-stable, because `Sync` compares it
and an unstable one would rewrite the registry on every start. The registry
round-trip itself is verified by driving the real app.

## Status

- **Phase 1 (done):** server, auth, connect/disconnect/status/info,
  publish/request, subscribe with the system-subject filter, message push.
- **Phase 2 (done):** KV buckets, keys, history, live watch; JetStream streams,
  consumers, message-range fetch and live tail.
- **Phase 3 (done):** NATS CLI contexts - list, create, edit, delete, set the
  CLI default, and connect through one.
- **Phase 4 (done):** monitoring - data connection, separate `$SYS` connection
  and HTTP `:8222`, each independently configurable; a live cluster grid with
  rates, and an event feed.
- **Phase 5 (done):** desktop integration - no console window, an app-mode
  launch, a persisted session, autostart at sign-in, and a `natsdesk://`
  handler with an offline page so an installed PWA can start its own backend.
- **Phase 6 (done):** micro services - `$SRV` discovery on the data connection,
  instances with their stats, and a request form per endpoint that reads
  micro's error headers.
- **Phase 7 (done):** the Monitor tab made usable - endpoints that load when
  picked and filter by server, a live server card, per-server summary lines,
  events that say who and why, collapsed source cards - and a topology map of
  routes, gateways, leaf nodes and the JetStream meta group.
