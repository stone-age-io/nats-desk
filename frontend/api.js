// ============================================================================
// BACKEND CLIENT
// ============================================================================
// Drop-in replacement for the old nats-client.js. Every exported name and
// signature is the same, so main.js only changed its import line - the NATS
// connection now lives in the Go process instead of in this tab.
//
// Two channels:
//   - fetch, for anything request/response
//   - one WebSocket, for everything the server pushes (messages, KV watch,
//     stream tail, connection status, RTT)
//
// Functions that used to be synchronous are async now. main.js already
// awaited most of them; the few that did not are noted at their call sites.

// ============================================================================
// PAYLOAD ENCODING
// ============================================================================
// Payloads cross the wire base64-encoded, so a message is real bytes rather
// than a lossy string. The old client decoded on arrival and could only ever
// show a hex stub for binary; now the bytes survive and only the *display*
// falls back to hex.

const strictDecoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/**
 * Decode a payload for display, detecting binary data.
 * Same contract as the old decodePayload: a string, or a hex preview.
 */
function decodePayload(b64) {
  return decodeValue(b64).value;
}

/**
 * The same, for a value that can be saved again. `value` is for display:
 * when `binary` is set it is a hex preview and not the content. `raw` is the
 * exact bytes, still base64, for putKvValue to write back.
 */
function decodeValue(b64) {
  const raw = b64 || "";
  const bytes = b64ToBytes(raw);
  try {
    return { value: strictDecoder.decode(bytes), binary: false, raw };
  } catch {
    const preview = Array.from(bytes.slice(0, 64))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ");
    const value = `[Binary: ${bytes.length} bytes]\n${preview}${bytes.length > 64 ? " …" : ""}`;
    return { value, binary: true, raw };
  }
}

// ============================================================================
// HTTP
// ============================================================================

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    // fetch only rejects on transport failure, which here means the Go
    // process is gone - the browser tab outlived it.
    throw new Error("nats-desk backend is not responding. Is it still running?");
  }

  if (res.status === 401) {
    const err = new Error("Session expired. Relaunch nats-desk to reconnect.");
    err.status = 401;
    throw err;
  }

  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(text.slice(0, 200));
    }
  }

  if (!res.ok) {
    // The status and body ride along for the few callers that act on more
    // than the message - a KV write conflict carries the key's revision.
    const err = new Error((payload && payload.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.body = payload;
    throw err;
  }
  return payload;
}

const get = (p) => call("GET", p);
const post = (p, b) => call("POST", p, b);
const put = (p, b) => call("PUT", p, b);
const del = (p) => call("DELETE", p);

// ============================================================================
// PUSH CHANNEL
// ============================================================================

let ws = null;
let wsReady = null;
const subHandlers = new Map(); // subscription id -> onMessage
const gatherHandlers = new Map(); // requestAll gather id -> onReply
let statusHandler = null;
let statsHandler = null;
let kvWatchHandler = null;
let kvWatchId = null;
let tail = null; // this window's stream tail, { id, onMsg }
let droppedHandler = null;
let problemsHandler = null;
let backendHandlers = {};
let channelLost = false; // the socket has dropped and is not back yet
let retryTimer = null;

const WS_RETRY_MS = 2000;
let monitorHandlers = {};

/**
 * Called when the backend had to drop messages to keep the UI responsive.
 * Set by main.js so the count surfaces as a toast rather than a silent gap.
 */
export function setDroppedHandler(fn) {
  droppedHandler = fn;
}

/** Called with how many failed messages the connection has seen so far. */
export function setProblemsHandler(fn) {
  problemsHandler = fn;
}

/**
 * Monitoring arrives unprompted, so it needs handlers rather than a return
 * value: the cluster grid, the event feed and the source status all change
 * because a server said something, not because the UI asked.
 */
export function setMonitorHandlers({ onServers, onEvent, onStatus }) {
  monitorHandlers = { onServers, onEvent, onStatus };
}

/**
 * onLost(expired): the backend stopped answering, or it answers but no longer
 * accepts this window's session. onBack(dropped): it is back, and `dropped`
 * says the NATS connection we had is gone. A socket that drops and reopens at
 * the first attempt reports only onBack.
 */
export function setBackendHandlers({ onLost, onBack }) {
  backendHandlers = { onLost, onBack };
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}

/**
 * Open the push channel, or return the existing one.
 *
 * Resolves once the socket is open so callers can be sure a subscription
 * created straight afterwards will not miss its first messages.
 *
 * A socket that closes is always reopened. The backend counts sockets to tell
 * whether a window is open, so a window that lost its socket and left it at
 * that would have the backend quit underneath it.
 */
function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return wsReady;
  }

  wsReady = new Promise((resolve, reject) => {
    ws = new WebSocket(wsUrl());
    let opened = false;
    ws.onopen = () => {
      opened = true;
      resolve();
      if (channelLost) channelBack();
    };
    ws.onerror = () => reject(new Error("Could not open the push channel"));
    ws.onclose = () => {
      ws = null;
      wsReady = null;
      channelLost = true;
      if (opened) {
        // At once and not on a timer: a hidden window's timers can be held
        // for a minute, which is longer than the backend waits.
        openPushChannel();
        return;
      }
      reportLost();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(openPushChannel, WS_RETRY_MS);
    };
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      dispatch(frame);
    };
  });
  return wsReady;
}

