// ============================================================================
// SUBJECT TREE
// ============================================================================
// Dotted names with a count each, as a collapsible tree. The first half is the
// model and touches no DOM, so it can be loaded and checked in Node.

// Rows drawn at once under one branch. A device fleet can have 50,000.
const PAGE = 200;

const collator = new Intl.Collator(undefined, { numeric: true });

/**
 * Build the tree from [subject, count] pairs. `messages` and `subjects` on a
 * node are what lies below it, without `own`, which is the count on the node's
 * own subject, or null when nothing is stored on it.
 */
export function buildTree(entries) {
  const node = () => ({ own: null, kids: null, messages: 0, subjects: 0 });
  const root = node();
  for (const [subject, count] of entries) {
    let n = root;
    for (const token of subject.split(".")) {
      n.messages += count;
      n.subjects++;
      n.kids ??= new Map();
      let kid = n.kids.get(token);
      if (!kid) n.kids.set(token, (kid = node()));
      n = kid;
    }
    n.own = count;
  }
  return root;
}

/**
 * The rows under a node. `prefix` is the node's own subject, or "" for the root.
 *
 * In NATS `orders.eu.>` does not match `orders.eu`. So a name that is both a
 * subject and a branch gets a row for each, and every count is exactly what
 * the row's pattern selects, which is what Purge then acts on.
 */
export function treeRows(node, prefix, sort) {
  const rows = [];
  for (const [token, kid] of node.kids ?? []) {
    const subject = prefix ? `${prefix}.${token}` : token;
    if (kid.own !== null) {
      rows.push({ label: token, pattern: subject, messages: kid.own, subjects: 1, node: null });
    }
    if (!kid.kids) continue;
    // A step with only one way on is not worth a click, so it is joined to the
    // next: into a longer branch, or into the one subject at the end
    let label = token, at = subject, n = kid;
    while (n.kids.size === 1) {
      const [[t, only]] = n.kids;
      if (only.kids && only.own !== null) break; // a subject and a branch
      label += `.${t}`;
      at += `.${t}`;
      n = only;
      if (!n.kids) break;
    }
    if (!n.kids) {
      rows.push({ label, pattern: at, messages: n.own, subjects: 1, node: null });
      continue;
    }
    rows.push({ label: `${label}.>`, pattern: `${at}.>`, prefix: at, messages: n.messages, subjects: n.subjects, node: n });
  }
  const byName = (a, b) => collator.compare(a.label, b.label);
  return rows.sort(sort === "count" ? (a, b) => b.messages - a.messages || byName(a, b) : byName);
}

// ============================================================================
// RENDERING
// ============================================================================

/**
 * Draw the tree into `el`. `expanded` is a Set of branch patterns, which this
 * updates as branches are opened and closed, so that a refresh keeps them.
 */
export function renderTree(el, root, { expanded, sort, openAll = false }) {
  const isOpen = (row) => openAll || expanded.has(row.pattern);

  function list(node, prefix, depth, parent) {
    const rows = treeRows(node, prefix, sort);
    let shown = 0;
    const more = document.createElement("button");
    more.className = "sm-btn tree-more";
    more.style.marginLeft = `${depth * 16 + 26}px`;
    const grow = () => {
      const next = rows.slice(shown, shown + PAGE);
      shown += next.length;
      more.remove();
      parent.append(...next.flatMap((row) => draw(row, depth)));
      if (shown < rows.length) {
        more.textContent = `Show more (${(rows.length - shown).toLocaleString()} left)`;
        parent.append(more);
      }
    };
    more.addEventListener("click", grow);
    grow();
  }

  function draw(row, depth) {
    const line = document.createElement("div");
    line.className = "tree-row";
    line.dataset.pattern = row.pattern;

    const name = document.createElement(row.node ? "button" : "span");
    name.className = "tree-name";
    name.style.paddingLeft = `${depth * 16 + 8}px`;
    name.title = row.pattern;
    const chev = document.createElement("span");
    chev.className = "tree-chev";
    chev.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = row.label;
    name.append(chev, label);

    const actions = document.createElement("span");
    actions.className = "tree-actions";
    for (const [text, action, title] of [
      ["Messages", "view", `Load the messages on ${row.pattern}, oldest first`],
      ["Purge…", "purge", `Remove messages on ${row.pattern}`],
    ]) {
      const b = document.createElement("button");
      b.className = "sm-btn";
      b.textContent = text;
      b.title = title;
      b.dataset.action = action;
      actions.append(b);
    }

    const subjects = document.createElement("span");
    subjects.className = "tree-subjects";
    subjects.textContent = row.node ? `${row.subjects.toLocaleString()} subject${row.subjects === 1 ? "" : "s"}` : "";

    const count = document.createElement("span");
    count.className = "tree-count";
    count.textContent = row.messages.toLocaleString();

    const share = root.messages ? row.messages / root.messages : 0;
    const bar = document.createElement("span");
    bar.className = "tree-bar";
    bar.title = `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}% of the messages listed`;
    const fill = document.createElement("i");
    fill.style.width = `${share * 100}%`;
    bar.append(fill);

    line.append(name, actions, subjects, count, bar);
    if (!row.node) return [line];

    const kids = document.createElement("div");
    const open = (on) => {
      name.setAttribute("aria-expanded", String(on));
      chev.textContent = on ? "▾" : "▸";
      kids.hidden = !on;
      if (on && !kids.firstChild) list(row.node, row.prefix, depth + 1, kids);
    };
    open(isOpen(row));
    name.addEventListener("click", () => {
      const on = kids.hidden;
      if (on) expanded.add(row.pattern);
      else expanded.delete(row.pattern);
      open(on);
    });
    return [line, kids];
  }

  el.replaceChildren();
  list(root, "", 0, el);
}
