// ============================================================================
// UI RENDERING
// ============================================================================
// All DOM painting lives here. No NATS logic.
//
// Layout contract: every pane owns exactly one scroll region (.list-scroll).
// Rendering helpers write into those regions and nothing else, so no renderer
// needs to know about the surrounding grid.

import { els } from "./dom.js";
import * as utils from "./utils.js";
import { streamHealth } from "./streamhealth.js";

// ============================================================================
// CONFIGURATION CONSTANTS
// ============================================================================

// Maximum characters to syntax highlight before truncation
// Above this size, browser slows down significantly during JSON.parse + highlighting
const MAX_PRETTY_SIZE = 20000;

// Maximum log entries to keep in memory for export
const MAX_LOG_HISTORY = 1000;

// Maximum messages to display in DOM at once
const MAX_VISIBLE_MESSAGES = 200;

// Cap on rendered tail entries so a busy stream doesn't grow the DOM forever
const MAX_TAIL_MESSAGES = 200;

// How long toast notifications stay visible (ms)
const TOAST_DURATION_MS = 3500;

// ============================================================================
// SMALL DOM HELPERS
// ============================================================================

/** Replace a container's contents with a centred empty/error message. */
export function setEmpty(container, message, isError = false) {
  container.replaceChildren();
  // A <ul> may only contain <li>, so match the tag to the container
  const el = document.createElement(container.tagName === "UL" ? "li" : "div");
  el.className = "empty" + (isError ? " is-error" : "");
  el.textContent = message;
  container.append(el);
}

/** Drop an empty-state placeholder before inserting real content. */
function clearEmpty(container) {
  container.querySelector(":scope > .empty")?.remove();
}

/** Mark one row in a container active, clearing the rest. */
function activateRow(container, rowEl) {
  container.querySelectorAll(".list-row.active").forEach((e) => e.classList.remove("active"));
  if (rowEl) rowEl.classList.add("active");
}

/** Build a clickable list row shared by buckets / keys / streams. */
function listRow(text, onClick) {
  const div = document.createElement("div");
  div.className = "list-row";
  div.textContent = text;
  div.title = text;
  div.addEventListener("click", () => onClick(text, div));
  return div;
}

// ============================================================================
// MODULE INITIALIZATION
// ============================================================================

/**
 * Delegate copy-button clicks for both message containers.
 * Call once on app initialization.
 */
export function initializeEventDelegation() {
  const onCopyClick = async (e) => {
    const btn = e.target.closest(".copy-btn");
    if (!btn) return;
    const el = document.getElementById(btn.dataset.msgId);
    if (!el) return;
    if (await utils.copyToClipboard(el.innerText)) {
      const original = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => (btn.textContent = original), 1000);
    }
  };

  els.messages.addEventListener("click", onCopyClick);
  els.streamMsgContainer.addEventListener("click", onCopyClick);
  els.probMessage.addEventListener("click", onCopyClick);
  els.svcReply.addEventListener("click", onCopyClick);
}

// ============================================================================
// TOASTS
// ============================================================================

export function showToast(msg, type = "info") {
  const div = document.createElement("div");
  div.className = `toast ${type}`;
  div.textContent = msg;
  els.toastContainer.append(div);

  setTimeout(() => {
    div.classList.add("hiding");
    div.addEventListener("animationend", () => div.remove());
  }, TOAST_DURATION_MS);
}

// ============================================================================
// DROPDOWNS
// ============================================================================

export function renderHistoryDatalist(elementId, items) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.replaceChildren();
  items.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s;
    el.append(opt);
  });
}

/**
 * Re-render a select from a list of named items, preserving the
 * placeholder option and reselecting the previous value when possible.
 *
 * An item may carry a `label` to show instead of its name; the value stays
 * the name either way, so callers keep matching on that.
 */
export function renderNamedOptions(selectEl, items, placeholder) {
  const prev = selectEl.value;
  selectEl.replaceChildren();

  const ph = document.createElement("option");
  ph.value = "";
  ph.textContent = placeholder;
  selectEl.append(ph);

  items.forEach((item) => {
    const opt = document.createElement("option");
    opt.value = item.name;
    opt.textContent = item.label || item.name;
    selectEl.append(opt);
  });

  if (items.some((i) => i.name === prev)) selectEl.value = prev;
}

// ============================================================================
// SUBSCRIPTIONS
// ============================================================================

export function addSubscription(id, subject, excludeSystem = false, queue = "") {
  clearEmpty(els.subList);

  const li = document.createElement("li");
  li.id = `sub-li-${id}`;

  const span = document.createElement("span");
  span.title = "Click to copy into the Publish subject";
  span.textContent = subject;
  // The badges below live inside this span, so the click handler reads the
  // subject from here rather than from the rendered text
  span.dataset.subject = subject;

  // A queue member sees only its share of the traffic, which looks exactly
  // like lost messages unless the row says so
  if (queue) {
    const tag = document.createElement("em");
    tag.className = "sub-tag sub-tag-queue";
    tag.title = `Queue group "${queue}": each message goes to one member of the group, so this window sees only its share`;
    tag.textContent = `queue ${queue}`;
    span.append(" ", tag);
  }

  // The subject alone no longer says what the subscription delivers, so a
  // filtered one is labelled - otherwise missing $JS traffic looks like a bug
  if (excludeSystem) {
    const tag = document.createElement("em");
    tag.className = "sub-tag";
    tag.title = "System subjects ($JS, $SYS, $KV, _INBOX...) are hidden";
    tag.textContent = "no sys";
    span.append(" ", tag);
  }

  const btn = document.createElement("button");
  btn.className = "danger";
  btn.title = `Unsubscribe from ${subject}`;
  btn.textContent = "✕";
  btn.dataset.subId = id;

  li.append(span, btn);
  els.subList.prepend(li);
}

export function removeSubscription(id) {
  document.getElementById(`sub-li-${id}`)?.remove();
  if (!els.subList.querySelector("li:not(.empty)")) {
    setEmpty(els.subList, "No subscriptions yet");
  }
}

export function updateSubCount(count) {
  els.subCount.textContent = `(${count})`;
}

export function clearSubscriptions() {
  setEmpty(els.subList, "No subscriptions yet");
  updateSubCount(0);
}

// ============================================================================
// PUBLISH HEADERS EDITOR
// ============================================================================
// Key/value rows rather than raw JSON: easier to read, and far easier to edit
// on a phone. Serialization keeps the same JSON string shape that
// nats-client.parseHeaders and saved templates already expect.

function headerRow(key = "", value = "") {
  const row = document.createElement("div");
  row.className = "header-row";

  const k = document.createElement("input");
  k.type = "text";
  k.className = "header-key";
  k.placeholder = "Header";
  k.value = key;
  k.autocomplete = "off";
  k.spellcheck = false;

  const v = document.createElement("input");
  v.type = "text";
  v.className = "header-value";
  v.placeholder = "Value";
  v.value = value;
  v.autocomplete = "off";
  v.spellcheck = false;

  const del = document.createElement("button");
  del.type = "button";
  del.className = "sm-btn danger header-remove";
  del.title = "Remove header";
  del.textContent = "✕";

  row.append(k, v, del);
  return row;
}

export function addHeaderRow(key = "", value = "") {
  const row = headerRow(key, value);
  els.headerRows.append(row);
  updateHeaderCount();
  return row;
}

/** Replace all rows from a plain object. Always leaves one blank row to type in. */
export function renderHeaderRows(obj) {
  els.headerRows.replaceChildren();
  const entries = Object.entries(obj || {}).flatMap(([k, v]) => [v].flat().map((one) => [k, String(one)]));
  entries.forEach(([k, v]) => els.headerRows.append(headerRow(k, v)));
  if (entries.length === 0) els.headerRows.append(headerRow());
  updateHeaderCount();
}

/** Collect the filled rows into a plain object. */
export function readHeaders() {
  const out = {};
  els.headerRows.querySelectorAll(".header-row").forEach((row) => {
    const k = row.querySelector(".header-key").value.trim();
    const v = row.querySelector(".header-value").value;
    if (!k) return;
    // Two rows with one name are one header with two values
    out[k] = Object.hasOwn(out, k) ? [out[k], v].flat() : v;
  });
  return out;
}

/** JSON string for nats-client, or "" when no headers are set. */
export function readHeadersJson() {
  const obj = readHeaders();
  return Object.keys(obj).length ? JSON.stringify(obj) : "";
}

export function updateHeaderCount() {
  const n = Object.values(readHeaders()).flat().length;
  els.headerCount.textContent = n;
  els.headerCount.hidden = n === 0;
}

// ============================================================================
// KV STORE
// ============================================================================

export function renderKvBuckets(buckets, onSelect) {
  els.kvBucketList.replaceChildren();
  if (buckets.length === 0) {
    setEmpty(els.kvBucketList, "No buckets");
    return;
  }
  [...buckets].sort().forEach((b) => els.kvBucketList.append(listRow(b, onSelect)));
}

export function highlightBucket(bucket) {
  const rows = [...els.kvBucketList.querySelectorAll(".list-row")];
  activateRow(els.kvBucketList, rows.find((r) => r.textContent === bucket));
}

/**
 * Add rows for new keys, in name order, and return them. The caller keeps the
 * rows and checks for duplicates: looking either up in the DOM for each key of
 * a big bucket scans the whole list every time.
 *
 * The list is always sorted, so sorting the new keys and walking it once puts
 * a whole batch in place. Plain string order, not localeCompare, which ignores
 * punctuation and would mix the branches of a dotted name together.
 */