/** A refused socket does not say why, so ask over HTTP, which does. */
async function reportLost() {
  let expired = false;
  try {
    await get("/api/status");
  } catch (err) {
    expired = err.status === 401;
  }
  if (channelLost && backendHandlers.onLost) backendHandlers.onLost(expired);
}

/**
 * The channel is open again after a drop. Status changes pushed in between
 * were missed, and a backend that restarted has no NATS connection at all, so
 * ask rather than go on showing one that may be gone.
 */
async function channelBack() {
  channelLost = false;
  let dropped = false;
  if (connected) {
    try {
      const status = await get("/api/status");
      if (!status.connected) {
        connected = false;
        dropped = true;
        if (statusHandler) statusHandler("disconnected", null);
      }
    } catch {
      // Gone again already; the socket's own close handler deals with it.
    }
  }
  if (backendHandlers.onBack) backendHandlers.onBack(dropped);
}

/**
 * Open the push channel at load rather than on first use.
 *
 * The backend counts open sockets to tell whether any window is still showing
 * the app, and that count is what quit-on-close and --idle-timeout act on. A
 * window that never connected to NATS would otherwise never be counted, and
 * closing it could never stop the process. A failure here needs no handling:
 * the socket's close handler reports it and tries again.
 */
export function openPushChannel() {
  connectWs().catch(() => {});
}

function dispatch(frame) {
  switch (frame.type) {
    case "batch":
      // A burst arrives as one frame so it costs one parse and one render
      // pass rather than hundreds. Order within the batch is preserved.
      for (const f of frame.frames) dispatch(f);
      break;
    case "dropped":
      if (droppedHandler) droppedHandler(frame.count);
      break;
    case "msg": {
      const h = subHandlers.get(frame.subId);
      if (h) {
        const { value, binary } = decodeValue(frame.data);
        h(frame.subject, value, false, frame.headers || null, frame.reply || "", binary);
      }
      break;
    }
    case "gather": {
      // Every window gets every gather's replies; another window's ID is
      // simply not in this map.
      const h = gatherHandlers.get(frame.id);
      if (h) h(toReply(frame));
      break;
    }
    case "status":
      // Track it here so isConnected() can stay synchronous, which is what
      // main.js expects at its call sites.
      connected = frame.state === "connected";
      if (statusHandler) statusHandler(frame.state, frame.err ? new Error(frame.err) : null);
      break;
    case "stats":
      if (statsHandler) statsHandler({ rtt: frame.rtt });
      break;
    case "kv":
      if (kvWatchHandler) kvWatchHandler(frame.changes);
      break;
    case "problems":
      if (problemsHandler) problemsHandler(frame.seen);
      break;
    case "monitor_servers":
      if (monitorHandlers.onServers) monitorHandlers.onServers(frame.servers || []);
      break;
    case "monitor_event":
      if (monitorHandlers.onEvent) monitorHandlers.onEvent(frame);
      break;
    case "monitor_status":
      if (monitorHandlers.onStatus) monitorHandlers.onStatus(frame.status);
      break;
    case "tail":
      // Every window gets every tail's messages; another window's has an ID
      // that is not ours.
      if (tail && tail.id === frame.id) {
        tail.onMsg(toStreamMsg(frame));
      }
      break;
  }
}

