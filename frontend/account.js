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
  return { all: !allow.length || allow.includes(">"), allow, deny: p?.deny || [] };
}

/** What the servers count for the account, added up. */
export function accountTotals(statz) {
  // Not num_subscriptions: it counts the server's own as well
  // or leafnodes: both ends of a link count it
  const sum = { conns: 0, slow: 0 };
  for (const reply of statz || []) {
    for (const a of reply.data?.account_statz || []) {
      sum.conns += a.conns || 0;
      sum.slow += a.slow_consumers || 0;
    }
  }
  return sum;
}

/** What to call a connection: { text, unnamed }. Giving a name is optional. */
export function connectionName(c) {
  const name = c.name || c.mqtt_client;
  if (name) return { text: name, unnamed: false };
  const who = connectionLogin(c) || (c.lang ? `${c.lang} ${c.version || ""}`.trim() : `connection ${c.cid}`);
  return { text: `unnamed, ${who}`, unnamed: true };
}

/** The user it logged in as, or "". */
function connectionLogin(c) {
  // With a JWT the user is a public key, and the JWT has the name
  try {
    const claims = c.jwt.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
    const { name } = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(claims), (b) => b.charCodeAt(0))));
    if (name) return name;
  } catch { /* no JWT, or one the server will not show */ }
  const user = c.authorized_user || "";
  return user === "[REDACTED]" ? "" : user; // a token
}

/** "1d2h26m25s" from the server as "1d 2h". */
const shortUptime = (s) => (s || "-").match(/\d+[a-z]+/g)?.slice(0, 2).join(" ") || "-";

/**
 * The clients, busiest first, the leaf node links apart, and how many clients
 * there are, which can be more than the servers sent.
 */
export function accountConnections(view) {
  const clients = [];
  const ends = [];
  let total = 0;
  for (const reply of view.connz || []) {
    total += reply.data?.total || 0;
    for (const c of reply.data?.connections || []) {
      const server = reply.server?.name || reply.data.server_id;
      const ours = reply.data.server_id === view.server_id && c.cid === view.client_id;
      (c.kind === "Leafnode" ? ends : clients).push({ ...c, server, ours });
    }
  }
  clients.sort((a, b) => b.ours - a.ours || (b.in_msgs + b.out_msgs) - (a.in_msgs + a.out_msgs) || a.cid - b.cid);

  // Both ends of a link can answer. The end that accepted it knows the other
  // server's name; the end that dialled out has no name for it. So a dialled
  // one is left out when its own server is among the accepted.
  const links = ends.filter((e) => e.name);
  const accepted = links.map((l) => l.name);
  for (const e of ends.filter((e) => !e.name)) {
    const i = accepted.indexOf(e.server);
    if (i >= 0) accepted.splice(i, 1);
    else links.push(e);
  }
  links.sort((a, b) => (a.name || a.ip).localeCompare(b.name || b.ip));
  return {
    clients,
    links,
    total: Math.max(total - ends.length, clients.length),
    partial: total > clients.length + ends.length,
    servers: (view.connz || []).length,
  };
}

const COLUMNS = [
  { key: "name", label: "Name", of: (c) => { const n = connectionName(c); return (n.unnamed ? "\uffff" : "") + n.text.toLowerCase(); } },
  { key: "address", label: "Address", of: (c) => `${c.ip}:${c.port}` },
  { key: "subs", label: "Subs", num: true, of: (c) => c.subscriptions || 0 },
  { key: "published", label: "Published", num: true, of: (c) => c.in_msgs || 0 },
  { key: "delivered", label: "Delivered", num: true, of: (c) => c.out_msgs || 0 },
  { key: "waiting", label: "Waiting", num: true, of: (c) => c.pending_bytes || 0 },
  { key: "up", label: "Up for", num: true, of: (c) => -Date.parse(c.start) || 0 },
  { key: "server", label: "Server", of: (c) => c.server },
];

