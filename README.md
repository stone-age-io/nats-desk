# nats-desk 🪨

A local [NATS](https://nats.io/) client. One binary: it serves its own UI and
connects to NATS over the **native protocol**.

No `websocket {}` listener to configure. No Electron. No install ceremony.

```bash
nats-desk
```

That's it — your browser opens on the app.

## Why this exists

Browsers cannot open a raw TCP connection, so a browser-only NATS client can
only reach servers whose operator has enabled a websocket listener. Most
haven't. [stone-age-io/nats-client](https://github.com/stone-age-io/nats-client)
is that browser client, and its README has to open with a "Crucial Step"
explaining the server config you must change before it will work at all.

`nats-desk` moves the connection into a Go process using `nats.go`, so it talks
to **any** NATS server as-is. That also unlocks the things a browser structurally
cannot do: mutual TLS and custom CAs, importing your `nats` CLI contexts, the
`:8222` monitoring endpoints, and `$SYS` cluster monitoring.

## Install

Download the archive for your platform from the
[releases page](https://github.com/stone-age-io/nats-desk/releases), extract
it, and run `nats-desk`. There are builds for Linux, macOS and Windows on
amd64 and arm64, and FreeBSD on amd64.

Or, with Go installed:

```bash
go install github.com/stone-age-io/nats-desk/cmd/nats-desk@latest
```

On Windows, add `-ldflags=-H=windowsgui`. It builds a windowed program;
without it a console window flashes up every time the app starts:

```bash
go install -ldflags=-H=windowsgui github.com/stone-age-io/nats-desk/cmd/nats-desk@latest
```

The built UI is part of the repository, so this needs Go and nothing else. It
also means no Gatekeeper or SmartScreen prompt: those fire on the mark a
browser puts on files it downloads, and a binary built on your own machine
never carries one. Binaries from the releases page are not code-signed, so one
downloaded *with a browser* does get that prompt; fetching it with `curl` does
not. On Windows, "More info" then "Run anyway" gets past it; on macOS,
`xattr -d com.apple.quarantine nats-desk`.

## Use

```bash
nats-desk                  # start and open a browser
nats-desk --no-browser     # print the URL instead of opening one
nats-desk --port 4200      # listen elsewhere (see the note below)
nats-desk --idle-timeout 5m  # exit 5 minutes after the last tab closes
```

Running it twice does not start a second copy — the second invocation notices
the first and brings its window to the front (on Windows), or opens one.

By default the process keeps running after you close its window, so the next
one opens instantly. On Windows it has a tray icon while it runs: click it to
open a window, right-click it to quit. **Quit nats-desk** in the ⚙ settings
panel does the same on every platform. About 30 seconds after the last window
closes it disconnects from NATS; pick a context under **When nats-desk opens,
connect to** in the same panel and the next window connects by itself.

To have closing the window stop it instead, turn on
**Quit nats-desk when its window closes** in the ⚙ settings panel. It waits
about 30 seconds after the last window goes, so a reload, or a computer waking
from sleep, does not count.
`--idle-timeout`, when given, overrides this for that run.

### Install it as an app

In Chrome or Edge, use **Install** from the address bar or the ⋮ menu. You get a
windowed app with its own icon and taskbar entry, and no browser chrome.

A caveat worth knowing: an installed app's identity is its origin, and the
origin includes the port. If you change `--port`, the installed app and its
saved settings stay on the old one. Pick a port once.

## Features

### Connection
- **Native NATS** over `nats://` and `tls://`
- **Auth:** user/password, token, and `.creds` (JWT + NKey) files
- **Named profiles** with an explicit opt-in before any credential is stored
- **Live RTT** in the connection pill

### Messaging
- **Publish** with payloads and headers; `Ctrl+Enter` to send
- **Subscribe** with real-time logging, JSON formatting and syntax highlighting
- **Request/Reply** with a configurable timeout
- **Confirm stored** — have a publish wait for the JetStream stream that takes
  it, and say where it went: `Stored in ORDERS as #1042`
- **Who gets this?** — before you send, see which subscribers, queue groups,
  streams and consumers a subject would reach
- **To composer** — load a logged or stored message back into the composer, with
  its headers, to change it or send it again
- **Templates** — save subject/payload/header sets, and whether to publish or request,
  like a Postman collection
- **Hide system subjects** — subscribing to `>` also picks up every `$JS`,
  `$SYS`, `$KV` and `_INBOX` message, which is rarely what "everything" means.
  The filter runs in the backend, so the traffic never reaches your browser.
- **Binary-safe** — payloads are carried as bytes end to end, so non-UTF-8
  messages show a real hex view rather than a lossy stub
- **Honest under load** — a firehose is batched and capped so the UI stays
  responsive, and anything dropped is *counted and reported*, never silently
  skipped
- **QoL:** persistent subscriptions per server, click-to-fill, subject history,
  pause/resume, and a log direction toggle that only auto-follows when you are
  already at the live edge

### Object store

- **Buckets:** create, edit and delete, with the same form and JSON views as
  streams
- **Upload** with the button or by dropping files, with progress and Cancel. Files
  go straight through to NATS, so size is not limited by memory. Nothing is
  replaced without asking, and a cancelled upload leaves nothing behind
- **Download** of any size. The content is checked against its digest, and a
  corrupt object shows as a failed download rather than a finished file
- **Preview:** images, text, formatted JSON, and a hex dump for anything else

### JetStream KV
- **Buckets:** create, edit and delete, through a form or the full JSON config
- **Keys:** get, put, delete, and **purge** (purge also drops revision history)
- **History:** every revision of a key, newest first
- **Live watch:** the key list updates as other clients add and remove keys

### NATS CLI contexts
- **The same files `nats context` uses** - one created here works from the
  command line, and one created there shows up here
- **Connect through a context**, so a `.creds` file, an nkey seed or a client
  certificate is read from disk by the backend. This is the part a browser
  cannot do at all.
- **Edit the file's own JSON**, so a field this app has never heard of survives
  being edited here
- **Set the CLI default** explicitly - picking a context to connect with does
  not quietly change what every other NATS tool on the machine uses

### JetStream streams
- **Streams:** list with message counts and sizes, create, edit and delete. The
  streams behind KV buckets and object stores are hidden until asked for. The form covers
  the common settings (`7d`, `10GB`), and its JSON view has all of them
- **Stream health:** which server leads each stream, whether its copies are up to
  date, and how far behind a mirror or source is. A stream or
  consumer with too few servers up is listed as unavailable instead of disappearing
- **Consumers:** the same form and JSON views to create and edit, with
  pending/waiting/ack counts, redeliveries and the time of the last delivery
- **Failed messages:** what consumers gave up on or rejected, why, and what was in
  it, with a button to send it again. Shows failures since you connected, and earlier
  ones when a stream records the server's reports; the tab can set that stream up. It
  also names the consumers with no delivery limit, whose failures are never reported
- **Subject tree:** how many messages a stream holds on each subject and under each
  branch, with a jump to those messages or a purge of just that branch
- **Progress strips:** how far each consumer has got through the stream, what it
  is holding unacknowledged and what is still to come, side by side and live. A
  consumer stuck at its limit of unacknowledged messages is marked as stalled
- **Pause, resume and reset** a consumer. Pausing needs nats-server 2.11 or
  later, and resetting 2.14
- **Purge** everything, one subject, everything before a sequence, or all but
  the newest few; or delete a single message
- **Message inspector:** fetch by sequence range or from a point in time, with an optional subject
  filter, as a single batch rather than one request per message
- **Live tail:** follow new messages as they arrive

### Services
[NATS micro](https://github.com/nats-io/nats.go/tree/main/micro) services,
found over `$SRV` on the connection the app already has - no system user and
nothing to configure.

- **Census:** every service and every running instance, with its endpoints,
  request and error counts, average processing time and last error
- **Request form** per endpoint, which reads micro's error headers so a
  service's `400` shows as an error rather than a reply with an odd body
- **Honest about who answers:** an endpoint is a subject that instances usually
  share, and the form says whether one of a queue group or the fastest of them
  all will reply, not just the instance you clicked
- **Open in Messaging** hands a request to the composer when it needs headers
  or a template

### Monitoring
Three sources, each configured on its own, because they are not
interchangeable:

- **Your own account**, over the connection the app already has: JetStream usage
  against its limits, what your login may publish and subscribe to, and who is
  connected. Nothing to configure.
- **The `$SYS` account**, as a second connection - point it at a NATS CLI
  context and nothing is stored, or give it a URL with a `.creds` file or a
  username and password. The only source that reaches a whole cluster in one
  request and *pushes* events, so the grid updates with no polling and a client
  connecting shows up as it happens.
- **The `:8222` endpoints**, which need no NATS credentials at all - the
  fallback when no system user exists. They also have no authentication of their
  own, which the UI says plainly.

The cluster grid shows connections, subscriptions, CPU, memory and message
rates per server. Rates are computed on the server's own clock, and a server we
have only just met shows no rate at all rather than a fabricated zero. A server
that stops reporting is dimmed, not dropped.

## Security

The backend connects to NATS with your saved credentials, so its port is
treated as sensitive:

- It listens on **127.0.0.1 only**, never on all interfaces.
- Every request needs a session cookie, obtained once from a random token that
  is passed in the URL the app opens and then stripped from the address bar.
- The `Host` header is checked against an exact allowlist, which is what stops a
  malicious page from reaching the port by pointing its own domain at
  `127.0.0.1` (DNS rebinding).
- No CORS headers are sent.

If you use `--no-browser`, the printed URL contains that one-time token. Treat
it like a password.

## Building

Requires Go 1.25+, plus Node 18+ for the `make` targets that rebuild the
frontend.

```bash
make build        # frontend + binary for this platform
make build-all    # every supported target, from this one machine
make test
```

The built frontend in `frontend/dist` is committed, because that is what
`go install` builds from. After changing anything in `frontend/`, run
`make ui` and commit `frontend/dist` with the change. `make test` fails if you
forget.

On Windows without `make`, link with `-H=windowsgui` yourself. A plain
`go build` produces a console program, which flashes a terminal window open on
every launch:

```bash
go build -trimpath -ldflags "-s -w -H=windowsgui" -o nats-desk.exe ./cmd/nats-desk
```

Without `make`, `make ui` is `npm run build` in `frontend/` followed by
`go test ./frontend -run TestDistIsCurrent -update`.

`CGO_ENABLED=0` throughout, so a single machine cross-compiles Linux
(amd64/arm64), macOS (amd64/arm64), Windows (amd64/arm64) and FreeBSD without a
CI matrix.

For frontend work with hot reload, run `make dev` and then `npm run dev` in
`frontend/` — Vite proxies the API and WebSocket to the Go process.

## License

See [LICENSE](LICENSE).