// ============================================================================
// CONNECTION
// ============================================================================

/**
 * Connect. Pass `authOptions.context` to connect through a NATS CLI context
 * instead, in which case nothing else is sent: the context carries its own URL
 * and its own credentials, and the backend resolves the creds file, nkey or
 * client certificate that this tab could never read itself.
 *
 * The response carries `url` - what the backend actually dialled - which is
 * the only way the UI learns a context's server address.
 */
export async function connectToNats(url, authOptions, onStatusChange, onStats) {
  statusHandler = onStatusChange;
  statsHandler = onStats;

  await connectWs();
  const body = authOptions.context
    ? { context: authOptions.context }
    : {
        url,
        credsText: authOptions.credsText || "",
        user: authOptions.user || "",
        pass: authOptions.pass || "",
        token: authOptions.token || "",
      };
  const res = await post("/api/connect", body);
  connected = true;
  serverInfo = res.info || null;
  return res;
}

/**
 * Take up the connection the backend already has, if it has one: this window
 * was reloaded, or another window made it. Returns what the connection is, or
 * null when there is none.
 */
export async function attachToNats(onStatusChange, onStats) {
  await connectWs();
  const status = await get("/api/status");
  if (!status.connected) return null;
  statusHandler = onStatusChange;
  statsHandler = onStats;
  connected = true;
  serverInfo = status.info || null;
  return status;
}

export async function disconnect() {
  subHandlers.clear();
  kvWatchHandler = null;
  kvWatchId = null;
  tail = null;
  connected = false;
  serverInfo = null;
  try {
    await post("/api/disconnect");
  } catch {
    // Disconnect is best-effort: if the backend already dropped the
    // connection there is nothing left to tear down.
  }
}

let connected = false;

export function isConnected() {
  return connected;
}

let serverInfo = null;

export function getServerInfo() {
  return serverInfo;
}

// ============================================================================
// SUBJECT CLASSIFICATION
// ============================================================================
// The backend owns the actual filtering - it drops system subjects before a
// message crosses the wire, so isSystemSubject lives in Go now. This one stays
// because the UI needs the answer before any round trip, to know whether the
// "hide system subjects" checkbox means anything for what has been typed.

/**
 * Would excluding system subjects change anything for this pattern?
 *
 * Only meaningful when the first token is a wildcard: `>` and `*.foo` sweep up
 * $/_ traffic nobody asked for, while `$JS.EVENT.>` asks for it deliberately
 * and would otherwise be filtered down to nothing.
 */
export function canExcludeSystem(subject) {
  const first = subject.split(".")[0];
  return first === ">" || first === "*";
}

// ============================================================================
// PUB / SUB
// ============================================================================

/**
 * Subscribe. `onMessage(subject, data, isRpc, headers, reply)` - reply is the
 * message's reply subject, or "" when it has none.
 *
 * `opts.queue` joins a queue group: the server then gives each message to one
 * member of the group, so this window sees only its share.
 */
