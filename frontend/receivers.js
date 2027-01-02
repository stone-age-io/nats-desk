// ============================================================================
// WHO GETS THIS?
// ============================================================================
// Who a message on one subject would reach: subscribers, streams, and those
// streams' consumers. summarize() is the model and touches no DOM.

const MAX_ROWS = 100;

const count = (n) => n.toLocaleString();
const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

/** Interest retention keeps a message only while some consumer wants it. */
const drops = (s) => s.retention === "interest" && !s.consumers.length && !s.consumers_error && !s.unavailable.length;

/**
 * The answer in groups, and in a sentence or two. An answer with a part
 * missing never says that nobody gets it.
 */
export function summarize(r) {
  const direct = r.subscribers.filter((s) => !s.queue);
  const queues = new Map();
  for (const s of r.subscribers) {
    if (s.queue) queues.set(s.queue, [...(queues.get(s.queue) || []), s]);
  }
  const keeps = r.streams.filter((s) => !drops(s));

  const lines = [];
  if (direct.length) lines.push(`${plural(direct.length, "subscription")} ${direct.length === 1 ? "gets" : "each get"} a copy.`);
  if (queues.size) lines.push(`One member of ${queues.size === 1 ? "a queue group" : `each of ${count(queues.size)} queue groups`} gets it.`);
  if (keeps.length) lines.push(`${keeps.map((s) => s.name).join(" and ")} ${keeps.length === 1 ? "stores" : "store"} it.`);
  if (r.unavailable.length) {
    lines.push(`${r.unavailable.map((s) => s.name).join(" and ")} should store it, but ${r.unavailable.length === 1 ? "is" : "are"} unavailable and cannot now.`);
  }
  if (!lines.length) {
    if (r.subscribers_error || r.streams_error) lines.push("Nobody found, but not everything could be checked.");
    else if (r.leaf_links.length) lines.push("Nobody on this side, but something across a leaf node link wants it.");
    else if (r.subject.startsWith("$")) lines.push("Nobody found, but the server answers many subjects that begin with $ itself.");
    else if (r.streams.length) lines.push("Nobody is subscribed, and the stream would not keep it. A message sent now would be lost.");
    else lines.push("Nobody is subscribed and no stream stores it. A message sent now would be lost.");
  }
  return { direct, queues: [...queues], text: lines.join(" ") };
}

const el = (tag, className, ...content) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...content);
  return e;
};

function rows(list, draw) {
  const ul = el("ul", "recv-list", ...list.slice(0, MAX_ROWS).map(draw));
  if (list.length > MAX_ROWS) ul.append(el("li", "recv-note", `and ${count(list.length - MAX_ROWS)} more`));
  return ul;
}

/** The answer, as an element. */
export function drawReceivers(r) {
  const { direct, queues, text } = summarize(r);
  const servers = new Set(r.subscribers.map((s) => s.server)).size > 1;
  const note = (s) => el("p", "recv-note", s);

  const subscriber = (s) => el("li", "",
    el("span", "recv-name", s.client || `${s.address} (no name)`, ...(s.ours ? [" ", el("span", "badge badge-sub", "This app")] : [])),
    el("code", "", s.pattern), ...(servers ? [el("span", "recv-note", `on ${s.server}`)] : []));
  const consumer = (c) => el("li", "",
    el("span", "recv-name", c.name),
    ...(c.filters || []).map((f) => el("code", "", f)),
    ...(c.paused ? [el("span", "recv-note", "paused, so it gets it later")] : []));

  const out = el("div", "recv", el("p", "recv-answer", text), el("h4", "", "Subscribers"));
  if (r.subscribers_error) out.append(note(`Could not check: ${r.subscribers_error}`));
  else if (!r.subscribers.length) out.append(note("None"));
  if (direct.length) out.append(rows(direct, subscriber));
  for (const [name, members] of queues) {
    out.append(el("p", "", "Queue group ", el("b", "", name), members.length === 1 ? ", with one member" : `: one of these ${count(members.length)} gets it`), rows(members, subscriber));
  }
  if (r.more) out.append(note("A server had more connections than it lists at once, so some are missing."));

  out.append(el("h4", "", "Streams"));
  if (r.streams_error) out.append(note(`Could not check: ${r.streams_error}`));
  else if (!r.streams.length && !r.unavailable.length) out.append(note("None"));
  for (const s of r.unavailable) {
    out.append(el("p", "", el("b", "", s.name), ", which is unavailable"), note(s.reason || "Too few of the servers that hold it are up."));
  }
  for (const s of r.streams) {
    out.append(el("p", "", el("b", "", s.name), ...(s.stored_as ? [" stores it as ", el("code", "", s.stored_as)] : []),
      s.consumers.length ? `, for ${plural(s.consumers.length, "consumer")}` : ""));
    if (s.consumers_error) out.append(note(`Could not check its consumers: ${s.consumers_error}`));
    else if (drops(s)) out.append(note("It keeps a message only while a consumer wants it, and none wants this one, so it would be dropped."));
    else if (!s.consumers.length && !s.unavailable.length) out.append(note("No consumer would be given it."));
    if (s.consumers.length) out.append(rows(s.consumers, consumer));
    if (s.unavailable.length) {
      out.append(note(`Unavailable, so it is not known whether they would get it: ${s.unavailable.map((c) => c.name).join(", ")}`));
    }
  }

  if (r.leaf_links.length) {
    out.append(el("h4", "", "Leaf nodes"),
      note(`It also crosses the link ${r.leaf_links.map((l) => `${l.server} ↔ ${l.peer}`).join(", ")}. Subscribers over there are listed above only if that side answered, and its streams are not listed.`));
  }
  out.append(note("This is how things are now, and nothing was sent. Other accounts that import this subject are not listed."));
  return out;
}