export function addKvKeys(keys, onSelect) {
  if (keys.length === 0) return [];
  // First key replaces the empty-state placeholder, which is only ever there
  // alone, so there is no need to search for it
  const first = els.kvKeyList.firstElementChild;
  if (first?.classList.contains("empty")) first.remove();

  const term = els.kvFilter.value.toLowerCase();
  let next = els.kvKeyList.firstElementChild;
  return keys.sort().map((key) => {
    const row = listRow(key, onSelect);
    row.dataset.key = key;
    row.hidden = !matchesFilter(row, term);
    while (next && next.dataset.key < key) next = next.nextElementSibling;
    els.kvKeyList.insertBefore(row, next);
    return row;
  });
}

/** How many keys there are, and how many of them the filter leaves showing. */
export function updateKvCount(total) {
  const shown = els.kvFilter.value
    ? els.kvKeyList.querySelectorAll(".list-row:not([hidden])").length
    : total;
  els.kvKeyCount.hidden = total === 0;
  els.kvKeyCount.textContent = els.kvFilter.value
    ? `${shown.toLocaleString()} of ${total.toLocaleString()} keys`
    : `${total.toLocaleString()} key${total === 1 ? "" : "s"}`;
  els.kvKeyList.classList.toggle("no-matches", total > 0 && shown === 0);
}

export function removeKvKey(row) {
  row?.remove();
  if (!els.kvKeyList.querySelector(".list-row")) {
    setEmpty(els.kvKeyList, "No keys in this bucket");
  }
}

export function highlightKvKey(key) {
  const row = els.kvKeyList.querySelector(`[data-key="${CSS.escape(key)}"]`);
  activateRow(els.kvKeyList, row);
}

export function renderKvHistory(hist, onSelect) {
  els.kvHistoryCount.textContent = hist.length;

  if (hist.length === 0) {
    setEmpty(els.kvHistoryList, "No history for this key");
    return;
  }

  els.kvHistoryList.replaceChildren();
  hist.forEach((h) => {
    const row = document.createElement("div");
    row.className = "kv-history-row";

    const left = document.createElement("div");
    const rev = document.createElement("span");
    rev.className = "rev";
    rev.textContent = `Rev ${h.revision}`;
    const op = document.createElement("span");
    op.className = "badge badge-hdr";
    op.textContent = h.operation;
    left.append(rev, " ", op);

    const when = document.createElement("div");
    when.className = "when";
    when.textContent = new Date(h.created).toLocaleString(undefined, {
      month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });

    const isDelete = h.operation === "DEL" || h.operation === "PURGE";
    row.title = isDelete
      ? "Deleted revision"
      : typeof h.value === "string" ? h.value : JSON.stringify(h.value);

    row.append(left, when);
    row.addEventListener("click", () => onSelect(h));
    els.kvHistoryList.append(row);
  });
}

export function setKvStatus(msg, isErr = false) {
  els.kvStatus.textContent = msg;
  els.kvStatus.classList.toggle("is-error", isErr);
}

// ============================================================================
// OBJECT STORE
// ============================================================================

