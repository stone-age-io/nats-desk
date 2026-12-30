// ============================================================================
// CONFIG FORMS
// ============================================================================
// The form half of the stream and KV bucket dialogs; dialogs.js has the shell
// and the JSON half.
//
// The form does not own the config. It is a view of one object, and a field
// writes its own key when it is edited and touches nothing else. So whatever
// the form has no field for survives, and `otherSettings` names it on screen.

// ----------------------------------------------------------------------------
// VALUES WITH UNITS
// ----------------------------------------------------------------------------

const DURATION_UNITS = [
  ["w", 604800e9], ["d", 86400e9], ["h", 3600e9], ["m", 60e9], ["s", 1e9],
  ["ms", 1e6], ["us", 1e3], ["ns", 1],
];
// 1024, as the nats CLI and formatBytes both count.
const SIZE_UNITS = [["TB", 2 ** 40], ["GB", 2 ** 30], ["MB", 2 ** 20], ["KB", 2 ** 10], ["B", 1]];

/** The largest unit that divides n exactly, so nothing is rounded on screen. */
function formatUnits(n, units) {
  const [unit, size] = units.find(([, size]) => n % size === 0) || ["", 1];
  return `${n / size}${unit}`;
}

// Weeks can be typed but are not shown: 30 days reads better than "4w2d".
export const formatNanos = (n) => formatUnits(n, DURATION_UNITS.slice(1));
export const formatSize = (n) => formatUnits(n, SIZE_UNITS);

/** "7d" or "1h30m" to nanoseconds. Units are case-sensitive: M is not m. */
export function parseNanos(text) {
  const s = text.replace(/\s+/g, "");
  if (!/^(\d+(\.\d+)?(ms|us|ns|w|d|h|m|s))+$/.test(s)) {
    throw new Error("Use a number with a unit: 30s, 15m, 12h, 7d");
  }
  let total = 0;
  for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d+)?)(ms|us|ns|w|d|h|m|s)/g)) {
    total += Number(n) * DURATION_UNITS.find(([u]) => u === unit)[1];
  }
  total = Math.round(total);
  if (total >= 2 ** 63) throw new Error("Too long: the limit is about 292 years");
  return total;
}

/** "10GB" to bytes. K, KB and KiB are the same thing; no unit is bytes. */
export function parseSize(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(?:([KMGT])(?:i?B)?|B)?$/i.exec(text.trim());
  if (!m) throw new Error("Use a number with a unit: 512KB, 100MB, 10GB");
  const unit = m[2] ? `${m[2].toUpperCase()}B` : "B";
  const n = Math.round(Number(m[1]) * SIZE_UNITS.find(([u]) => u === unit)[1]);
  if (!Number.isSafeInteger(n)) throw new Error("Too large");
  return n;
}

function parseCount(text) {
  const n = Number(text.trim());
  if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(n)) throw new Error("Use a whole number");
  return n;
}

// ----------------------------------------------------------------------------
// FIELDS
// ----------------------------------------------------------------------------
// `empty` is what a blank box means. Without one, blank removes the key and the
// server applies its own default. For the unit kinds a value of zero or below
// is "no limit" and shows as blank.

const KINDS = {
  text: { parse: (s) => s, format: String },
  list: { parse: (s) => s.split(/[\s,]+/).filter(Boolean), format: (v) => v.join("\n"), type: Array.isArray },
  count: { parse: parseCount, format: String, limit: true },
  size: { parse: parseSize, format: formatSize, limit: true },
  duration: { parse: parseNanos, format: formatNanos, limit: true },
};

const STORAGE = { key: "storage", label: "Storage", fixed: true, options: [["file", "File"], ["memory", "Memory"]] };
const REPLICAS = { key: "num_replicas", label: "Replicas", options: [[1, "1"], [3, "3"], [5, "5"]] };
const DESCRIPTION = { key: "description", label: "Description", kind: "text", wide: true };

