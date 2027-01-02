// ============================================================================
// ACCOUNT VIEW
// ============================================================================
// What this login is, what it may do, and how much of its account's JetStream
// allowance is used. The first half is the model and touches no DOM, so it can
// be loaded and checked in Node.

import * as utils from "./utils.js";

// Connections drawn at once. An account can have thousands.
const MAX_CONNECTIONS = 200;

const count = (n) => n.toLocaleString();
const plural = (n, one) => `${count(n)} ${one}${n === 1 ? "" : "s"}`;

/**
 * One allowance, as { label, text, parts, state, note }. `parts` are the
 * shares of the limit to draw, used and then reserved beyond that, or null
 * when there is no limit to draw against.
 *
 * The server checks what is used and what is reserved apart, each against the
 * whole limit, so either can be what runs out.
 */
function allowance(label, used, limit, { reserved = 0, bytes = false } = {}) {
  const show = bytes ? utils.formatBytes : count;
  const row = { label, text: show(used), parts: null, state: "", note: "" };
  const held = reserved ? `${show(reserved)} reserved` : "";

  // For bytes 0 means none and negative means no limit. For counts, both mean
  // no limit.
  if (bytes ? limit < 0 : limit <= 0) {
    row.text += held ? `, ${held}, no limit` : ", no limit";
    return row;
  }
  if (limit === 0) {
    row.text = "Not allowed";
    return row;
  }

  row.text += ` of ${show(limit)}` + (held ? `, ${held}` : "");
  const share = (n) => Math.min(n / limit, 1);
  row.parts = [share(used), Math.max(0, share(reserved) - share(used))];
  if (used >= limit) {
    row.state = "full";
    row.note = bytes ? "Full: streams of this kind cannot store more." : "No more can be created.";
  } else if (reserved >= limit) {
    row.state = "full";
    row.note = "All of it is reserved, so no new stream of this kind can be created.";
  } else if (Math.max(used, reserved) >= limit * 0.8) {
    row.state = "near";
    row.note = used >= limit * 0.8 ? "Nearly full." : "Nearly all of it is reserved.";
  }
  return row;
}

/**
 * The allowances, in groups: one for the account or, where its limits depend
 * on the number of replicas, one for each.
 */
export function jetStreamGroups(js) {
  const tiers = Object.entries(js.tiers || {}).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  const group = (title, t) => {
    const l = t.limits || {};
    const notes = [];
    if (l.max_bytes_required) notes.push("Every stream must be given a maximum size.");
    if (l.storage_max_stream_bytes > 0) notes.push(`One file stream can be ${utils.formatBytes(l.storage_max_stream_bytes)} at most.`);
    if (l.memory_max_stream_bytes > 0) notes.push(`One memory stream can be ${utils.formatBytes(l.memory_max_stream_bytes)} at most.`);
    if (l.max_ack_pending > 0) notes.push(`A consumer can have ${plural(l.max_ack_pending, "unacknowledged message")} at most.`);
    return {
      title,
      notes,
      rows: [
        allowance("File storage", t.storage || 0, l.max_storage ?? -1, { reserved: t.reserved_storage, bytes: true }),
        allowance("Memory storage", t.memory || 0, l.max_memory ?? -1, { reserved: t.reserved_memory, bytes: true }),
        allowance("Streams", t.streams || 0, l.max_streams ?? -1),
        allowance("Consumers", t.consumers || 0, l.max_consumers ?? -1),
      ],
    };
  };
  if (!tiers.length) return [group("", js)];
  return tiers.map(([name, t]) => {
    const n = /^R(\d+)$/.exec(name)?.[1];
    return group(n ? `Streams with ${plural(Number(n), "replica")}` : name, t);
  });
}

/** Permissions in one direction, as { all, allow, deny }. */
export function permission(p) {
  const allow = p?.allow || [];
  return { all: !allow.length, allow, deny: p?.deny || [] };
}

/** Every server's share of the account, added up. */
export function accountTotals(statz) {
  // Not num_subscriptions: it counts the server's own as well
  const sum = { conns: 0, leafnodes: 0, slow: 0 };
  for (const reply of statz || []) {
    for (const a of reply.data?.account_statz || []) {
      sum.conns += a.conns || 0;
      sum.leafnodes += a.leafnodes || 0;
      sum.slow += a.slow_consumers || 0;
    }
  }
  return sum;
}

/** The connections, busiest first, and how many there are beyond those sent. */
export function accountConnections(view) {
  const list = [];
  let total = 0;
  for (const reply of view.connz || []) {
    total += reply.data?.total || 0;
    for (const c of reply.data?.connections || []) {
      const server = reply.server?.name || reply.data.server_id;
      list.push({ ...c, server, ours: reply.data.server_id === view.server_id && c.cid === view.client_id });
    }
  }
  list.sort((a, b) => b.ours - a.ours || (b.in_msgs + b.out_msgs) - (a.in_msgs + a.out_msgs) || a.cid - b.cid);
  return { list, total: Math.max(total, list.length), servers: (view.connz || []).length };
}

// ============================================================================
// DRAWING
// ============================================================================

const el = (tag, className, ...content) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...content);
  return e;
};

const section = (title, ...content) => el("section", "acct-section", el("h3", "", title), ...content);