/** A list row with a second, smaller line. The filter sees only the name. */
function metaRow(name, meta, onSelect) {
  const row = listRow(name, onSelect);
  row.dataset.filter = name;
  const el = document.createElement("span");
  el.className = "row-meta";
  el.textContent = meta;
  row.append(el);
  return row;
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const activateNamed = (list, name) =>
  activateRow(list, [...list.querySelectorAll(".list-row")].find((r) => r.dataset.filter === name));

export function renderObjBuckets(buckets, current, onSelect) {
  els.objBucketList.replaceChildren();
  if (buckets.length === 0) setEmpty(els.objBucketList, "No object stores");
  [...buckets].sort(byName).forEach((b) => els.objBucketList.append(
    metaRow(b.name, utils.formatBytes(b.bytes) + (b.sealed ? " · sealed" : ""), onSelect),
  ));
  highlightObjBucket(current);
  filterList(els.objBucketFilter, els.objBucketList);
}

export const highlightObjBucket = (name) => activateNamed(els.objBucketList, name);
export const highlightObject = (name) => activateNamed(els.objList, name);

export function renderObjects(objects, current, onSelect) {
  els.objList.replaceChildren();
  if (objects.length === 0) setEmpty(els.objList, "This bucket is empty");
  els.objList.append(...[...objects].sort(byName).map((o) => metaRow(
    o.name,
    o.options?.link ? "link" : `${utils.formatBytes(o.size)} · ${new Date(o.mtime).toLocaleDateString()}`,
    onSelect,
  )));
  highlightObject(current);
  filterList(els.objFilter, els.objList);

  const total = objects.reduce((sum, o) => sum + o.size, 0);
  els.objCount.hidden = objects.length === 0;
  els.objCount.textContent =
    `${objects.length.toLocaleString()} object${objects.length === 1 ? "" : "s"} · ${utils.formatBytes(total)}`;
}

export function renderObjectInfo(o) {
  els.objName.textContent = o.name;
  els.objName.title = o.name;
  const link = o.options?.link;
  const items = [
    ...(link ? [["Links to", link.name ? `${link.name} in ${link.bucket}` : `the bucket ${link.bucket}`, true]] : [
      ["Size", utils.formatBytes(o.size)],
      ["Chunks", o.chunks.toLocaleString()],
    ]),
    ["Modified", new Date(o.mtime).toLocaleString()],
    ...(o.description ? [["Description", o.description, true]] : []),
    ...Object.entries(o.headers || {}).map(([k, v]) => [`Header ${k}`, v.join(", "), true]),
    ...Object.entries(o.metadata || {}).map(([k, v]) => [`Metadata ${k}`, v, true]),
    ...(o.digest ? [["Digest", o.digest, true]] : []),
  ];
  els.objInfo.replaceChildren(...items.map(([label, value, wide]) => {
    const item = document.createElement("div");
    item.className = "info-item" + (wide ? " wide" : "");
    const l = document.createElement("label");
    l.textContent = label;
    const v = document.createElement("span");
    v.textContent = value;
    item.append(l, v);
    return item;
  }));
}

let previewUrl = null;

/** Show a preview as previewObject() returns it, or only a note. */
export function renderObjectPreview(p, note = "") {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  els.objPreviewImage.replaceChildren();
  els.objPreviewImage.hidden = !p?.image;
  els.objPreviewText.hidden = p?.text === undefined && !p?.hex;
  els.objPreviewText.textContent = "";
  els.objPreviewNote.textContent = note;
  if (!p) return;

  if (p.image) {
    previewUrl = URL.createObjectURL(new Blob([p.bytes], { type: p.image }));
    const img = document.createElement("img");
    img.alt = "Preview";
    img.src = previewUrl;
    els.objPreviewImage.append(img);
  } else if (p.hex) {
    els.objPreviewText.textContent = hexDump(p.hex);
    els.objPreviewNote.textContent = p.truncated ? "Binary. The first 1 KB:" : "Binary:";
  } else {
    let text = p.text;
    try { text = utils.prettyJson(text); } catch { /* not JSON, or cut short */ }
    els.objPreviewText.textContent = text;
    els.objPreviewNote.textContent = p.truncated ? "The first 256 KB:" : p.text ? "" : "This object is empty";
  }
}

function hexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = [...bytes.subarray(i, i + 16)];
    const hex = row.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const text = row.map((b) => (b > 31 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(4, "0")}  ${hex.padEnd(47)}  ${text}`);
  }
  return lines.join("\n");
}

/** The upload line under the objects, or nothing for null. */
export function renderUpload(text, fraction = 0) {
  els.objUpload.hidden = text === null;
  els.objUploadText.textContent = text ?? "";
  els.objUploadText.title = text ?? "";
  els.objUploadBar.value = fraction;
}

// ============================================================================
// STREAMS
// ============================================================================

/** The stream behind a KV bucket or an object store. */
const isBackingStream = (s) => /^(KV|OBJ)_/.test(s.config.name);

const streamRow = (name) =>
  [...els.streamList.querySelectorAll(".list-row")].find((r) => r.dataset.filter === name);

const streamSize = (s) => `${s.state.messages.toLocaleString()} msg${s.state.messages === 1 ? "" : "s"} · ${utils.formatBytes(s.state.bytes)}`;

/**
 * The streams, each with its message count and size. Those behind KV buckets
 * and object stores are left out unless asked for: a bucket is better looked at
 * as a bucket, and on many servers they outnumber the rest. Those that cannot be
 * reached come first, because they have nothing to open.
 */
export function renderStreamList(list, unavailable, onSelect) {
  const backing = list.filter(isBackingStream).length;
  els.streamBackingRow.hidden = backing === 0;
  els.streamBackingCount.textContent = backing;

  const shown = els.streamBackingChk.checked ? list : list.filter((s) => !isBackingStream(s));
  els.streamList.replaceChildren();
  for (const s of unavailable) {
    const row = metaRow(s.name, "Unavailable: no answer", () => {});
    row.classList.add("unavailable");
    row.setAttribute("aria-disabled", "true");
    row.title = s.reason || "The stream exists, but too few of the servers that hold it are up. Its messages come back with them.";
    els.streamList.append(row);
  }
  if (shown.length === 0 && unavailable.length === 0) {
    setEmpty(els.streamList, backing ? "Only KV and object stores here" : "No streams found");
    return;
  }
  shown.forEach((s) => {
    els.streamList.append(metaRow(s.config.name, "", onSelect));
    updateStreamRow(s);
  });
}

export function highlightStream(name) {
  activateRow(els.streamList, streamRow(name));
}

/** Bring a stream's row up to date with an answer that is newer than the list. */
export function updateStreamRow(info) {
  const meta = streamRow(info.config.name)?.querySelector(".row-meta");
  if (!meta) return;
  const { level, short } = streamHealth(info);
  meta.textContent = streamSize(info);
  if (!level) return;
  const problem = document.createElement("span");
  problem.className = `row-problem ${level}`;
  problem.textContent = short;
  meta.append(problem);
}

/** Small button for a consumer or message row; main.js handles the click. */
function actionButton(text, title, className, data) {
  const b = document.createElement("button");
  b.className = className;
  b.title = title;
  b.textContent = text;
  Object.assign(b.dataset, data);
  return b;
}

/** The states a strip shows, in order along it. Also its legend. */
const PROGRESS_PARTS = [
  ["acked", "acknowledged"],
  ["in-flight", "waiting for an ack"],
  ["to-come", "not delivered"],
];

/** There is nothing to show for it, and no button on it would get an answer. */
function unavailableConsumerRow(key, c) {
  const row = document.createElement("div");
  row.className = "consumer-row unavailable";
  row.dataset.name = key;
  const name = document.createElement("b");
  name.textContent = c.name;
  const why = document.createElement("div");
  why.className = "row-problem bad";
  why.textContent = `Unavailable: ${c.reason || "too few of the servers that hold it are up"}`;
  row.append(name, why);
  return row;
}

/**
 * A stream's consumers, each with a strip showing how far along it has got.
 * Every strip runs from the stream's first message to its last, so they can
 * be compared down the list.
 *
 * Rows are updated in place rather than rebuilt: this runs every few seconds,
 * and replacing a row under the pointer would lose the click on its buttons.
 */
export function renderStreamConsumers({ consumers, unavailable }, state) {
  const total = consumers.length + unavailable.length;
  els.consumerTabCount.textContent = total;

  if (total === 0) {
    setEmpty(els.consumerList, "No consumers on this stream");
    return;
  }
  clearEmpty(els.consumerList);

  const old = new Map([...els.consumerList.querySelectorAll(".consumer-row")].map((r) => [r.dataset.name, r]));
  const scale = els.consumerList.querySelector(".consumer-scale") || createConsumerScale();
  const ends = scale.querySelectorAll(".scale-end");
  ends[0].textContent = state.messages ? `#${state.first_seq.toLocaleString()}` : "";
  ends[1].textContent = state.messages ? `#${state.last_seq.toLocaleString()}` : "The stream is empty";

  // Named apart, so that one which comes back gets a whole new row
  const gone = unavailable.map((c) => {
    const key = `unavailable ${c.name}`; // no consumer has a space in its name
    const row = old.get(key) || unavailableConsumerRow(key, c);
    old.delete(key);
    return row;
  });
  const want = [scale, ...gone, ...consumers.map((c) => {
    const row = old.get(c.name) || createConsumerRow(c);
    old.delete(c.name);
    updateConsumerRow(row, c, state);
    return row;
  })];
  old.forEach((row) => row.remove());
  want.forEach((el, i) => {
    if (els.consumerList.children[i] !== el) els.consumerList.insertBefore(el, els.consumerList.children[i] || null);
  });
}

function createConsumerScale() {
  const scale = document.createElement("div");
  scale.className = "consumer-scale";
  const end = () => Object.assign(document.createElement("span"), { className: "scale-end" });
  const legend = document.createElement("span");
  legend.className = "scale-legend";
  PROGRESS_PARTS.forEach(([cls, text]) => {
    const key = document.createElement("span");
    const swatch = document.createElement("i");
    swatch.className = cls;
    key.append(swatch, text);
    legend.append(key);
  });
  scale.append(end(), legend, end());
  return scale;
}

function createConsumerRow(c) {
  const row = document.createElement("div");
  row.className = "consumer-row";
  row.dataset.name = c.name;

  const isDurable = !!c.config.durable_name;
  const name = document.createElement("div");
  name.className = `consumer-name ${isDurable ? "durable" : "ephemeral"}`;
  name.textContent = c.name;
  name.title = c.name;
  if (!isDurable) {
    const badge = document.createElement("span");
    badge.className = "badge badge-hdr";
    badge.textContent = "Ephemeral";
    name.append(" ", badge);
  }
  const flags = document.createElement("span");
  flags.className = "consumer-flags";
  name.append(flags);

  const stats = document.createElement("div");
  stats.className = "consumer-stats";

  const data = { consumer: c.name };
  const actions = document.createElement("div");
  actions.className = "consumer-actions";
  actions.append(
    actionButton("", "", "sm-btn consumer-pause", data),
    actionButton("Reset", "Deliver messages again from an earlier point", "sm-btn consumer-reset", data),
    actionButton("Edit", "View / edit config", "sm-btn consumer-edit", data),
    actionButton("✕", "Delete consumer", "sm-btn danger consumer-delete", data),
  );

  const right = document.createElement("div");
  right.className = "consumer-right";
  right.append(stats, actions);

  const strip = document.createElement("div");
  strip.className = "consumer-strip";
  strip.setAttribute("role", "img");

  row.append(name, right, strip);
  return row;
}

function updateConsumerRow(row, c, state) {
  const stat = (text, { hot = false, title = "" } = {}) => {
    const el = document.createElement("span");
    el.className = hot ? "hot" : "";
    el.textContent = text;
    el.title = title;
    return el;
  };
  const pending = c.num_pending || 0;
  const again = c.num_redelivered || 0;
  // Both times are the server's, so a wrong clock here changes nothing
  const last = c.delivered?.last_active;
  row.querySelector(".consumer-stats").replaceChildren(
    stat(`Pending ${pending.toLocaleString()}`, { hot: pending > 0 }),
    stat(`Waiting ${c.num_waiting || 0}`),
    stat(`Ack ${(c.num_ack_pending || 0).toLocaleString()}`),
    ...(again ? [stat(`Redelivered ${again.toLocaleString()}`, {
      hot: true, title: "Delivered more than once and still not acknowledged",
    })] : []),
    ...(last && c.ts ? [stat(`Delivered ${utils.formatAge(Math.max(0, new Date(c.ts) - new Date(last)))} ago`, {
      title: `Last delivery: ${new Date(last).toLocaleString()}`,
    })] : []),
  );

  const flag = (text, cls, title = "") => {
    const el = document.createElement("span");
    el.className = `badge ${cls}`;
    el.textContent = text;
    el.title = title;
    return el;
  };
  const flags = [];
  if (c.paused) flags.push(flag(`Paused, ${utils.formatAge((c.pause_remaining || 0) / 1e6)} left`, "badge-hdr"));
  if (utils.consumerStalled(c)) {
    flags.push(flag("Stalled", "badge-err",
      `${c.num_ack_pending.toLocaleString()} messages are waiting for an ack, which is this consumer's limit. ` +
        "Nothing new is delivered until some are acknowledged."));
  }
  row.querySelector(".consumer-flags").replaceChildren(...flags.flatMap((f) => [" ", f]));

  const pause = row.querySelector(".consumer-pause, .consumer-resume");
  pause.className = `sm-btn consumer-${c.paused ? "resume" : "pause"}`;
  pause.textContent = c.paused ? "Resume" : "Pause";
  pause.title = c.paused ? "Start delivering again now" : "Stop delivering for a while";

  updateConsumerStrip(row.querySelector(".consumer-strip"), c, state);
}

function updateConsumerStrip(strip, c, state) {
  const p = utils.consumerProgress(c, state);
  strip.hidden = !p;
  if (!p) return;

  const sizes = [p.acked - p.first + 1, p.position - p.acked, p.last - p.position];
  strip.replaceChildren(...PROGRESS_PARTS.flatMap(([cls], i) => {
    if (sizes[i] <= 0) return [];
    const part = document.createElement("i");
    part.className = cls;
    part.style.flexGrow = sizes[i];
    return [part];
  }));

  const at = (seq) => (seq < p.first ? "nothing yet" : `up to #${seq.toLocaleString()}`);
  const text = [
    c.config.ack_policy === "none" ? "Does not acknowledge" : `Acknowledged: ${at(p.acked)}`,
    `Delivered: ${at(p.position)}`,
    // Acks can come out of order, so the amber stretch may hold more than this
    ...(c.num_ack_pending ? [`Waiting for an ack: ${c.num_ack_pending.toLocaleString()}, the oldest after #${p.acked.toLocaleString()}`] : []),
    c.num_pending ? `Still to deliver: ${c.num_pending.toLocaleString()}` : "Caught up: nothing left to deliver",
  ].join("\n");
  strip.title = text;
  strip.setAttribute("aria-label", text.replaceAll("\n", ". "));
}

/**
 * Render message headers as a name/value grid.
 * Accepts anything iterable as [key, value] pairs - callers pass
 * Object.entries() of the plain {name: [values]} object the backend sends.
 *
 * @returns {HTMLElement|null} null when there are no headers to show
 */
function buildHeaderBlock(pairs) {
  const entries = [...pairs];
  if (entries.length === 0) return null;

  const wrap = document.createElement("div");
  wrap.className = "msg-headers";

  const badge = document.createElement("span");
  badge.className = "badge badge-hdr";
  badge.textContent = `HEAD ${entries.length}`;
  wrap.append(badge);

  const grid = document.createElement("div");
  grid.className = "hdr-grid";
  entries.forEach(([key, value]) => {
    const k = document.createElement("span");
    k.className = "hdr-key";
    k.textContent = key;
    const v = document.createElement("span");
    v.className = "hdr-value";
    v.textContent = Array.isArray(value) ? value.join(", ") : value;
    grid.append(k, v);
  });

  wrap.append(grid);
  return wrap;
}

// Counter for unique stream message DOM ids (tail can redeliver the same seq
// after a restart, so seq alone is not unique enough)
let streamMsgCounter = 0;

// What each message entry on screen was made from. The entry itself may show a
// truncated payload, or JSON laid out differently from how it was sent.
const entryMessages = new WeakMap();

/** The message behind the entry an element is in, or undefined. */
export function messageFor(el) {
  return entryMessages.get(el.closest(".msg-entry, .stream-msg-entry"));
}

/**
 * Not offered for a binary payload: the composer is text, and what is on
 * screen is a hex preview that would be sent in place of the real bytes.
 */
const toComposerButton = () =>
  actionButton("To composer", "Load this message into the composer, to change or send again", "msg-action to-composer", {});

/** Build one stream message entry. Shared by range loading and live tail. */
export function createStreamMsgDiv(m, { canDelete = true } = {}) {
  const div = document.createElement("div");
  div.className = "stream-msg-entry";
  entryMessages.set(div, m);

  const msgId = `stream-msg-${streamMsgCounter++}`;

  const head = document.createElement("div");
  head.className = "stream-msg-head";
  const seq = document.createElement("span");
  seq.textContent = `#${m.seq}`;
  const when = document.createElement("span");
  when.className = "when";
  when.textContent = new Date(m.time).toLocaleString();
  const actions = document.createElement("span");
  actions.className = "msg-actions push-right";
  if (!m.binary) actions.append(toComposerButton());
  if (canDelete) actions.append(actionButton("Delete", "Delete this message from the stream", "msg-action delete-msg", {}));
  head.append(seq, actions, when);

  const subject = document.createElement("div");
  subject.className = "stream-msg-subject";
  subject.textContent = m.subject;

  div.append(head, subject);

  if (m.headers) {
    const hdr = buildHeaderBlock(Object.entries(m.headers));
    if (hdr) div.append(hdr);
  }

  const body = document.createElement("div");
  body.className = "stream-msg-body";

  const copy = document.createElement("button");
  copy.className = "copy-btn";
  copy.dataset.msgId = msgId;
  copy.textContent = "Copy JSON";

  const pre = document.createElement("pre");
  pre.id = msgId;
  try {
    pre.innerHTML = utils.syntaxHighlight(utils.prettyJson(m.data));
  } catch {
    pre.textContent = m.data;
  }

  body.append(copy, pre);
  div.append(body);
  return div;
}

export function renderStreamMessages(msgs) {
  if (msgs.length === 0) {
    setEmpty(els.streamMsgContainer, "No messages found in range");
    return;
  }
  els.streamMsgContainer.replaceChildren();
  msgs.forEach((m) => els.streamMsgContainer.append(createStreamMsgDiv(m)));
}

/**
 * Add a live-tail message, pruning old entries.
 * Follows the same direction as the message log so both read the same way.
 */
export function appendStreamTailMessage(m) {
  const box = els.streamMsgContainer;
  clearEmpty(box);

  const wasAtEdge = newestFirst
    ? box.scrollTop <= 4
    : box.scrollHeight - box.scrollTop - box.clientHeight <= 8;

  if (newestFirst) box.prepend(createStreamMsgDiv(m));
  else box.append(createStreamMsgDiv(m));

  while (box.children.length > MAX_TAIL_MESSAGES) {
    (newestFirst ? box.lastElementChild : box.firstElementChild).remove();
  }

  if (wasAtEdge) box.scrollTop = newestFirst ? 0 : box.scrollHeight;
}

export function showTailPlaceholder() {
  setEmpty(els.streamMsgContainer, "Tailing… waiting for new messages");
}

// ============================================================================
// SERVICES
// ============================================================================

/** The census line under the Services head: when, how many, and what is missing. */
export function renderServiceCensus(snap) {
  const el = els.svcCensus;
  if (!snap || !snap.at) {
    el.hidden = true;
    return;
  }

  const n = snap.instances.length;
  const line = document.createElement("div");
  line.textContent =
    `${new Date(snap.at).toLocaleTimeString()} · ${n.toLocaleString()} instance${n === 1 ? "" : "s"}`;
  const lines = [line];

  // Anything the census could not show is said, never silently left out.
  const warn = (text) => {
    const d = document.createElement("div");
    d.className = "bad";
    d.textContent = text;
    lines.push(d);
  };
  if (snap.truncated) warn(`${snap.truncated.toLocaleString()} more answered than are shown`);
  if (snap.skipped) {
    warn(`${snap.skipped} repl${snap.skipped === 1 ? "y was" : "ies were"} not from a micro service`);
  }
  if (snap.stats_error) warn(`No stats: ${snap.stats_error}`);

  el.replaceChildren(...lines);
  el.hidden = false;
}

export function renderServiceList(groups, onSelect) {
  els.svcCount.textContent = `(${groups.length})`;
  if (groups.length === 0) {
    setEmpty(els.svcList, "No services are running in this account");
    return;
  }

  els.svcList.replaceChildren();
  for (const g of groups) {
    const row = document.createElement("div");
    row.className = "list-row svc-row";
    row.dataset.name = g.name;
    row.title = g.name;

    const name = document.createElement("span");
    name.className = "svc-name";
    name.textContent = g.name;

    const n = g.instances.length;
    const parts = [`${n} instance${n === 1 ? "" : "s"}`];
    if (g.versions.size === 1) parts.push([...g.versions][0]);
    else if (g.versions.size > 1) parts.push(`${g.versions.size} versions`);
    const sub = document.createElement("span");
    sub.className = "svc-sub";
    sub.textContent = parts.join(" · ");

    row.append(name, sub);

    if (g.errors) {
      const err = document.createElement("span");
      err.className = "svc-err";
      err.textContent = `${g.errors.toLocaleString()} error${g.errors === 1 ? "" : "s"}`;
      err.title = "Errors since each instance started, summed over its endpoints";
      row.append(err);
    }

    row.addEventListener("click", () => onSelect(g.name));
    els.svcList.append(row);
  }
}

export function highlightService(name) {
  activateRow(els.svcList, name ? els.svcList.querySelector(`[data-name="${CSS.escape(name)}"]`) : null);
}

/**
 * The running copies of one service. Requests and errors are blank, not 0,
 * for an instance that did not answer STATS.
 */
export function renderServiceInstances(name, instances, onSelect) {
  els.svcInstancesLabel.replaceChildren("Instances");
  if (!name) {
    setEmpty(els.svcInstances, "Select a service");
    return;
  }

  // The h3 is uppercased, and a service name is case-sensitive - so the
  // name opts out of the transform rather than being shown as something
  // it is not.
  const label = document.createElement("span");
  label.className = "svc-label-name";
  label.textContent = name;
  const count = document.createElement("span");
  count.className = "accent";
  count.textContent = `(${instances.length})`;
  els.svcInstancesLabel.replaceChildren("Instances of ", label, " ", count);

  // An instance is named by its metadata when it has any - a host, a site, a
  // device code is what an operator knows it by - and by its ID otherwise.
  // The ID is random per process, so it is in the tooltip and the detail
  // header rather than spending the narrow pane's width on 22 characters.
  const now = Date.now();
  const table = document.createElement("table");
  table.className = "mon-table";
  table.innerHTML =
    "<thead><tr>" +
    ["Instance", "Version", "Up", "Reqs", "Errors"]
      .map((h, i) => `<th${i >= 2 ? ' class="num"' : ""}>${h}</th>`)
      .join("") +
    "</tr></thead>";

  const body = document.createElement("tbody");
  for (const inst of instances) {
    const t = utils.serviceTotals(inst);
    const started = inst.stats && inst.stats.started;
    const meta = utils.metadataText(inst.metadata);
    const label = meta || inst.id;
    const tip = meta ? `${inst.id}\n${meta}` : inst.id;
    const noStats = t ? "" : ' title="This instance did not answer STATS"';
    const startedTip = started ? ` title="${utils.escapeHtml(new Date(started).toLocaleString())}"` : "";

    const tr = document.createElement("tr");
    tr.dataset.id = inst.id;
    tr.innerHTML =
      `<td class="grow" title="${utils.escapeHtml(tip)}">${utils.escapeHtml(label)}</td>` +
      `<td>${utils.escapeHtml(inst.version)}</td>` +
      `<td class="num"${startedTip}>${started ? utils.formatAge(now - Date.parse(started)) : "-"}</td>` +
      `<td class="num"${noStats}>${t ? t.requests.toLocaleString() : "-"}</td>` +
      `<td class="num${t && t.errors ? " hot" : ""}"${noStats}>${t ? t.errors.toLocaleString() : "-"}</td>`;
    tr.addEventListener("click", () => onSelect(inst.id));
    body.append(tr);
  }
  table.append(body);
  els.svcInstances.replaceChildren(table);
}

export function highlightServiceInstance(id) {
  els.svcInstances.querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.classList.toggle("active", tr.dataset.id === id);
  });
}

