// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================
// Pure helper functions with no side effects
// No DOM manipulation, no localStorage, no globals

// ============================================================================
// JSON UTILITIES
// ============================================================================

/**
 * Pretty-print JSON text without changing what it says. Throws if it is not
 * JSON.
 *
 * Not JSON.stringify(JSON.parse(text)): that puts every number through a
 * double, so 1234567890123456789 comes back as 1234567890123456800. Here the
 * numbers are copied as they were written. Strings are still decoded, so that
 * "\u00e9" shows as é.
 */
export function prettyJson(text) {
  JSON.parse(text); // only to check it

  const tokens = text.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g);
  const out = [];
  let depth = 0;
  const newline = () => out.push("\n", "  ".repeat(depth));

  tokens.forEach((t, i) => {
    if (t === "{" || t === "[") {
      out.push(t);
      depth++;
      if (tokens[i + 1] !== "}" && tokens[i + 1] !== "]") newline();
    } else if (t === "}" || t === "]") {
      depth--;
      if (tokens[i - 1] !== "{" && tokens[i - 1] !== "[") newline();
      out.push(t);
    } else if (t === ",") {
      out.push(t);
      newline();
    } else if (t === ":") {
      out.push(": ");
    } else {
      out.push(t.includes("\\") ? JSON.stringify(JSON.parse(t)) : t);
    }
  });
  return out.join("");
}

/**
 * Pretty-print a textarea's contents as JSON, in place.
 *
 * Returns null on success, or the parse error to report. NATS payloads and KV
 * values are arbitrary bytes - a bare string or number is a perfectly good
 * message - so "not JSON" is something to answer when asked, never an error
 * state to flag while someone is typing.
 *
 * @param {HTMLTextAreaElement|HTMLInputElement} el
 * @returns {string|null} - Error message, or null if it formatted
 */
export function formatJson(el) {
  const val = el.value.trim();
  if (!val) return "Nothing to format";
  try {
    el.value = prettyJson(val);
    return null;
  } catch (e) {
    return e.message;
  }
}

/**
 * Flag a field red when it is not JSON. Only for inputs where JSON is the
 * required format - stream/consumer/bucket configs - never for free-form
 * message payloads. See formatJson above.
 */
export function validateJsonInput(el) {
  const val = el.value.trim();
  if (!val) {
    el.classList.remove("input-error");
    return true;
  }
  try {
    JSON.parse(val);
    el.classList.remove("input-error");
    return true;
  } catch (e) {
    el.classList.add("input-error");
    return false;
  }
}

// ============================================================================
// FORMATTING UTILITIES
// ============================================================================

export function formatBytes(bytes, decimals = 2) {
    if (!+bytes) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

export function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#039;');
}

/**
 * Syntax highlight JSON for display
 * Returns HTML string with color-coded spans
 */
export function syntaxHighlight(json) {
    if (typeof json !== 'string') {
      json = JSON.stringify(json, null, 2);
    }
    json = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    
    return json.replace(/("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g, function (match) {
      let cls = 'number';
      if (/^"/.test(match)) {
        if (/:$/.test(match)) {
          cls = 'key';
        } else {
          cls = 'string';
        }
      } else if (/true|false/.test(match)) {
        cls = 'boolean';
      } else if (/null/.test(match)) {
        cls = 'null';
      }
      return '<span class="' + cls + '">' + match + '</span>';
    });
}

/**
 * A Go time.Duration, which is how micro reports processing times: an integer
 * count of nanoseconds.
 */
export function formatDuration(ns) {
  if (ns == null) return "-";
  if (ns < 1e3) return `${ns}ns`;
  if (ns < 1e6) return `${(ns / 1e3).toFixed(ns < 1e4 ? 1 : 0)}µs`;
  if (ns < 1e9) return `${(ns / 1e6).toFixed(ns < 1e7 ? 1 : 0)}ms`;
  return `${(ns / 1e9).toFixed(1)}s`;
}

/** A per-second rate, to a precision that suits its size. "-" when unmeasured. */
export function formatRate(v) {
  if (v == null) return "-";
  if (v >= 1000) return Math.round(v).toLocaleString();
  if (v >= 10) return v.toFixed(0);
  return v.toFixed(1);
}

// ============================================================================
// MONITORING
// ============================================================================

/**
 * A server we have stopped hearing from.
 *
 * STATSZ arrives every ten seconds by default, so a row that has said nothing
 * for three intervals has stopped reporting - a hard-killed server never sends
 * SHUTDOWN, so this is the only signal there is. The row is dimmed rather than
 * dropped: a grid that quietly loses a line does not tell you anything went
 * away.
 */
export const STALE_AFTER_MS = 30000;

/**
 * A grid row's state, as a class for its dot and words for its tooltip and a
 * screen reader. The grid, the server card and the topology map all use it,
 * so a server is never "stale" in one and fine in another.
 */