export async function subscribe(subject, onMessage, opts = {}) {
  await connectWs();
  const res = await post("/api/sub", {
    subject,
    queue: opts.queue || "",
    excludeSystem: !!opts.excludeSystem,
  });
  subHandlers.set(res.id, onMessage);
  return res;
}

export async function unsubscribe(id) {
  subHandlers.delete(id);
  return await del(`/api/sub/${id}`);
}

// The connection outlives this page, and so would its subscriptions, which the
// next page makes again. A page kept for the back button is left alone, because
// it can still come back.
window.addEventListener("pagehide", (e) => {
  if (e.persisted) return;
  for (const id of subHandlers.keys()) {
    fetch(`/api/sub/${id}`, { method: "DELETE", keepalive: true }).catch(() => {});
  }
  if (kvWatchId != null) {
    fetch(`/api/kv/watch/${kvWatchId}`, { method: "DELETE", keepalive: true }).catch(() => {});
  }
  if (tail) fetch(`/api/tail/${tail.id}`, { method: "DELETE", keepalive: true }).catch(() => {});
});

/** Publish. A non-empty `reply` sets the message's reply subject. */
export async function publish(subject, payload, headersJson, reply = "") {
  return await post("/api/publish", {
    subject,
    reply,
    data: bytesToB64(encoder.encode(payload)),
    headers: parseHeaders(headersJson),
  });
}

/**
 * Publish, and wait for a stream to confirm it kept the message. Resolves
 * { stream, seq, duplicate }, and throws when nothing confirmed it.
 */
export async function publishStored(subject, payload, headersJson) {
  return await post("/api/publish", {
    subject,
    data: bytesToB64(encoder.encode(payload)),
    headers: parseHeaders(headersJson),
    stored: true,
  });
}

export async function request(subject, payload, headersJson, timeout) {
  const res = await post("/api/request", {
    subject,
    data: bytesToB64(encoder.encode(payload)),
    headers: parseHeaders(headersJson),
    timeoutMs: timeout,
  });
  return toReply(res);
}

/**
 * How long a gather's handler outlives its answer. The answer comes over HTTP
 * and the replies over the push channel, which holds frames for up to 50ms
 * before sending them as a batch, so the last few replies can arrive just
 * after the answer that says the gather is over.
 */
const GATHER_LINGER_MS = 2000;

/**
 * A scatter-gather: every reply that arrives within `timeout`, not just the
 * first. Each one goes to `onReply` as it arrives, over the push channel, and
 * the promise settles only when the timeout is up, with the tally: `count`
 * replies were sent on, and `truncated` more arrived past the backend's cap
 * and were not.
 *
 * The gather ID is made here rather than by the backend because the first
 * reply can arrive before the HTTP answer does. An ID that came back in the
 * answer would be too late to recognise it.
 */
export async function requestAll(subject, payload, headersJson, timeout, onReply) {
  const body = {
    subject,
    data: bytesToB64(encoder.encode(payload)),
    headers: parseHeaders(headersJson),
    timeoutMs: timeout,
    all: true,
    gatherId: crypto.randomUUID(),
  };
  // The socket has to be open before the request goes out, or the backend
  // has nowhere to send the first replies.
  await connectWs();
  gatherHandlers.set(body.gatherId, onReply);
  try {
    const res = await post("/api/request", body);
    return { count: res.count || 0, truncated: res.truncated || 0 };
  } finally {
    setTimeout(() => gatherHandlers.delete(body.gatherId), GATHER_LINGER_MS);
  }
}

function toReply(res) {
  return {
    subject: res.subject,
    data: decodePayload(res.data),
    headers: res.headers || null,
  };
}

/**
 * Parse the headers JSON string the composer produces into a plain object.
 * Values are always arrays so a repeated header survives the round trip.
 */
function parseHeaders(jsonStr) {
  const val = (jsonStr || "").trim();
  if (!val) return null;
  let obj;
  try {
    obj = JSON.parse(val);
  } catch {
    throw new Error("Invalid Headers JSON");
  }
  const out = {};
  for (const k in obj) {
    out[k] = Array.isArray(obj[k]) ? obj[k].map(String) : [String(obj[k])];
  }
  return out;
}

