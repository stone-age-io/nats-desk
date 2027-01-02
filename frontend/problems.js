// ============================================================================
// FAILED MESSAGES
// ============================================================================
// Messages a consumer gave up on. The first half is the model and touches no
// DOM, so it can be loaded and checked in Node.

/** What the server reports, and the subject it reports it on. */
export const KINDS = {
  max_deliver: {
    label: "Out of deliveries",
    about: "running out of deliveries",
    subject: "$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>",
  },
  terminated: {
    label: "Rejected",
    about: "being rejected",
    subject: "$JS.EVENT.ADVISORY.CONSUMER.MSG_TERMINATED.>",
  },
};

/** One list of every failure, newest first. A stored one was often seen live too. */
export function mergeProblems(live, stores) {
  const byId = new Map();
  for (const p of [...(live || []), ...(stores || []).flatMap((s) => s.problems)]) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => new Date(b.time) - new Date(a.time) || b.seq - a.seq);
}

export const consumerKey = (p) => JSON.stringify([p.stream, p.consumer]);

/** Failures per consumer, the one that failed most recently first. */
export function groupProblems(problems) {
  const groups = new Map();
  for (const p of problems) {
    const key = consumerKey(p);
    if (!groups.has(key)) groups.set(key, { key, stream: p.stream, consumer: p.consumer, last: p.time, count: 0 });
    groups.get(key).count++;
  }
  return [...groups.values()];
}

/** The kinds that no stream captures, so that are lost once this connection ends. */
export function uncaptured(stores) {
  const taken = new Set((stores || []).flatMap((s) => s.subjects));
  return Object.keys(KINDS).filter((k) => !taken.has(KINDS[k].subject));
}

/** What happened, in a sentence. */
export function explain(p) {
  const times = p.deliveries === 1 ? "once" : `${p.deliveries.toLocaleString()} times`;
  if (p.kind === "terminated") {
    return `${p.consumer} rejected this message and told the server to stop delivering it` +
      (p.reason ? `: ${p.reason}` : ". It gave no reason.");
  }
  return `Delivered to ${p.consumer} ${times} and never acknowledged, which is its limit. ` +
    "The server will not deliver it to this consumer again.";
}

// ============================================================================
// DRAWING
// ============================================================================

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
};

const plural = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

/** Where the list comes from, and what it therefore cannot show. */
export function renderSources(box, data, onKeep) {
  box.replaceChildren();
  const line = (text, bad) => box.append(el("div", bad ? "bad" : "", text));

  if (data.watch_err) line(`Not watching for new ones: ${data.watch_err}`, true);
  else {
    line(`Watching since ${new Date(data.since).toLocaleTimeString()}`);
    if (data.seen > data.live.length) line(`${plural(data.seen, "failure")} since then, only the newest ${data.live.length} are kept`, true);
  }
  if (data.store_err) return line(data.store_err, true);

  for (const s of data.stores || []) {
    if (s.err) line(`Could not read ${s.stream}: ${s.err}`, true);
    else {
      line(`Earlier ones from ${s.stream}` +
        (s.more ? `, the newest ${s.problems.length}` : "") +
        (s.partial ? ". It keeps those of some consumers only" : ""));
    }
  }
  const lost = uncaptured(data.stores);
  if (!lost.length) return;
  line(`No stream records messages ${lost.map((k) => KINDS[k].about).join(" or ")}, so earlier ones cannot be shown.`);
  const keep = el("button", "sm-btn", "Record failures…");
  keep.title = "Create a stream that stores the server's reports of them";
  keep.addEventListener("click", () => onKeep(lost.map((k) => KINDS[k].subject)));
  box.append(keep);
}

/**
 * The consumers whose failures can never be in the list. Not being told of
 * them, the reader would take an empty list to mean that nothing is failing.
 */
export function renderEndless(box, list, onPick) {
  box.hidden = !list.length;
  if (!list.length) return;
  const retrying = list.filter((c) => c.retrying).length;
  const head = el("summary", retrying ? "bad" : "",
    `${plural(list.length, "consumer")} with no delivery limit` + (retrying ? `, ${retrying} retrying now` : ""));
  box.replaceChildren(
    head,
    el("div", "", "A message they keep failing is delivered for ever and never listed here. Set Max deliveries to change that."),
    ...list.map((c) => {
      const b = el("button", "prob-endless-row", `${c.stream} › ${c.consumer}`);
      b.title = "Open in Streams";
      if (c.retrying) b.append(" ", el("span", "bad", `${c.retrying.toLocaleString()} retrying`));
      b.addEventListener("click", () => onPick(c.stream));
      return b;
    }),
  );
}

export function renderGroups(box, groups, total, current, onPick) {
  const row = (key, name, meta) => {
    const r = el("div", "list-row svc-row" + (key === current ? " active" : ""));
    r.title = name;
    r.append(el("span", "svc-name", name), el("span", "svc-sub", meta));
    r.addEventListener("click", () => onPick(key));
    return r;
  };
  box.replaceChildren(
    row("", "All consumers", plural(total, "message")),
    ...groups.map((g) => row(g.key, g.consumer, `${plural(g.count, "message")} · ${g.stream}`)),
  );
}

export function renderProblemRows(box, problems, { selected, oneConsumer, sent }, onPick) {
  const table = el("table", "mon-table");
  const head = el("tr");
  const columns = ["When", "What", "Message", "Tries", ...(oneConsumer ? [] : ["Consumer"])];
  columns.forEach((c) => head.append(el("th", "", c)));
  const body = el("tbody");
  for (const p of problems) {
    const tr = el("tr", p.id === selected ? "active" : "");
    tr.tabIndex = 0;
    tr.dataset.id = p.id;
    const when = new Date(p.time);
    const today = when.toDateString() === new Date().toDateString();
    const time = el("td", "", today ? when.toLocaleTimeString() : when.toLocaleString());
    time.title = when.toLocaleString();
    const what = el("td");
    what.append(el("span", `badge ${p.kind === "terminated" ? "badge-err" : "badge-hdr"}`, KINDS[p.kind].label));
    if (sent.has(p.id)) what.append(" ", el("span", "badge badge-sub", "Sent"));
    tr.append(time, what, el("td", "subj", `${p.stream} #${p.seq}`));
    tr.append(el("td", "num", p.deliveries.toLocaleString()));
    if (!oneConsumer) {
      const name = el("td", "subj grow", p.consumer);
      name.title = p.consumer;
      tr.append(name);
    }
    tr.addEventListener("click", () => onPick(p));
    tr.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      onPick(p);
    });
    body.append(tr);
  }
  const thead = el("thead");
  thead.append(head);
  table.append(thead, body);

  const top = box.scrollTop;
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  box.replaceChildren(table);
  box.scrollTop = top;
  if (focused) box.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}