/** Everything about one instance except the request form, which is the user's. */
export function renderServiceDetail(inst) {
  els.svcTitle.textContent = inst.name;

  const started = inst.stats && inst.stats.started;
  const bits = [inst.version, inst.id];
  if (started) bits.push(`up ${utils.formatAge(Date.now() - Date.parse(started))}`);
  els.svcSubtitle.textContent = bits.join(" · ");
  els.svcSubtitle.title = started ? `Started ${new Date(started).toLocaleString()}` : "";

  const desc = inst.info && inst.info.description;
  els.svcDescription.textContent = desc || "";
  els.svcDescription.hidden = !desc;

  const keys = Object.keys(inst.metadata || {}).sort();
  els.svcMeta.replaceChildren(
    ...keys.map((k) => {
      const chip = document.createElement("span");
      chip.className = "meta-chip";
      const key = document.createElement("span");
      key.textContent = `${k}=`;
      const val = document.createElement("b");
      val.textContent = inst.metadata[k];
      chip.append(key, val);
      return chip;
    }),
  );
  els.svcMeta.hidden = keys.length === 0;

  renderServiceEndpoints(inst);
  renderJsonInto(els.svcRaw, { info: inst.info, stats: inst.stats ?? null });
}

/**
 * Endpoints with their stats. Rows carry their index into the instance's
 * endpoint list; main.js handles the click, the way it does for consumers.
 */