/** `fixed` fields cannot be changed once the stream or bucket exists. */
export const STREAM_FIELDS = [
  { key: "name", label: "Name", kind: "text", fixed: true, required: true, wide: true, placeholder: "ORDERS" },
  { key: "subjects", label: "Subjects, one per line", kind: "list", wide: true, placeholder: "orders.>" },
  STORAGE,
  REPLICAS,
  { key: "retention", label: "Retention", wide: true, options: [
    ["limits", "Limits - keep until a limit is reached"],
    ["interest", "Interest - keep until every consumer has acknowledged"],
    ["workqueue", "Work queue - delete once acknowledged"],
  ] },
  { key: "max_age", label: "Max age", kind: "duration", empty: 0, placeholder: "unlimited, or 7d" },
  { key: "max_bytes", label: "Max size", kind: "size", empty: -1, placeholder: "unlimited, or 10GB" },
  { key: "max_msgs", label: "Max messages", kind: "count", empty: -1, placeholder: "unlimited", more: true },
  { key: "max_msgs_per_subject", label: "Max messages per subject", kind: "count", empty: -1, placeholder: "unlimited", more: true },
  { key: "max_msg_size", label: "Max message size", kind: "size", empty: -1, placeholder: "unlimited, or 1MB", more: true },
  { key: "duplicate_window", label: "Duplicate window", kind: "duration", placeholder: "server default (2m)", more: true },
  { key: "discard", label: "When full", more: true, options: [["old", "Discard oldest"], ["new", "Refuse new messages"]] },
  { key: "compression", label: "Compression", more: true, options: [["none", "None"], ["s2", "S2"]] },
  { ...DESCRIPTION, more: true },
];

export const KV_FIELDS = [
  { key: "bucket", label: "Name", kind: "text", fixed: true, required: true, wide: true, placeholder: "settings" },
  { key: "history", label: "Revisions kept per key", kind: "count", placeholder: "1 (64 at most)" },
  { key: "ttl", label: "Keys expire after", kind: "duration", empty: 0, placeholder: "never, or 24h" },
  STORAGE,
  REPLICAS,
  { key: "max_bytes", label: "Max bucket size", kind: "size", empty: -1, placeholder: "unlimited, or 1GB", more: true },
  { key: "max_value_size", label: "Max value size", kind: "size", empty: -1, placeholder: "unlimited, or 1MB", more: true },
  { key: "compression", label: "Compression", more: true, options: [[false, "None"], [true, "S2"]] },
  { ...DESCRIPTION, more: true },
];

/** Whether a value says anything beyond the default. */
function isSet(key, v) {
  if (v === null || v === undefined || v === false || v === "" || v === 0 || v === -1) return false;
  if (typeof v !== "object") return true;
  // The server stamps its own version into every stream's metadata.
  const keys = Object.keys(v).filter((k) => !(key === "metadata" && k.startsWith("_nats.")));
  return keys.length > 0;
}

/** Settings in the config that the form has no field for. */
export function otherSettings(config, fields) {
  return Object.keys(config).filter((k) => !fields.some((f) => f.key === k) && isSet(k, config[k]));
}

// ----------------------------------------------------------------------------
// FORM
// ----------------------------------------------------------------------------

/**
 * @param {Array} fields
 * @param {boolean} editing - the thing exists, so `fixed` fields are locked
 * @returns {{el, load, check}} `load(config)` shows a config and edits it in
 *   place from then on; `check()` returns whether every field can be used, and
 *   moves to the first that cannot. `check(false)` allows unfilled ones.
 */