function drawAllowance(r) {
  const row = el("div", `acct-row ${r.state}`, el("span", "acct-label", r.label), el("span", "acct-text", r.text));
  if (r.parts) {
    const bar = el("div", "acct-bar", ...["used", "reserved"].map((cls, i) => {
      const part = el("i", cls);
      part.style.width = `${r.parts[i] * 100}%`;
      return part;
    }));
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `${r.label}: ${r.text}`);
    bar.title = r.text;
    row.append(bar);
  }
  if (r.note) row.append(el("div", "acct-note", r.note));
  return row;
}

function drawJetStream(view) {
  if (view.jetstream_error) return section("JetStream", el("p", "acct-text", view.jetstream_error));
  const groups = jetStreamGroups(view.jetstream);
  const reserved = groups.some((g) => g.rows.some((r) => r.parts?.[1]));
  return section("JetStream",
    ...groups.flatMap((g) => [
      ...(g.title ? [el("h4", "", g.title)] : []),
      el("div", "acct-rows", ...g.rows.map(drawAllowance)),
      ...g.notes.map((n) => el("p", "muted-xs", n)),
    ]),
    ...(reserved ? [el("p", "muted-xs", el("i", "acct-key used"), "Used ", el("i", "acct-key reserved"),
      "Reserved: a stream with a maximum size claims all of it when it is made, full or not.")] : []),
  );
}

function drawLogin(view) {
  if (view.user_error) return section("This login", el("p", "acct-text", `The server did not say: ${view.user_error}`));
  const u = view.user?.data || {};
  const line = (label, ...value) => el("div", "acct-line", el("span", "acct-label", label), el("span", "acct-value", ...value));
  const rules = (label, p) => {
    const { all, allow, deny } = permission(p);
    const codes = (list) => list.flatMap((s) => [el("code", "", s), " "]);
    return line(label,
      ...(all ? [deny.length ? "Everything except " : "Everything"] : codes(allow)),
      ...(deny.length ? [...(all ? [] : [el("span", "acct-not", "but not ")]), ...codes(deny)] : []));
  };
  const name = u.user_name || u.user;
  const answers = u.permissions?.responses;
  return section("This login",
    line("User", name || "No user: this server does not ask for a login"),
    line("Account", u.account_name || u.account || "-"),
    ...(u.expires > 0 ? [line("Expires in", utils.formatAge(u.expires / 1e6))] : []),
    rules("May publish", u.permissions?.publish),
    rules("May subscribe", u.permissions?.subscribe),
    ...(answers ? [line("Replies", "May also answer the requests it receives")] : []),
  );
}

function drawConnections(view) {
  const t = accountTotals(view.statz);
  const facts = view.statz_error ? [] : [
    plural(t.conns, "connection"),
    ...(t.leafnodes ? [plural(t.leafnodes, "leaf node")] : []),
  ];
  const head = [
    ...(facts.length ? [el("p", "acct-text", facts.join(" · "))] : []),
    ...(t.slow ? [el("p", "acct-text bad", `${plural(t.slow, "slow consumer")}: clients that fell behind, so the server dropped their messages or cut them off`)] : []),
  ];
  if (view.connz_error) {
    return section("Connections in this account", ...head, el("p", "acct-text", `The server did not list them: ${view.connz_error}`));
  }

  const { list, total, servers } = accountConnections(view);
  const columns = ["Name", "Address", "Subs", "Published", "Delivered", "Waiting", "Up for", ...(servers > 1 ? ["Server"] : [])];
  const body = list.slice(0, MAX_CONNECTIONS).map((c) => {
    const name = el("td", "name", c.name || c.mqtt_client || `#${c.cid}`);
    name.title = [c.name, c.lang && `${c.lang} ${c.version || ""}`, `connection ${c.cid}`].filter(Boolean).join("\n");
    if (c.ours) name.append(" ", el("span", "badge badge-sub", "This app"));
    return el("tr", "", name, el("td", "", `${c.ip}:${c.port}`),
      el("td", "num", count(c.subscriptions || 0)), el("td", "num", count(c.in_msgs || 0)),
      el("td", "num", count(c.out_msgs || 0)), el("td", "num", utils.formatBytes(c.pending_bytes || 0)),
      el("td", "", c.uptime || "-"), ...(servers > 1 ? [el("td", "", c.server)] : []));
  });
  const table = el("table", "mon-table acct-table",
    el("thead", "", el("tr", "", ...columns.map((c) => el("th", "", c)))), el("tbody", "", ...body));
  return section("Connections in this account", ...head, el("div", "acct-scroll", table),
    ...(total > body.length ? [el("p", "muted-xs", `${count(body.length)} of ${count(total)}, the busiest of those the server sent`)] : []));
}

/** Fill the box. `raw` draws the whole answer, for what this leaves out. */
export function renderAccount(box, view, raw) {
  const open = box.querySelector(".acct-raw")?.open;
  const top = box.scrollTop;
  const pre = el("div");
  raw(pre, view);
  const details = el("details", "acct-raw", el("summary", "", "Everything the server answered"), pre);
  details.open = !!open;
  box.replaceChildren(el("div", "acct", drawJetStream(view), drawLogin(view), drawConnections(view), details));
  box.scrollTop = top;
}