function renderServiceEndpoints(inst) {
  const eps = utils.serviceEndpoints(inst);
  els.svcEndpointCount.textContent = eps.length;

  if (eps.length === 0) {
    setEmpty(els.svcEndpoints, "This instance has no endpoints");
    return;
  }

  const table = document.createElement("table");
  table.className = "mon-table";
  table.innerHTML =
    "<thead><tr>" +
    ["Endpoint", "Subject", "Queue", "Reqs", "Errors", "Avg", "Last error"]
      .map((h, i) => `<th${i >= 3 && i <= 5 ? ' class="num"' : ""}>${h}</th>`)
      .join("") +
    "</tr></thead>";

  const body = document.createElement("tbody");
  eps.forEach((ep, i) => {
    const s = utils.endpointStats(inst, ep);
    const meta = utils.metadataText(ep.metadata);

    const tr = document.createElement("tr");
    tr.dataset.index = i;
    tr.dataset.name = ep.name;
    tr.title = "Click to send this endpoint a request";
    tr.innerHTML =
      `<td class="name"${meta ? ` title="${utils.escapeHtml(meta)}"` : ""}>${utils.escapeHtml(ep.name)}</td>` +
      `<td class="subj" title="${utils.escapeHtml(ep.subject)}">${utils.escapeHtml(ep.subject)}</td>` +
      `<td>${utils.escapeHtml(ep.queue_group || "-")}</td>` +
      `<td class="num">${s ? s.num_requests.toLocaleString() : "-"}</td>` +
      `<td class="num${s && s.num_errors ? " hot" : ""}">${s ? s.num_errors.toLocaleString() : "-"}</td>` +
      // micro reports an average of 0 before the first request, which would
      // read as "instant" for an endpoint nobody has called.
      `<td class="num">${s && s.num_requests ? utils.formatDuration(s.average_processing_time) : "-"}</td>` +
      `<td class="last-err" title="${utils.escapeHtml((s && s.last_error) || "")}">` +
      `${utils.escapeHtml((s && s.last_error) || "")}</td>`;
    body.append(tr);
  });
  table.append(body);
  els.svcEndpoints.replaceChildren(table);
}

export function highlightServiceEndpoint(name) {
  els.svcEndpoints.querySelectorAll("tr[data-name]").forEach((tr) => {
    tr.classList.toggle("active", tr.dataset.name === name);
  });
}

/**
 * Show the outcome of a request to an endpoint.
 *
 * A micro service reports failure in two headers rather than in the body, so
 * an error reply is still a reply - it arrived, it has a body - and it is
 * labelled from those headers instead of looking like a success with an odd
 * payload. A request that got no reply at all is a different thing again.
 */
export function renderServiceReply({ reply, error, ms }) {
  const head = document.createElement("div");
  head.className = "svc-reply-head";

  const badge = document.createElement("span");
  const msg = document.createElement("span");
  msg.className = "svc-reply-msg";
  const time = document.createElement("span");
  time.className = "muted-xs push-right";
  time.textContent = `${Math.round(ms)} ms`;
  time.title = "Round trip, including the hop to this app's backend";

  if (error) {
    badge.className = "badge badge-err";
    badge.textContent = "No reply";
    msg.textContent = error;
    head.append(badge, msg, time);
    els.svcReply.replaceChildren(head);
    return;
  }

  const code = utils.headerValue(reply.headers, "Nats-Service-Error-Code");
  const desc = utils.headerValue(reply.headers, "Nats-Service-Error");
  if (code || desc) {
    badge.className = "badge badge-err";
    badge.textContent = code ? `Error ${code}` : "Error";
    msg.textContent = desc || "";
  } else {
    badge.className = "badge badge-sub";
    badge.textContent = "OK";
  }
  head.append(badge, msg, time);

  const parts = [head];
  if (reply.headers) {
    const hdr = buildHeaderBlock(Object.entries(reply.headers));
    if (hdr) parts.push(hdr);
  }

  const data = reply.data || "";
  if (!data) {
    const none = document.createElement("div");
    none.className = "empty";
    none.textContent = "Empty body";
    parts.push(none);
  } else {
    // One reply on screen at a time, so one fixed id serves the copy button
    const msgId = "svcReplyBody";
    const body = document.createElement("div");
    body.className = "stream-msg-body";
    const copy = document.createElement("button");
    copy.className = "copy-btn";
    copy.dataset.msgId = msgId;
    copy.textContent = "Copy";
    const pre = document.createElement("pre");
    pre.id = msgId;
    if (data.length < MAX_PRETTY_SIZE) {
      try {
        pre.innerHTML = utils.syntaxHighlight(utils.prettyJson(data));
      } catch {
        pre.textContent = data;
      }
    } else {
      pre.textContent = data.substring(0, MAX_PRETTY_SIZE) +
        `\n... [Truncated ${utils.formatBytes(data.length)}]`;
    }
    body.append(copy, pre);
    parts.push(body);
  }

  els.svcReply.replaceChildren(...parts);
}

export function clearServiceReply() {
  setEmpty(els.svcReply, "The reply appears here");
}

// ============================================================================
// MESSAGE LOG
// ============================================================================

const logHistory = [];
let isPaused = false;
let msgCounter = 0;

function tryParsePayload(rawData) {
  if (typeof rawData !== "string") return rawData;
  const trimmed = rawData.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(rawData); } catch { return rawData; }
  }
  return rawData;
}

function addToLogHistory(subject, rawData, isRpc, headers, reply) {
  let headerObj = null;
  if (headers) {
    headerObj = {};
    for (const [key, value] of Object.entries(headers)) headerObj[key] = value;
  }

  const entry = {
    timestamp: new Date().toISOString(),
    type: isRpc ? "RPC" : "MSG",
    subject,
  };
  if (reply) entry.reply = reply;
  entry.headers = headerObj;
  entry.payload = tryParsePayload(rawData);
  logHistory.push(entry);

  if (logHistory.length > MAX_LOG_HISTORY) logHistory.shift();
}

function createMessageDiv(subject, data, isRpc, msgHeaders, reply, binary) {
  const div = document.createElement("div");
  div.className = "msg-entry";
  entryMessages.set(div, { subject, data, headers: msgHeaders });

  // Respect an active filter so incoming messages don't jump the list
  const filterText = els.logFilter.value.toLowerCase();
  if (filterText && !(subject + " " + reply + " " + data).toLowerCase().includes(filterText)) {
    div.hidden = true;
  }

  const msgId = `msg-${msgCounter++}`;

  const meta = document.createElement("div");
  meta.className = "msg-meta";

  const badge = document.createElement("span");
  badge.className = `badge ${isRpc ? "badge-rpc" : "badge-sub"}`;
  badge.textContent = isRpc ? "RPC" : "MSG";

  const time = document.createElement("span");
  time.textContent = new Date().toLocaleTimeString();

  const subjectEl = document.createElement("span");
  subjectEl.className = "msg-subject";
  subjectEl.textContent = subject;
  meta.append(badge, time, subjectEl);

  const actions = document.createElement("span");
  actions.className = "msg-actions push-right";

  // A reply subject means someone is waiting for an answer - a request, or a
  // publish that named where replies should go. Reply loads it into the
  // composer; main.js handles the click.
  if (reply) {
    const replyEl = document.createElement("span");
    replyEl.className = "msg-reply";
    replyEl.title = "Reply subject";
    replyEl.textContent = `↩ ${reply}`;
    meta.append(replyEl);

    const replyBtn = document.createElement("button");
    replyBtn.className = "msg-action reply-btn";
    replyBtn.dataset.reply = reply;
    replyBtn.title = `Publish an answer to ${reply}`;
    replyBtn.textContent = "Reply";
    actions.append(replyBtn);
  }

  // A reply's subject is the inbox of a request that is over
  if (!isRpc && !binary) actions.append(toComposerButton());

  const copy = document.createElement("button");
  copy.className = "copy-btn";
  copy.dataset.msgId = msgId;
  copy.textContent = "Copy JSON";
  actions.append(copy);

  meta.append(actions);
  div.append(meta);

  if (msgHeaders) {
    const hdr = buildHeaderBlock(Object.entries(msgHeaders));
    if (hdr) div.append(hdr);
  }

  const pre = document.createElement("pre");
  pre.id = msgId;
  if (data.length < MAX_PRETTY_SIZE) {
    try {
      pre.innerHTML = utils.syntaxHighlight(utils.prettyJson(data));
    } catch {
      pre.textContent = data;
    }
  } else {
    // Truncate large payloads to keep the UI responsive
    pre.textContent = data.substring(0, MAX_PRETTY_SIZE) +
      `\n... [Truncated ${utils.formatBytes(data.length)}]`;
  }
  div.append(pre);

  return div;
}