// ============================================================================
// KV STORE
// ============================================================================

/**
 * Encode a KV key for use in a URL path.
 *
 * Keys may legitimately contain "/", and the route uses a trailing wildcard so
 * that structure has to survive; everything else still needs escaping. So the
 * key is split on "/" and each segment encoded separately.
 */
function keyPath(key) {
  return String(key).split("/").map(encodeURIComponent).join("/");
}

/** Every key call names its bucket: other windows share this backend. */
function bucketPath(bucket) {
  return `/api/kv/buckets/${encodeURIComponent(bucket)}`;
}

const objPath = (bucket) => `/api/obj/buckets/${encodeURIComponent(bucket)}`;
// In the query, because a path loses a name's "//" and ".."
const objUrl = (bucket, what, name) => `${objPath(bucket)}/${what}?name=${encodeURIComponent(name)}`;

export const getObjBuckets = () => get("/api/obj/buckets");
export const createObjBucket = (config) => post("/api/obj/buckets", config);
export const updateObjBucket = (config) => put("/api/obj/buckets", config);
export const destroyObjBucket = (bucket) => del(objPath(bucket));
export const getObjBucketConfig = (bucket) => get(`${objPath(bucket)}/config`);
export const getObjects = (bucket) => get(`${objPath(bucket)}/objects`);
export const getObjectInfo = (bucket, name) => get(objUrl(bucket, "object", name));
export const deleteObject = (bucket, name) => del(objUrl(bucket, "object", name));
export const objectDownloadUrl = (bucket, name) => objUrl(bucket, "content", name);

/**
 * The start of an object: { text } or { hex } or { image, bytes }, and whether
 * there is more of it than this.
 */
export async function previewObject(bucket, name) {
  const { data, image, truncated } = await get(objUrl(bucket, "preview", name));
  const bytes = b64ToBytes(data);
  if (image) return { image, bytes, truncated };
  try {
    // "stream" allows for a character that the cut went through
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }), truncated };
  } catch {
    return { hex: bytes.slice(0, 1024), truncated: truncated || bytes.length > 1024 };
  }
}

/**
 * Upload a file. XMLHttpRequest because fetch does not report how much of a
 * body has gone. Aborting `signal` cancels it, and the backend then removes
 * what it had stored.
 */
export function uploadObject(bucket, name, file, { replace = false, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", objUrl(bucket, "object", name) + (replace ? "&replace=1" : ""));
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total);
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* reported by status */ }
      if (xhr.status === 200) resolve(body);
      else reject(new Error(body?.error || `Upload failed (${xhr.status})`));
    };
    // Also what a refusal looks like when it comes before the whole file went
    xhr.onerror = () => reject(new Error("The upload was cut off. The file may be unreadable, or the server refused it."));
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort());
    xhr.send(file);
  });
}

export async function getKvBuckets() {
  return await get("/api/kv/buckets");
}

export async function createKvBucket(config) {
  return await post("/api/kv/buckets", config);
}

export async function updateKvBucket(config) {
  return await call("PUT", "/api/kv/buckets", config);
}

export async function destroyKvBucket(bucket) {
  return await del(bucketPath(bucket));
}

export async function openKvBucket(bucket) {
  await connectWs();
  return await post("/api/kv/open", { bucket });
}

export async function getKvStatus(bucket) {
  return await get(`${bucketPath(bucket)}/status`);
}

/**
 * Watch a bucket.
 *
 * The handler is registered before the backend is told to start, because the
 * watcher replays every existing key the instant it opens - that replay is
 * how the key list gets populated at all, so losing it means an empty list.
 *
 * The handler gets a batch of { bucket, key, operation }. Each names its bucket
 * because the last of a previous bucket's can arrive after a switch.
 */
