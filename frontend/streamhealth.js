// ============================================================================
// STREAM HEALTH
// ============================================================================
// Which servers hold a stream, whether their copies are current, and how far
// behind a mirror or a source is. streamHealth() is the model and touches no
// DOM. Ages come from the server as lengths of time, so our clock is not in it.

import * as utils from "./utils.js";

// A connected mirror hears from its origin about once a second, and the server
// itself starts again after 10 seconds of silence.
const SILENT_MS = 30_000;

const count = (n) => n.toLocaleString();
const ms = (nanos) => nanos / 1e6;

function copies(info) {
  const c = info.cluster;
  if (!c?.name) return null; // not in a cluster, so there is nothing to say
  const list = [];
  if (c.leader) {
    const led = c.leader_since ? Date.parse(info.ts) - Date.parse(c.leader_since) : -1;
    list.push({ server: c.leader, role: c.replicas?.length ? "Leader" : "Only copy", ok: true, text: led >= 0 ? `for ${utils.formatAge(led)}` : "" });
  }
  for (const r of c.replicas || []) {
    const quiet = r.active > 0 ? `, last heard from ${utils.formatAge(ms(r.active))} ago` : "";
    list.push({
      server: r.name, role: "Replica", ok: !!r.current && !r.offline,
      text: r.offline ? `Offline${quiet}`
        : r.current ? "Up to date"
        : r.lag ? `${count(r.lag)} operation${r.lag === 1 ? "" : "s"} behind${quiet}`
        : `Out of date${quiet}`,
    });
  }
  return list.sort((a, b) => (a.role === b.role ? a.server.localeCompare(b.server) : a.role === "Replica" ? 1 : -1));
}

function origin(s, kind) {
  const heard = ms(s.active);
  const behind = s.lag ? `${count(s.lag)} message${s.lag === 1 ? "" : "s"} behind` : "";
  const from = [s.filter_subject, s.external?.api && `through ${s.external.api}`].filter(Boolean).join(", ");
  const row = { name: s.name, kind, from, ok: false };
  if (s.error) return { ...row, text: s.error.description || "It reports an error" };
  if (s.active < 0) return { ...row, text: "Never heard from. Check that it exists and is available." };
  if (heard > SILENT_MS) {
    return { ...row, text: `Not heard from for ${utils.formatAge(heard)}${behind ? `. It was ${behind} then` : ""}` };
  }
  return { ...row, ok: true, text: behind || "Up to date" };
}

/**
 * { copies, origins, summary, level, short }. `level` is "bad" when the stream
 * cannot work, "warn" when something needs a look and "" when nothing does.
 * `short` is the problem in a few words, for the list.
 */
export function streamHealth(info) {
  const held = copies(info);
  const origins = [
    ...(info.mirror ? [origin(info.mirror, "Mirror of")] : []),
    ...(info.sources || []).map((s) => origin(s, "Copies from")),
  ];
  const out = { copies: held, origins, summary: "", level: "", short: "" };

  const silent = origins.filter((o) => !o.ok);
  if (silent.length) {
    out.level = "warn";
    out.short = `Nothing arriving from ${silent[0].name}${silent.length > 1 ? ` and ${silent.length - 1} more` : ""}`;
  }
  if (!held) return out;

  const good = held.filter((c) => c.ok).length;
  const total = held.length;
  const majority = Math.floor(total / 2) + 1;
  if (!info.cluster.leader) {
    out.level = "bad";
    out.short = "No leader";
    out.summary = "It has no leader, so it cannot store or deliver messages now.";
  } else if (good < total) {
    out.level = good < majority ? "bad" : "warn";
    out.short = `${total - good} of ${total} copies not up to date`;
    out.summary = `${out.short}. ` + (good < majority ? "That is too many, and it may not accept messages."
      : good === majority ? "It still works, but not if one more fails." : "It still works.");
  } else if (total === 1) {
    out.summary = "While this server is down, the stream is unavailable.";
  } else {
    out.summary = `All ${total} copies are up to date.`;
  }
  return out;
}

const el = (tag, className, ...content) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...content);
  return e;
};

/** Fill the box under the overview. Empty when there is nothing to say. */
export function renderStreamHealth(box, info) {
  const h = streamHealth(info);
  const row = (ok, name, about, text) =>
    el("li", ok ? "" : "off", el("b", "", name), el("span", "health-role", about), el("span", "health-text", text));
  const parts = [];
  if (h.copies) {
    parts.push(el("h4", "", "Copies"), el("p", h.level === "bad" ? "bad" : "", h.summary),
      el("ul", "", ...h.copies.map((c) => row(c.ok, c.server, c.role, c.text))));
  }
  if (h.origins.length) {
    parts.push(el("h4", "", info.mirror ? "Mirror" : "Sources"),
      el("ul", "", ...h.origins.map((o) => row(o.ok, o.name, [o.kind, o.from].filter(Boolean).join(" · "), o.text))));
  }
  box.replaceChildren(...parts);
}

/** For a stream that stopped answering while it was on screen. */
export function renderStreamSilent(box, message) {
  box.replaceChildren(el("h4", "", "Copies"),
    el("p", "bad", `The stream is not answering, so the numbers above are old. ${/deadline|timeout/.test(message) ? "Too few of the servers that hold it may be up." : message}`));
}