// Log order. Default is newest-at-the-bottom, matching `nats sub` and other
// tail-style tools; the header badge toggles it and the choice is persisted.
let newestFirst = false;

// Messages that arrived while the user was scrolled away from the live edge
let pendingNew = 0;

/** Is the log scrolled to the end where new messages land? */
function atLiveEdge() {
  const el = els.messages;
  if (newestFirst) return el.scrollTop <= 4;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
}

function scrollToLiveEdge() {
  els.messages.scrollTop = newestFirst ? 0 : els.messages.scrollHeight;
}

function setPendingNew(n) {
  pendingNew = n;
  els.jumpCount.textContent = n;
  els.btnJumpLatest.hidden = n === 0;
}

/** Jump back to wherever new messages are arriving. */
export function jumpToLatest() {
  scrollToLiveEdge();
  setPendingNew(0);
}

export function isNewestFirst() {
  return newestFirst;
}

/**
 * Set log direction. Existing entries are reversed in place so the visible
 * order matches immediately instead of only applying to new messages.
 */
export function setNewestFirst(value, { reflow = true } = {}) {
  newestFirst = !!value;

  els.btnLogOrder.textContent = newestFirst ? "⬆ newest first" : "⬇ newest last";
  els.btnLogOrder.title = newestFirst
    ? "New messages arrive at the top - click for newest last"
    : "New messages arrive at the bottom - click for newest first";

  // The jump pill has to follow the log direction. Left pinned to the bottom
  // pointing down, it sends you to the top in newest-first mode - the
  // opposite of what it shows.
  els.jumpArrow.textContent = newestFirst ? "⇧" : "⇩";
  els.btnJumpLatest.classList.toggle("at-top", newestFirst);
  els.btnJumpLatest.title = newestFirst
    ? "Jump to the newest messages at the top"
    : "Jump to the newest messages at the bottom";

  if (reflow) {
    const entries = [...els.messages.children];
    if (entries.length > 1) els.messages.replaceChildren(...entries.reverse());
    scrollToLiveEdge();
  }
  setPendingNew(0);
}

/** Track whether the user has scrolled away from the live edge. */
export function initializeLogScrollTracking() {
  els.messages.addEventListener("scroll", () => {
    if (atLiveEdge()) setPendingNew(0);
  });
  els.btnJumpLatest.addEventListener("click", jumpToLatest);
}

export function renderMessage(subject, data, isRpc = false, msgHeaders = null, reply = "", binary = false) {
  // RPC replies always render - they are a direct response to a user action
  if (isPaused && !isRpc) return;

  addToLogHistory(subject, data, isRpc, msgHeaders, reply);
  insertLogEntry(createMessageDiv(subject, data, isRpc, msgHeaders, reply, binary), true);
}

/**
 * A line across the log where the connection changed, so the messages above
 * it are not read as coming from this connection. Drawn only when there is
 * something above it to separate. It is not a message: the export leaves it
 * out and the filter leaves it visible. A divider with nothing after it yet
 * is replaced rather than stacked, so switching through several connections
 * leaves one line naming where you ended up.
 */
export function renderLogDivider(text) {
  if (!els.messages.querySelector(".msg-entry")) return;
  const newest = newestFirst ? els.messages.firstElementChild : els.messages.lastElementChild;
  if (newest?.classList.contains("log-divider")) newest.remove();
  const div = document.createElement("div");
  div.className = "log-divider";
  div.setAttribute("role", "separator");
  const label = document.createElement("span");
  label.textContent = `${text} · ${new Date().toLocaleTimeString()}`;
  div.append(label);
  insertLogEntry(div, false);
}

/** Put a row at the live edge of the log, keeping the log bounded. */
function insertLogEntry(div, countAsNew) {
  clearEmpty(els.messages);
  const wasAtEdge = atLiveEdge();

  if (newestFirst) els.messages.prepend(div);
  else els.messages.append(div);

  // Prune from the far end so the newest entries always survive
  while (els.messages.children.length > MAX_VISIBLE_MESSAGES) {
    (newestFirst ? els.messages.lastElementChild : els.messages.firstElementChild).remove();
  }

  // Stay pinned only if the user was already at the live edge, so scrolling
  // back to read something is never interrupted by incoming traffic
  if (wasAtEdge) {
    scrollToLiveEdge();
    setPendingNew(0);
  } else if (countAsNew && !div.hidden) {
    setPendingNew(pendingNew + 1);
  }
}

export function toggleLogPause() {
  isPaused = !isPaused;
  els.btnPause.textContent = isPaused ? "Resume" : "Pause";
  els.btnPause.classList.toggle("paused", isPaused);
}

export function clearLogs() {
  logHistory.length = 0;
  setEmpty(els.messages, "No messages yet - subscribe to a subject to see traffic");
  setPendingNew(0);
}