export async function watchKvBucket(bucket, onChanges) {
  await connectWs();
  kvWatchHandler = onChanges;
  const { id } = await post(`${bucketPath(bucket)}/watch`, {});
  kvWatchId = id;
  return {
    stop() {
      kvWatchHandler = null;
      kvWatchId = null;
      // Best effort: if the backend has already dropped the watcher (bucket
      // closed, connection lost) there is nothing left to stop.
      del(`/api/kv/watch/${id}`).catch(() => {});
    },
  };
}

export async function getKvValue(bucket, key) {
  const res = await get(`${bucketPath(bucket)}/keys/${keyPath(key)}`);
  if (!res) return null;
  return { ...decodeValue(res.value), revision: res.revision };
}

export async function getKvHistory(bucket, key) {
  const hist = await get(`${bucketPath(bucket)}/history/${keyPath(key)}`);
  return (hist || []).map((e) => ({
    revision: e.revision,
    operation: e.operation,
    ...decodeValue(e.value),
    created: e.created,
  }));
}

/**
 * Write a key, conditionally.
 *
 * `value` is text, or something getKvValue or getKvHistory returned, whose
 * bytes are then written exactly as they were.
 *
 * `lastRevision` is the revision the caller last saw: the write only lands if
 * the key is still there, and 0 means "only if the key does not exist". Leave
 * it null to write unconditionally. A refusal throws with `err.body.conflict`
 * set and `err.body.revision` holding where the key is now (0 if gone).
 */
export async function putKvValue(bucket, key, value, lastRevision = null) {
  const body = { value: value.raw ?? bytesToB64(encoder.encode(value)) };
  if (lastRevision != null) body.lastRevision = lastRevision;
  return await call("PUT", `${bucketPath(bucket)}/keys/${keyPath(key)}`, body);
}

export async function deleteKvValue(bucket, key) {
  return await del(`${bucketPath(bucket)}/keys/${keyPath(key)}`);
}

export async function purgeKvValue(bucket, key) {
  return await post(`${bucketPath(bucket)}/purge/${keyPath(key)}`, {});
}

// ============================================================================
// JETSTREAM - STREAMS
// ============================================================================

const streamPath = (name) => `/api/streams/${encodeURIComponent(name)}`;

/** { streams, unavailable: [{ name, reason }] }, the second being those no server answers for. */
export async function getStreams() {
  return await get("/api/streams");
}

export async function getStreamInfo(name) {
  return await get(streamPath(name));
}

/** Messages per subject: { subjects: {name: count}, total, last_seq }. */
export const getStreamSubjects = (name, filter) =>
  get(`${streamPath(name)}/subjects?filter=${encodeURIComponent(filter)}`);

export async function createStream(config) {
  return await post("/api/streams", config);
}

export async function updateStream(config) {
  return await call("PUT", "/api/streams", config);
}

/**
 * Remove messages and return how many went. `select` is the server's own purge
 * request - `filter`, and `seq` or `keep` - and when empty takes them all.
 */
export async function purgeStream(name, select = {}) {
  return (await post(`${streamPath(name)}/purge`, select)).purged;
}

export async function deleteStream(name) {
  return await del(streamPath(name));
}

// ============================================================================
// JETSTREAM - CONSUMERS
// ============================================================================

/** { consumers, unavailable: [{ name, reason }] } */
export async function getConsumers(stream) {
  return await get(`${streamPath(stream)}/consumers`);
}

export async function getConsumerInfo(stream, consumer) {
  return await get(`${streamPath(stream)}/consumers/${encodeURIComponent(consumer)}`);
}

export async function createConsumer(stream, config) {
  return await post(`${streamPath(stream)}/consumers`, config);
}

export async function updateConsumer(stream, consumer, config) {
  return await call("PUT", `${streamPath(stream)}/consumers/${encodeURIComponent(consumer)}`, config);
}