export function buildConfigForm(fields, editing) {
  const el = document.createElement("div");
  const main = document.createElement("div");
  main.className = "config-grid";
  const more = document.createElement("details");
  more.className = "config-more";
  const summary = document.createElement("summary");
  summary.textContent = "More settings";
  const moreGrid = document.createElement("div");
  moreGrid.className = "config-grid";
  more.append(summary, moreGrid);
  const others = document.createElement("div");
  others.className = "dialog-hint config-others";
  el.append(main, more, others);

  let config = {};
  const controls = fields.map((f) => {
    const c = f.options ? selectControl(f) : textControl(f);
    c.input.id = `dlg-cfg-${f.key}`;
    c.input.disabled = editing && !!f.fixed;

    const cell = document.createElement("div");
    if (f.wide) cell.className = "wide";
    const label = document.createElement("label");
    label.htmlFor = c.input.id;
    label.textContent = f.label;
    const err = document.createElement("div");
    err.className = "config-error";
    err.id = `${c.input.id}-error`;
    err.hidden = true;
    c.input.setAttribute("aria-describedby", err.id);
    cell.append(label, c.input, err);
    (f.more ? moreGrid : main).append(cell);

    c.setError = (msg) => {
      c.error = msg;
      err.textContent = msg;
      err.hidden = !msg;
      c.input.classList.toggle("input-error", !!msg);
    };
    c.write = () => {
      try {
        const v = c.read();
        if (v === undefined) delete config[f.key];
        else config[f.key] = v;
        c.setError("");
      } catch (e) {
        c.setError(e.message);
      }
    };
    // Complaining about "7" on the way to "7d" is noise, so a new error waits
    // for the field to be left. One already showing clears as soon as it can.
    c.input.addEventListener("input", () => {
      const had = c.error;
      c.write();
      if (c.error && !had) {
        const msg = c.error;
        c.setError("");
        c.error = msg;
      }
    });
    c.input.addEventListener("change", c.write);
    return c;
  });

  function load(next) {
    config = next;
    for (const [i, c] of controls.entries()) {
      c.setError("");
      // A value of the wrong type came from hand-edited JSON. Read it as if
      // it had been typed here: "7d" becomes nanoseconds, nonsense an error.
      if (!c.show(config[fields[i].key])) c.write();
    }
    const rest = otherSettings(config, fields);
    others.textContent = rest.length ? `Also set, and kept - edit in JSON: ${rest.join(", ")}` : "";
    others.hidden = !rest.length;
  }

  function check(complete = true) {
    for (const [i, c] of controls.entries()) {
      if (c.input.disabled) continue;
      if (c.error) c.setError(c.error);
      else if (complete && fields[i].required && !config[fields[i].key]) c.setError("Required");
      if (c.error) {
        if (fields[i].more) more.open = true;
        c.input.focus();
        return false;
      }
    }
    return true;
  }

  return { el, load, check };
}

/** `show` puts a value on screen and returns false if it was the wrong type. */
function textControl(f) {
  const kind = KINDS[f.kind];
  const input = document.createElement(f.kind === "list" ? "textarea" : "input");
  if (f.kind === "list") input.rows = 2;
  else input.type = "text";
  input.placeholder = f.placeholder || "";
  input.autocomplete = "off";
  input.spellcheck = false;

  const rightType = kind.type || ((v) => typeof v === (kind.limit ? "number" : "string"));
  return {
    input,
    error: "",
    show(v) {
      if (v === undefined || v === null || (kind.limit && typeof v === "number" && v <= 0)) {
        input.value = "";
        return true;
      }
      const ok = rightType(v);
      input.value = ok ? kind.format(v) : typeof v === "object" ? JSON.stringify(v) : String(v);
      return ok;
    },
    read() {
      const text = input.value.trim();
      return text === "" ? f.empty : kind.parse(text);
    },
  };
}

function selectControl(f) {
  const input = document.createElement("select");
  let values = [];
  return {
    input,
    error: "",
    show(v) {
      // A value the list does not have (two replicas, say) gets its own entry,
      // or the form would show a setting the config does not have.
      const options = [...f.options];
      if (v !== undefined && v !== null && !options.some(([o]) => o === v)) {
        options.push([v, typeof v === "object" ? JSON.stringify(v) : String(v)]);
      }
      values = options.map(([o]) => o);
      input.replaceChildren(...options.map(([, label], i) => new Option(label, i)));
      input.value = String(Math.max(0, values.indexOf(v)));
      return true;
    },
    read: () => values[Number(input.value)],
  };
}