export function downloadLogs() {
  if (logHistory.length === 0) {
    showToast("No logs to export", "info");
    return;
  }

  const blob = new Blob([JSON.stringify(logHistory, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `nats-logs-${new Date().toISOString()}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  showToast(`Exported ${logHistory.length} messages`, "success");
}

export function filterLogs(val) {
  const v = val.toLowerCase();
  els.messages.querySelectorAll(".msg-entry").forEach((entry) => {
    entry.hidden = !matchesFilter(entry, v);
  });
}

// ============================================================================
// LIST FILTERING
// ============================================================================

export function filterList(inputElement, containerElement, childSelector = ".list-row") {
  const term = inputElement.value.toLowerCase();
  containerElement.querySelectorAll(childSelector).forEach((child) => {
    child.hidden = !matchesFilter(child, term);
  });
}

/**
 * textContent, not innerText. innerText needs an up-to-date layout, and hiding
 * the row before invalidates it, so filtering laid out the whole list again
 * for every row: 35 seconds a keystroke with 2500 keys.
 */
function matchesFilter(el, term) {
  // A row that shows more than its name is still found by name alone
  return (el.dataset.filter ?? el.textContent).toLowerCase().includes(term);
}

// ============================================================================
// TAB NAVIGATION
// ============================================================================

/** Switch a top-level tab. Panels are matched by their data-tab-panel value. */
export function switchTab(name) {
  els.tabBar.querySelectorAll(".tab").forEach((btn) => {
    const on = btn.dataset.tab === name;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.hidden = panel.dataset.tabPanel !== name;
  });
}

export function getActiveTab() {
  return els.tabBar.querySelector(".tab.active")?.dataset.tab ?? "msg";
}

/**
 * Switch a sub-tab inside a detail pane.
 * Sub-tab panels must be siblings of their <nav class="subtabs">.
 */
export function switchSubTab(group, name) {
  const nav = document.querySelector(`.subtabs[data-subtabs="${group}"]`);
  if (!nav) return;

  nav.querySelectorAll(".subtab").forEach((btn) => {
    const on = btn.dataset.subtab === name;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", String(on));
  });

  nav.parentElement.querySelectorAll(":scope > .subtab-panel").forEach((panel) => {
    panel.hidden = panel.dataset.subtabPanel !== name;
  });
}

// ============================================================================
// CONNECTION STATE
// ============================================================================

/** Strip the scheme so the status pill shows just the host. */
function shortHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^wss?:\/\//, "");
  }
}

// What the pill shows next to the dot. The connection's name beats the host:
// deciding whether it is safe to publish is easier from `prod` than from
// `mq.internal.example.com`. The full URL stays in the tooltip.
let connName = "";
let pillUrl = null;

// The color_scheme values the nats CLI accepts that are colours. It also
// takes "double" and "rounded", which are table border styles.
const PILL_COLORS = new Set(["blue", "cyan", "green", "magenta", "red", "yellow"]);

// The tray icon and a second launch find this window by its title, so the end
// of it must stay as it is in index.html. See internal/browse/focus.go.
const APP_TITLE = document.title;

function renderConnLabel() {
  const label = connName || (pillUrl ? shortHost(pillUrl) : "");
  els.statusHost.textContent = label;
  document.title = label ? `${label} - ${APP_TITLE}` : APP_TITLE;
  // The pill shows one of the two and may ellipse it, so the tooltip carries
  // both in full.
  const detail = [connName, pillUrl].filter(Boolean).join(" — ");
  els.btnConnStatus.title = `${detail || "Connections"} (Ctrl+K)`;
}

/**
 * The saved connection we are connected as, for the pill: its name, or ""
 * for a typed URL (the pill then shows the host), and a context's colour.
 * Cleared on disconnect, because the pill describes the live connection, not
 * whatever the form behind it has selected.
 */
export function setConnIdentity(name, color = "") {
  connName = name || "";
  els.btnConnStatus.dataset.color = PILL_COLORS.has(color) ? color : "";
  renderConnLabel();
}

/**
 * The saved-connection list in the connection popover.
 *
 * `entries` are { key, name, url, color, note, editable, convertible }. A
 * convertible row (a profile) gets a Convert button. `currentKey` is
 * the live connection, `activeKey` the keyboard highlight, and `busyKey` a
 * switch in progress, during which every row is disabled.
 */
export function renderConnList(entries, { currentKey = null, activeKey = null, busyKey = null, emptyText = "" } = {}) {
  if (!entries.length) {
    setEmpty(els.connList, emptyText);
    return;
  }
  els.connList.replaceChildren(...entries.map((e) => {
    const li = document.createElement("li");
    li.className = "conn-row";
    li.classList.toggle("is-current", e.key === currentKey);
    li.classList.toggle("is-active", e.key === activeKey);

    const main = document.createElement("button");
    main.className = "conn-row-main";
    main.dataset.key = e.key;
    main.disabled = !!busyKey;
    main.title = e.key === currentKey ? `Connected to ${e.name}` : `Connect to ${e.name}`;

    const check = document.createElement("span");
    check.className = "conn-check";
    check.setAttribute("aria-hidden", "true");
    check.textContent = e.key === currentKey ? "✓" : "";

    const text = document.createElement("span");
    text.className = "conn-row-text";
    const name = document.createElement("span");
    name.className = "conn-row-name";
    name.textContent = e.name;
    const url = document.createElement("span");
    url.className = "conn-row-url";
    url.textContent = e.url || "";
    text.append(name, url);

    const swatch = document.createElement("span");
    swatch.className = "conn-swatch";
    if (PILL_COLORS.has(e.color)) {
      swatch.dataset.color = e.color;
      swatch.title = `color_scheme: ${e.color}`;
    }

    const note = document.createElement("span");
    note.className = "conn-row-note";
    note.textContent = e.key === busyKey ? "connecting…" : e.note;

    main.append(check, text, swatch, note);
    li.append(main);

    if (e.convertible) {
      const convert = document.createElement("button");
      convert.className = "conn-row-convert";
      convert.dataset.convert = e.key;
      convert.disabled = !!busyKey;
      convert.title = `Convert ${e.name} to a NATS CLI context, which the nats CLI can use too`;
      convert.textContent = "Convert";
      li.append(convert);
    }

    if (e.editable) {
      const edit = document.createElement("button");
      edit.className = "conn-row-edit";
      edit.dataset.edit = e.key;
      edit.disabled = !!busyKey;
      edit.title = `Edit ${e.name}`;
      edit.setAttribute("aria-label", `Edit ${e.name}`);
      edit.textContent = "✎";
      li.append(edit);
    }
    return li;
  }));
}

/**
 * Reflect connection state across the whole app.
 *
 * The workspace stays visible when disconnected - only the controls that
 * actually need a connection ([data-requires-conn]) are disabled, so profiles,
 * templates and previous results remain readable offline.
 */
export function setConnectionState(state, url = null) {
  const connected = state === "connected";
  document.body.dataset.conn = state;

  els.statusText.textContent = connected
    ? "Connected"
    : state === "reconnecting" ? "Reconnecting…" : "Disconnected";

  els.statusDot.className = "status-dot" +
    (connected ? " connected" : state === "reconnecting" ? " reconnecting" : "");

  if (connected && url) pillUrl = url;

  if (state === "disconnected") {
    pillUrl = null;
    connName = "";
    els.btnConnStatus.dataset.color = "";
    els.rttLabel.textContent = "";
    clearSubscriptions();
  }

  renderConnLabel();

  document.querySelectorAll("[data-requires-conn]").forEach((el) => {
    el.disabled = !connected;
  });
}


// ============================================================================
// MONITOR
// ============================================================================

export function setMonitorSources(status) {
  els.srcDataDot.classList.toggle("live", !!(status && status.data));
  els.srcSysDot.classList.toggle("live", !!(status && status.sys && status.sys.connected));
  els.srcHttpDot.classList.toggle("live", !!(status && status.http && status.http.configured));
}

const rate = utils.formatRate;
const serverState = utils.serverState;

export function renderMonitorServers(rows, onSelect) {
  els.monServerCount.textContent = `(${rows.length})`;

  if (!rows.length) {
    setEmpty(els.monServerList, "No servers reporting yet");
    return;
  }

  const now = Date.now();
  const table = document.createElement("table");
  table.className = "mon-table";
  table.innerHTML =
    "<thead><tr>" +
    ["Server", "Cluster", "Conns", "Subs", "In/s", "Out/s", "CPU", "Mem"]
      .map((h, i) => `<th${i >= 2 ? ' class="num"' : ""}>${h}</th>`)
      .join("") +
    "</tr></thead>";

  const body = document.createElement("tbody");
  for (const r of rows) {
    const st = serverState(r, now);
    const tip = [r.name, `${r.host} · v${r.version}`, st.text].join("\n");

    const tr = document.createElement("tr");
    tr.dataset.id = r.id;
    if (st.cls === "stale") tr.classList.add("stale");
    tr.innerHTML =
      `<td class="name" title="${utils.escapeHtml(tip)}">` +
      `<span class="mon-dot ${st.cls}" role="img" aria-label="${utils.escapeHtml(st.text)}"></span>` +
      `${utils.escapeHtml(r.name)}</td>` +
      `<td>${utils.escapeHtml(r.cluster || "-")}</td>` +
      `<td class="num">${r.connections}</td>` +
      `<td class="num">${r.subscriptions}</td>` +
      `<td class="num">${rate(r.in_msgs_rate)}</td>` +
      `<td class="num">${rate(r.out_msgs_rate)}</td>` +
      `<td class="num">${r.cpu.toFixed(0)}%</td>` +
      `<td class="num">${utils.formatBytes(r.mem, 0)}</td>`;
    tr.addEventListener("click", () => onSelect(r));
    body.append(tr);
  }
  table.append(body);

  els.monServerList.replaceChildren(table);
}

export function highlightMonitorServer(id) {
  els.monServerList.querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.classList.toggle("active", tr.dataset.id === id);
  });
}

function chip(label, value, hot = false) {
  const el = document.createElement("span");
  el.className = "meta-chip" + (hot ? " hot" : "");
  const k = document.createElement("span");
  k.textContent = `${label} `;
  const v = document.createElement("b");
  v.textContent = value;
  el.append(k, v);
  return el;
}

/** A per-second rate, with its byte rate when there is one. "-" before the second sample. */
function rateChip(label, msgs, bytes) {
  if (msgs == null) return chip(label, "-");
  const b = bytes == null ? "" : ` · ${utils.formatBytes(bytes, 0)}/s`;
  return chip(label, `${rate(msgs)} msg/s${b}`);
}

/**
 * The selected server, from its grid row: who it is and how it is doing, in
 * place of the row's raw JSON. It re-renders on every heartbeat.
 *
 * Routes are left out on purpose. A row counts route *connections*, and with
 * route pooling (three per peer by default since 2.10) a three-node cluster
 * reports 8 - a number that reads as wrong when it is not.
 *
 * @param {object|null} r       the grid row, or null to hide the card
 * @param {() => void} onClear  back to every server
 */
export function renderMonitorServerCard(r, onClear) {
  if (!r) {
    els.monServerCard.hidden = true;
    els.monServerCard.replaceChildren();
    return;
  }

  const st = serverState(r, Date.now());
  // Both ends of uptime are the server's own timestamps, so a skewed local
  // clock cannot distort it.
  const up = utils.formatAge(new Date(r.seen) - new Date(r.start));

  const head = document.createElement("div");
  head.className = "mon-card-head";
  head.innerHTML =
    `<span class="mon-card-name"><span class="mon-dot ${st.cls}" aria-hidden="true"></span>${utils.escapeHtml(r.name)}</span>` +
    `<span class="mon-card-sub" title="${utils.escapeHtml(r.id)}">` +
    utils.escapeHtml([r.cluster, `v${r.version}`, r.host, `up ${up}`].filter(Boolean).join(" · ")) +
    `</span>` +
    `<span class="mon-card-state ${st.cls}">${utils.escapeHtml(st.text)}</span>`;
  const close = document.createElement("button");
  close.className = "sm-btn";
  close.textContent = "×";
  close.title = "Show every server";
  close.addEventListener("click", onClear);
  head.append(close);

  const chips = document.createElement("div");
  chips.className = "svc-meta";
  chips.append(
    chip("conns", r.connections.toLocaleString()),
    chip("subs", r.subscriptions.toLocaleString()),
    chip("slow", r.slow_consumers.toLocaleString(), r.slow_consumers > 0),
    rateChip("in", r.in_msgs_rate, r.in_bytes_rate),
    rateChip("out", r.out_msgs_rate, r.out_bytes_rate),
    chip("cpu", `${r.cpu.toFixed(0)}% of ${r.cores} cores`),
    chip("mem", utils.formatBytes(r.mem, 0)),
    chip("JetStream", r.jetstream ? "on" : "off"),
  );

  els.monServerCard.replaceChildren(head, chips);
  els.monServerCard.hidden = false;
}

// ----------------------------------------------------------------------------
// One line per server above an all-servers answer. Each endpoint gets the few
// fields worth comparing across servers - a different version, a server whose
// health check failed, the one meta leader - which the raw replies below bury
// a screen apart. A cell is a string, or { text, cls } to colour it.
// ----------------------------------------------------------------------------

const num = (v) => (v == null ? "-" : Number(v).toLocaleString());
const yesNo = (v) => (v ? "yes" : "no");

export const ENDPOINT_SUMMARY = {
  varz: {
    cols: ["Version", "Uptime", "Slow", "Auth", "TLS", "JetStream"],
    row: (b) => [
      b.version || "-",
      b.uptime || "-",
      { text: num(b.slow_consumers), cls: b.slow_consumers > 0 ? "hot" : "" },
      yesNo(b.auth_required),
      yesNo(b.tls_required),
      yesNo(b.jetstream && b.jetstream.config),
    ],
  },
  connz: {
    // connz answers one page, 1024 connections by default. Saying how many of
    // the total this answer lists is what stops a page reading as everything.
    cols: ["Connections", "Listed"],
    row: (b) => [
      num(b.total),
      b.num_connections < b.total
        ? { text: `${num(b.num_connections)} of ${num(b.total)}`, cls: "warn" }
        : num(b.num_connections),
    ],
  },
  jsz: {
    cols: ["Streams", "Consumers", "Messages", "Stored", "Meta leader"],
    row: (b) =>
      b.disabled || !b.config
        ? [{ text: "JetStream off", cls: "warn" }, "-", "-", "-", "-"]
        : [
            num(b.streams),
            num(b.consumers),
            num(b.messages),
            utils.formatBytes(b.bytes || 0, 0),
            (b.meta_cluster && b.meta_cluster.leader) || "-",
          ],
  },
  healthz: {
    cols: ["Status", "Detail"],
    row: (b) => [
      { text: b.status || "-", cls: b.status === "ok" ? "good" : "hot" },
      {
        text: b.error || (b.errors || []).map((e) => e.error).filter(Boolean).join("; ") || "",
        cls: "wrap",
      },
    ],
  },
  routez: {
    // Peers, not routes: a pool of route connections goes to each peer, so the
    // connection count alone overstates the cluster.
    cols: ["Peers", "Route connections"],
    row: (b) => [
      num(new Set((b.routes || []).map((r) => r.remote_name || r.remote_id)).size),
      num(b.num_routes),
    ],
  },
  subsz: {
    cols: ["Subscriptions", "Matches", "Cache hit", "Max fanout"],
    row: (b) => [
      num(b.num_subscriptions),
      num(b.num_matches),
      b.cache_hit_rate == null ? "-" : `${(b.cache_hit_rate * 100).toFixed(0)}%`,
      num(b.max_fanout),
    ],
  },
  accountz: {
    cols: ["Accounts", "System account"],
    row: (b) => [num((b.accounts || []).length), b.system_account || "-"],
  },
  leafz: {
    cols: ["Leaf nodes", "Remotes"],
    row: (b) => [
      num(b.leafnodes),
      {
        text: (b.leafs || []).map((l) => l.name || `${l.account}@${l.ip}`).join(", ") || "-",
        cls: "wrap",
      },
    ],
  },
  gatewayz: {
    cols: ["Gateway", "Outbound", "Inbound"],
    row: (b) => [
      b.name || "-",
      num(Object.keys(b.outbound_gateways || {}).length),
      num(Object.keys(b.inbound_gateways || {}).length),
    ],
  },
};

/**
 * @param {{cols: string[], rows: Array<{rowId: string|null, name: string, title: string,
 *          cells: Array<string|{text: string, cls: string}>|null, error: string}>}} summary
 * @param {(rowId: string) => void} onSelect
 */
function summaryTable(summary, onSelect) {
  const table = document.createElement("table");
  table.className = "mon-table mon-summary";
  table.innerHTML =
    "<thead><tr>" +
    ["Server", ...summary.cols].map((h) => `<th>${utils.escapeHtml(h)}</th>`).join("") +
    "</tr></thead>";

  const body = document.createElement("tbody");
  for (const r of summary.rows) {
    const tr = document.createElement("tr");
    let html = `<td class="name" title="${utils.escapeHtml(r.title)}">${utils.escapeHtml(r.name)}</td>`;
    if (r.error || !r.cells) {
      html += `<td class="err" colspan="${summary.cols.length}">${utils.escapeHtml(r.error || "no answer")}</td>`;
    } else {
      html += r.cells
        .map((c) => {
          const cell = typeof c === "object" && c ? c : { text: c, cls: "" };
          return `<td class="${cell.cls || ""}">${utils.escapeHtml(String(cell.text))}</td>`;
        })
        .join("");
    }
    tr.innerHTML = html;
    // A server the grid does not know cannot be selected: there is no row to
    // filter to, and a click that did nothing would look broken.
    if (r.rowId) tr.addEventListener("click", () => onSelect(r.rowId));
    else tr.classList.add("unselectable");
    body.append(tr);
  }
  table.append(body);
  return table;
}

let monScopeKey = "";

/**
 * The server picker beside the endpoint picker. The grid re-renders on every
 * heartbeat, and rebuilding an open <select> under the user would close it, so
 * the options are only rebuilt when the set of servers actually changes.
 */
export function renderMonitorScope(rows, selectedId) {
  const key = rows.map((r) => `${r.id}\u0000${r.name}`).join("\u0001");
  if (key !== monScopeKey) {
    monScopeKey = key;
    const all = new Option("All servers", "");
    const byName = [...rows].sort((a, b) => a.name.localeCompare(b.name));
    els.monEndpointScope.replaceChildren(all, ...byName.map((r) => new Option(r.name, r.id)));
  }
  els.monEndpointScope.value = selectedId || "";
}

/**
 * Draw an endpoint's answers, or the reason there are none.
 *
 * @param {object} view
 * @param {string} [view.empty]   why there is nothing to show; wins over the rest
 * @param {boolean} [view.isError]
 * @param {string} view.meta      the line above: endpoint, scope, source, time
 * @param {Array<{name: string, title: string, body: any, error: string}>} view.answers
 * @param {object} [view.summary]   one line per server, for an all-servers answer
 * @param {(rowId: string) => void} [view.onSelect]  a summary line was clicked
 * @param {boolean} view.keepScroll  the same answer refreshed, so stay put
 */
export function renderMonitorEndpoint(view) {
  els.monEndpointMeta.hidden = !view.meta;
  els.monEndpointMeta.textContent = view.meta || "";

  if (view.empty) {
    setEmpty(els.monDetail, view.empty, view.isError);
    return;
  }

  const top = els.monDetail.scrollTop;
  const single = view.answers.length === 1;
  const parts = [];
  if (view.summary) parts.push(summaryTable(view.summary, view.onSelect));
  for (const a of view.answers) {
    // One server needs no heading: the meta line already names it.
    if (!single) {
      const head = document.createElement("div");
      head.className = "mon-answer-head";
      head.textContent = a.name;
      head.title = a.title;
      parts.push(head);
    }
    if (a.error) {
      const err = document.createElement("div");
      err.className = "mon-answer-err";
      err.textContent = a.error;
      parts.push(err);
    }
    if (a.body != null) {
      const pre = document.createElement("pre");
      pre.className = "mon-json";
      pre.innerHTML = utils.syntaxHighlight(a.body);
      parts.push(pre);
    }
  }
  els.monDetail.replaceChildren(...parts);
  if (view.keepScroll) els.monDetail.scrollTop = top;
}

export function renderJsonInto(el, value) {
  const pre = document.createElement("pre");
  pre.className = "mon-json";
  pre.innerHTML = utils.syntaxHighlight(value);
  el.replaceChildren(pre);
}

let monEventCount = 0;

const EVENT_LABELS = {
  client_connect: "connect",
  client_disconnect: "disconnect",
  auth_error: "auth error",
  shutdown: "shutdown",
  lameduck: "lame duck",
};

/**
 * Who an event is about, from the client block the server puts in connect,
 * disconnect and auth-error events. Kind and transport only show when they
 * are not the ordinary case, so a leaf node or a websocket client stands out.
 */
function eventWho(client) {
  if (!client) return "";
  const parts = [];
  if (client.acc) parts.push(client.acc);
  if (client.user) parts.push(client.user);
  if (client.name) parts.push(`"${client.name}"`);
  if (client.host) parts.push(client.host);
  if (client.kind && client.kind !== "Client") parts.push(client.kind.toLowerCase());
  if (client.client_type && client.client_type !== "nats") parts.push(client.client_type);
  return parts.join(" · ");
}

export function appendMonitorEvent(ev) {
  if (monEventCount === 0) els.monEvents.replaceChildren();

  const data = ev.data && typeof ev.data === "object" ? ev.data : null;
  const who = eventWho(data?.client);
  const reason = data?.reason || "";

  const row = document.createElement("div");
  row.className = "mon-event";
  const when = new Date(ev.at).toLocaleTimeString();
  row.innerHTML =
    `<span class="t">${utils.escapeHtml(when)}</span>` +
    `<span class="k ${ev.kind}">${utils.escapeHtml(EVENT_LABELS[ev.kind] || ev.kind)}</span>` +
    `<span class="s" title="${utils.escapeHtml(ev.server_id || "")}">${utils.escapeHtml(ev.server || "")}</span>` +
    (who || reason
      ? `<span class="d">${utils.escapeHtml(who)}` +
        (reason ? ` <span class="r">— ${utils.escapeHtml(reason)}</span>` : "") +
        `</span>`
      : "");
  row.title = ev.subject;

  // The whole event, on demand. The row only picks out who and why.
  if (data) {
    row.classList.add("expandable");
    row.addEventListener("click", (e) => {
      // Selecting text in the open event is not a request to close it.
      if (e.target.closest(".mon-json") || String(window.getSelection())) return;
      const open = row.querySelector(":scope > .mon-json");
      if (open) {
        open.remove();
        return;
      }
      const pre = document.createElement("pre");
      pre.className = "mon-json";
      pre.innerHTML = utils.syntaxHighlight(data);
      row.append(pre);
    });
  }

  els.monEvents.prepend(row);
  monEventCount++;
  els.monEventCount.textContent = monEventCount;

  // The feed is a tail, not a log: a busy cluster's connect/disconnect churn
  // would grow the DOM without bound.
  while (els.monEvents.childElementCount > 300) els.monEvents.lastElementChild.remove();

  if (els.monEventFilter.value) filterList(els.monEventFilter, els.monEvents, ".mon-event");
}

export function clearMonitorEvents() {
  monEventCount = 0;
  els.monEventCount.textContent = "0";
  setEmpty(els.monEvents, "Cluster events appear here while the system account connection is up");
}

export function setRtt(ms) {
  els.rttLabel.textContent = `${ms}ms`;
}