export async function deleteConsumer(stream, consumer) {
  return await del(`${streamPath(stream)}/consumers/${encodeURIComponent(consumer)}`);
}

const consumerAction = (stream, consumer, action, body = {}) =>
  post(`${streamPath(stream)}/consumers/${encodeURIComponent(consumer)}/${action}`, body);

/** Pause delivery for a number of nanoseconds. */
export async function pauseConsumer(stream, consumer, nanos) {
  return await consumerAction(stream, consumer, "pause", { for: nanos });
}

export async function resumeConsumer(stream, consumer) {
  return await consumerAction(stream, consumer, "resume");
}

/** Deliver from seq, or with 0 from just after the last acknowledged. Returns where that was. */
export async function resetConsumer(stream, consumer, seq = 0) {
  return (await consumerAction(stream, consumer, "reset", { seq })).seq;
}

// ============================================================================
// JETSTREAM - MESSAGES
// ============================================================================

/** `since`, an RFC 3339 time, replaces `startSeq` when it is given. */
export async function getStreamMessageRange(name, startSeq, endSeq, since, subjectFilter, max) {
  const q = new URLSearchParams({
    start: String(startSeq),
    end: String(endSeq),
    max: String(max),
  });
  if (since) q.set("since", since);
  if (subjectFilter) q.set("filter", subjectFilter);

  const msgs = await get(`${streamPath(name)}/messages?${q}`);
  return (msgs || []).map(toStreamMsg);
}

/** One stored message. With `binary` set, `data` is only a hex preview. */
function toStreamMsg(m) {
  const { value, binary } = decodeValue(m.data);
  return { seq: m.seq, subject: m.subject, data: value, binary, time: m.time, headers: m.headers || null };
}

/** One message by sequence, or null when the stream no longer has it. */
export async function getStreamMessage(name, seq) {
  const m = await get(`${streamPath(name)}/messages/${seq}`);
  return m && toStreamMsg(m);
}

/** Publish a stored message again. Returns { stream, seq, dropped }, dropped being the headers left out. */
export async function resendStreamMessage(name, seq) {
  return await post(`${streamPath(name)}/messages/${seq}/resend`, {});
}

/** Who a message on this subject would reach now. Sends nothing. */
export async function getReceivers(subject) {
  return await get(`/api/receivers?subject=${encodeURIComponent(subject)}`);
}

/** Consumers with no delivery limit: [{ stream, consumer, retrying }]. */
export async function getEndlessConsumers() {
  return await get("/api/problems/endless");
}

/** Messages consumers gave up on. `liveOnly` leaves out those that streams captured. */
export async function getProblems(liveOnly = false) {
  return await get(`/api/problems${liveOnly ? "?live=1" : ""}`);
}

export async function deleteStreamMessage(name, seq) {
  return await del(`${streamPath(name)}/messages/${seq}`);
}

/**
 * Follow a stream. Resolves false when the tail was stopped, or replaced by
 * another, before it had started.
 *
 * The ID is made here rather than handed back, because the first message can
 * arrive before the call that starts the tail returns.
 */
export async function startStreamTail(name, subjectFilter, onMsg) {
  stopStreamTail();
  const mine = { id: crypto.randomUUID(), onMsg };
  tail = mine;
  try {
    await connectWs();
    await post(`${streamPath(name)}/tail`, { id: mine.id, filter: subjectFilter || "" });
  } catch (e) {
    if (tail !== mine) return false;
    tail = null;
    throw e;
  }
  if (tail === mine) return true;
  // The stop went out before there was anything to stop
  del(`/api/tail/${mine.id}`).catch(() => {});
  return false;
}

export function stopStreamTail() {
  if (!tail) return;
  del(`/api/tail/${tail.id}`).catch(() => {});
  tail = null;
}