export function serverState(r, now) {
  if (r.state === "shutdown") return { cls: "shutdown", text: "Shut down" };
  if (r.state === "lameduck") return { cls: "lameduck", text: "Entering lame duck mode" };
  const quiet = now - new Date(r.seen).getTime();
  if (quiet > STALE_AFTER_MS) {
    return { cls: "stale", text: `No report for ${Math.round(quiet / 1000)}s` };
  }
  return { cls: "ok", text: "Reporting" };
}

/** How long ago something started, coarsely: "45s", "12m", "3h 4m", "2d 3h". */
export function formatAge(ms) {
  if (ms == null || ms < 0) return "-";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// ============================================================================
// CONSUMERS
// ============================================================================

/**
 * Where a consumer has got to in its stream, as stream sequences: it has
 * acknowledged everything up to `acked`, been given everything up to
 * `position`, and the stream holds `first` to `last`. Null when the stream is
 * empty.
 *
 * The counts decide, not the sequences. A consumer that filters by subject
 * stays at the last message it matched, so with 100 others after it, its
 * sequence says it is behind when its pending count, rightly, says it is not.
 */
export function consumerProgress(c, state) {
  if (!state || !state.messages) return null;
  const first = state.first_seq;
  // The two answers are not from the same instant, so it can be ahead
  const last = Math.max(state.last_seq, c.delivered?.stream_seq || 0);
  const within = (seq) => Math.min(last, Math.max(first - 1, seq || 0));

  const position = c.num_pending ? within(c.delivered?.stream_seq) : last;
  const acked = c.num_ack_pending ? Math.min(position, within(c.ack_floor?.stream_seq)) : position;
  return { first, last, acked, position };
}

/**
 * Whether a consumer has messages to deliver and may not, because it has
 * reached its limit of unacknowledged ones. It looks idle and is stuck.
 */
export function consumerStalled(c) {
  const max = c.config.max_ack_pending || 0;
  return max > 0 && c.num_pending > 0 && c.num_ack_pending >= max;
}

// ============================================================================
// MICRO SERVICES
// ============================================================================
// The census passes each instance's INFO and STATS replies through as the
// service sent them; these read the few fields the UI needs out of them.

/** Endpoints as INFO describes them: name, subject, queue_group, metadata. */
export function serviceEndpoints(inst) {
  return (inst && inst.info && inst.info.endpoints) || [];
}

/**
 * The STATS entry for one endpoint, or null when this instance's stats are
 * unknown. Matched on name and subject together, because a service may
 * register the same name in two groups.
 */
export function endpointStats(inst, ep) {
  const list = inst && inst.stats && inst.stats.endpoints;
  if (!list) return null;
  return list.find((s) => s.name === ep.name && s.subject === ep.subject) || null;
}

/**
 * Requests and errors summed over an instance's endpoints, or null when its
 * stats are unknown. Null, not zeros: an instance that did not answer STATS
 * has not been shown to have handled nothing.
 */
export function serviceTotals(inst) {
  const list = inst && inst.stats && inst.stats.endpoints;
  if (!list) return null;
  return list.reduce(
    (t, s) => ({ requests: t.requests + (s.num_requests || 0), errors: t.errors + (s.num_errors || 0) }),
    { requests: 0, errors: 0 },
  );
}

/**
 * One entry per service name, in census order. errors stays null when no
 * instance answered STATS, for the same reason serviceTotals returns null.
 */
export function groupServices(instances) {
  const groups = new Map();
  for (const inst of instances) {
    let g = groups.get(inst.name);
    if (!g) {
      g = { name: inst.name, instances: [], versions: new Set(), errors: null };
      groups.set(inst.name, g);
    }
    g.instances.push(inst);
    g.versions.add(inst.version);
    const t = serviceTotals(inst);
    if (t) g.errors = (g.errors || 0) + t.errors;
  }
  return [...groups.values()];
}

/** "k=v k=v", keys sorted - the same order the backend sorts instances in. */
export function metadataText(meta) {
  return Object.keys(meta || {})
    .sort()
    .map((k) => `${k}=${meta[k]}`)
    .join(" ");
}

/** Does this subject still contain a wildcard token? Such a subject cannot be published to. */
export function hasWildcardToken(subject) {
  return subject.split(".").some((t) => t === "*" || t === ">");
}

/** A header's first value, looked up case-insensitively. */
export function headerValue(headers, name) {
  if (!headers) return null;
  const want = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === want);
  if (key === undefined) return null;
  const v = headers[key];
  return Array.isArray(v) ? v[0] : v;
}

// ============================================================================
// CLIPBOARD UTILITIES
// ============================================================================

/**
 * Copy text content to clipboard
 * Returns promise that resolves on success
 */
export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    console.error("Failed to copy to clipboard:", e);
    return false;
  }
}