/** Sorted by a column, or as they are for no sort. */
export function sortConnections(list, sort) {
  const col = COLUMNS.find((c) => c.key === sort?.key);
  if (!col) return list;
  const dir = sort.desc ? -1 : 1;
  const compare = (a, b) => (col.num ? a - b : a.localeCompare(b, undefined, { numeric: true }));
  return [...list].sort((a, b) => dir * compare(col.of(a), col.of(b)) || a.cid - b.cid);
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

let connSort = null; // { key, desc }, kept while the view is asked for again

function connectionRow(c, servers) {
  const { text, unnamed } = connectionName(c);
  const name = el("td", "name", unnamed ? el("span", "acct-unnamed", text) : text);
  const login = connectionLogin(c);
  name.title = [text, login && `User ${login}`, c.lang && `${c.lang} ${c.version || ""}`, `Connection ${c.cid}`].filter(Boolean).join("\n");
  if (c.ours) name.append(" ", el("span", "badge badge-sub", "This app"));
  const up = el("td", "num", shortUptime(c.uptime));
  up.title = c.uptime || "";
  const address = el("td", "", `${c.ip}:${c.port}`);
  const via = { websocket: "WebSocket", mqtt: "MQTT" }[c.type];
  if (via) address.append(" ", el("span", "acct-unnamed", via));
  return el("tr", "", name, address,
    el("td", "num", count(c.subscriptions || 0)), el("td", "num", count(c.in_msgs || 0)),
    el("td", "num", count(c.out_msgs || 0)), el("td", "num", utils.formatBytes(c.pending_bytes || 0)),
    up, ...(servers > 1 ? [el("td", "", c.server)] : []));
}

/** The table of clients. A click on a column sorts by it, and again turns it round. */
function connectionTable(clients, servers) {
  const columns = COLUMNS.filter((c) => c.key !== "server" || servers > 1);
  const body = el("tbody");
  const heads = columns.map((col) => {
    const button = el("button", "", col.label);
    button.type = "button";
    button.addEventListener("click", () => {
      // The largest number first, the first name first
      connSort = { key: col.key, desc: connSort?.key === col.key ? !connSort.desc : !!col.num };
      fill();
    });
    return el("th", col.num ? "num" : "", button);
  });
  const fill = () => {
    columns.forEach((col, i) => {
      if (connSort?.key === col.key) heads[i].setAttribute("aria-sort", connSort.desc ? "descending" : "ascending");
      else heads[i].removeAttribute("aria-sort");
    });
    body.replaceChildren(...sortConnections(clients, connSort).slice(0, MAX_CONNECTIONS).map((c) => connectionRow(c, servers)));
  };
  fill();
  return el("table", "mon-table acct-table", el("thead", "", el("tr", "", ...heads)), body);
}

function drawLink(l) {
  return el("li", "", `${l.server} \u2194 ${l.name || `${l.ip}:${l.port}`}`,
    el("span", "acct-label", ` \u00b7 up ${shortUptime(l.uptime)} \u00b7 ${count(l.in_msgs || 0)} in, ${count(l.out_msgs || 0)} out`));
}

function drawConnections(view) {
  const t = accountTotals(view.statz);
  const slow = t.slow
    ? [el("p", "acct-text bad", `${plural(t.slow, "slow consumer")}: clients that fell behind, so the server dropped their messages or cut them off`)]
    : [];
  const title = "Connections in this account";
  if (view.connz_error) {
    return [section(title, ...(view.statz_error ? [] : [el("p", "acct-text", plural(t.conns, "connection"))]), ...slow,
      el("p", "acct-text", `The server did not list them: ${view.connz_error}`))];
  }

  const { clients, links, total, partial, servers } = accountConnections(view);
  const shown = Math.min(clients.length, MAX_CONNECTIONS);
  return [
    section(title, el("p", "acct-text", plural(total, "connection")), ...slow,
      el("div", "acct-scroll", connectionTable(clients, servers)),
      ...(clients.some((c) => c.type === "websocket") ? [el("p", "muted-xs",
        "A WebSocket client that comes through a proxy has the proxy\u2019s address here. The server does not report the client\u2019s own.")] : []),
      ...(total > shown ? [el("p", "muted-xs", `Showing ${count(shown)} of ${count(total)}.` +
        (partial ? " The servers did not send them all, so sorting covers only those they did." : ""))] : [])),
    ...(links.length ? [section("Leaf node links", el("ul", "acct-links", ...links.map(drawLink)))] : []),
  ];
}

/** Fill the box. `raw` draws the whole answer, for what this leaves out. */
export function renderAccount(box, view, raw) {
  const open = box.querySelector(".acct-raw")?.open;
  const top = box.scrollTop;
  const pre = el("div");
  raw(pre, view);
  const details = el("details", "acct-raw", el("summary", "", "Everything the server answered"), pre);
  details.open = !!open;
  box.replaceChildren(el("div", "acct", drawJetStream(view), drawLogin(view), ...drawConnections(view), details));
  box.scrollTop = top;
}