// ============================================================================
// NATS CLI CONTEXTS
// ============================================================================
// The same files `nats context` reads and writes, on this machine. Names go
// through encodeURIComponent because a context name is only barred from
// containing "/", "\\" and ".." - spaces and wildcards are legal and in the
// wild.

export async function getContexts() {
  return get("/api/contexts");
}

/** The context file's own JSON, verbatim, plus where it lives on disk. */
export async function getContext(name) {
  return get(`/api/contexts/${encodeURIComponent(name)}`);
}

export async function saveContext(name, config) {
  return put(`/api/contexts/${encodeURIComponent(name)}`, config);
}

/**
 * Create a context and refuse a name already taken. `credsText` is a .creds
 * file's contents, which the backend writes next to the contexts and points
 * the context at; the answer says where, as `credsPath`.
 */
export async function createContext(name, config, credsText = null) {
  return post(`/api/contexts/${encodeURIComponent(name)}`, { config, credsText: credsText || "" });
}

export async function deleteContext(name) {
  return del(`/api/contexts/${encodeURIComponent(name)}`);
}

/** Make this the context every other NATS tool on the machine defaults to. */
export async function selectContext(name) {
  return post(`/api/contexts/${encodeURIComponent(name)}/select`);
}

// ============================================================================
// MONITORING
// ============================================================================
// Three sources, each configured on its own. See internal/monitor for why they
// are not interchangeable.

export async function getMonitorStatus() {
  return get("/api/monitor/status");
}

export async function getMonitorServers() {
  return get("/api/monitor/servers");
}

/** Ask every server now instead of waiting for its next heartbeat. */
export async function refreshMonitorServers() {
  return post("/api/monitor/refresh");
}

export async function getMonitorAccount() {
  return get("/api/monitor/account");
}

/** Opens the second, system-account connection. Pass { context } or { url, user, pass }. */
export async function connectMonitorSys(opts) {
  await connectWs();
  return post("/api/monitor/sys", opts);
}

export async function disconnectMonitorSys() {
  return del("/api/monitor/sys");
}

export async function setMonitorHttp({ bases, ca = "", insecure = false }) {
  return post("/api/monitor/http", { bases, ca, insecure });
}

export async function clearMonitorHttp() {
  return del("/api/monitor/http");
}

/** One endpoint, fanned out over $SYS to every server in the cluster. */
export async function getMonitorEndpoint(name) {
  return get(`/api/monitor/endpoint/${encodeURIComponent(name)}`);
}

/** The same endpoint asked of each configured :8222 URL directly. */
export async function getMonitorHttpEndpoint(name) {
  return get(`/api/monitor/http/${encodeURIComponent(name)}`);
}

// ============================================================================
// SERVICES
// ============================================================================
// NATS micro services, discovered over $SRV on the app's own connection. A
// request to an endpoint is not here: it is an ordinary request to the
// endpoint's subject, so it goes through request() above.

/** A census: INFO and STATS to every service at once. Nothing is kept server-side. */
export async function discoverServices() {
  return get("/api/services");
}

/** One instance's STATS reply, asked for now. */
export async function getServiceStats(name, id) {
  return get(`/api/services/${encodeURIComponent(name)}/${encodeURIComponent(id)}/stats`);
}

// ============================================================================
// DESKTOP
// ============================================================================
// The local process itself: what version it is, where it lives, whether it
// starts at sign-in, and whether it stops once its last window is closed. The only endpoints here that have nothing to do with
// NATS, and the only ones that still answer usefully with no server anywhere.

export async function getDesktop() {
  return get("/api/desktop");
}

export async function setAutostart(enabled) {
  return put("/api/desktop/autostart", { enabled });
}

export async function setQuitOnClose(enabled) {
  return put("/api/desktop/quit-on-close", { enabled });
}

/** The context a window connects to when it opens; "" for none. */
export async function setAutoConnect(context) {
  return put("/api/desktop/auto-connect", { context });
}

export async function quitBackend() {
  return post("/api/desktop/quit");
}
