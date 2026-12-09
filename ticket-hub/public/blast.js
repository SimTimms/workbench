// Blast radius map: changed files in the middle, files that use them in
// rings around them. Plain SVG with a small radial force layout.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// One blue, three steps (checked on the hub's dark panel): brightest = changed.
const FILL = ["#9dc8f7", "#338ced", "#1757ac"];
const RING = [250, 430, 580];
const STEP_TEXT = ["Changed", "Uses a changed file", "Two steps away"];

const state = { mode: "tree", open: new Set(), data: null, ticket: null, tests: true, users: true, far: false, focus: null, pos: new Map(), view: null };

function visible(d) {
  const keep = d.nodes.filter((n) => n.kind !== "doc"
    && (state.tests || n.kind !== "test")
    && (n.level === 0 || (n.level === 1 && state.users) || (n.level === 2 && state.users && state.far)));
  const ids = new Set(keep.map((n) => n.id));
  return { nodes: keep, links: d.links.filter((l) => ids.has(l.source) && ids.has(l.target)) };
}

function radius(n) {
  if (n.level > 0) return 4.5;
  return Math.min(16, 6 + Math.sqrt(n.added + n.removed) * 0.9);
}

// Radial force layout. Each level is pulled to its ring, links pull
// neighbours together, and every node pushes the others away.
function layout(nodes, links) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  nodes.forEach((n, i) => {
    const p = state.pos.get(n.id);
    if (p) { n.x = p.x; n.y = p.y; return; }
    const a = (i / nodes.length) * Math.PI * 2 * 7.3;
    const r = n.level === 0 ? RING[0] * 0.6 : RING[n.level];
    n.x = Math.cos(a) * r; n.y = Math.sin(a) * r;
  });
  const L = links.map((l) => [byId.get(l.source), byId.get(l.target)]);
  for (let k = 0, alpha = 1; k < 260; k++, alpha *= 0.985) {
    for (const n of nodes) { n.vx = 0; n.vy = 0; }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        const d2 = dx * dx + dy * dy || 0.01, d = Math.sqrt(d2);
        const min = radius(a) + radius(b) + (a.level === 0 && b.level === 0 ? 46 : 8);
        const f = (d < min ? (min - d) * 0.5 : 0) + (a.level === 0 && b.level === 0 ? 4000 : 1200) / d2;
        dx /= d; dy /= d;
        a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
      }
    }
    for (const [a, b] of L) {
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - 90) * 0.02;
      a.vx += (dx / d) * f; a.vy += (dy / d) * f; b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
    }
    for (const n of nodes) {
      const d = Math.hypot(n.x, n.y) || 1;
      const target = n.level === 0 ? Math.min(d, RING[0]) : RING[n.level];
      const f = (target - d) * (n.level === 0 ? 0.05 : 0.12);
      n.vx += (n.x / d) * f; n.vy += (n.y / d) * f;
      n.x += Math.max(-20, Math.min(20, n.vx * alpha));
      n.y += Math.max(-20, Math.min(20, n.vy * alpha));
    }
  }
  for (const n of nodes) state.pos.set(n.id, { x: n.x, y: n.y });
}

function legend(d) {
  const shown = visible(d).nodes;
  const counts = [0, 1, 2].map((lv) => shown.filter((n) => n.level === lv).length);
  const sw = (lv) => `<svg width="14" height="14"><circle cx="7" cy="7" r="5.5" fill="${FILL[lv]}"/></svg>`;
  return `
    <div class="blast-bar">
      <span>${sw(0)} ${STEP_TEXT[0]} (${counts[0]})</span>
      ${state.users ? `<span>${sw(1)} ${STEP_TEXT[1]} (${counts[1]})</span>` : ""}
      ${state.users && state.far ? `<span>${sw(2)} ${STEP_TEXT[2]} (${counts[2]}${d.repos.some((r) => r.capped) ? "+" : ""})</span>` : ""}
      ${state.tests ? `<span><svg width="14" height="14"><circle cx="7" cy="7" r="5" fill="none" stroke="${FILL[1]}" stroke-width="2"/></svg> Test file</span>` : ""}
      <span class="blast-controls">
        <label><input type="checkbox" data-blast="users" ${state.users ? "checked" : ""}> Files that use a changed file</label>
        <label${state.users ? "" : ' class="off"'}><input type="checkbox" data-blast="far" ${state.far ? "checked" : ""} ${state.users ? "" : "disabled"}> Two steps out</label>
        <label><input type="checkbox" data-blast="tests" ${state.tests ? "checked" : ""}> Test files</label>
      </span>
    </div>`;
}

function svg(nodes, links) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const near = new Set();
  if (state.focus) {
    near.add(state.focus);
    for (const l of links) {
      if (l.source === state.focus) near.add(l.target);
      if (l.target === state.focus) near.add(l.source);
    }
  }
  const dim = (id) => (state.focus && !near.has(id) ? " dim" : "");
  const rings = RING.slice(0, !state.users ? 1 : state.far ? 3 : 2).map((r, i) =>
    `<circle class="blast-ring" r="${r}"/><text class="blast-ring-label" y="${-r - 8}">${i === 0 ? "" : STEP_TEXT[i]}</text>`).join("");
  const edges = links.map((l) => {
    const a = byId.get(l.source), b = byId.get(l.target);
    const hot = state.focus && (l.source === state.focus || l.target === state.focus);
    return `<line class="blast-link${hot ? " hot" : state.focus ? " dim" : ""}" x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}"/>`;
  }).join("");
  const dots = nodes.map((n) => {
    const r = radius(n), test = n.kind === "test";
    const style = test ? `fill="#1d2026" stroke="${FILL[n.level]}" stroke-width="2"` : `fill="${FILL[n.level]}" stroke="#1d2026" stroke-width="2"`;
    const label = true
      ? `<text class="blast-label${n.level > 0 ? " far" : ""}" text-anchor="${n.x < 0 ? "end" : "start"}" x="${(n.x + (n.x < 0 ? -1 : 1) * (r + 4)).toFixed(1)}" y="${(n.y + 4).toFixed(1)}">${esc(n.name)}${n.level === 0 ? ` <tspan class="add">+${n.added}</tspan> <tspan class="del">−${n.removed}</tspan>` : ""}</text>` : "";
    return `<g class="blast-node${dim(n.id)}" data-node="${esc(n.id)}">
      <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${r + 6}" fill="transparent"/>
      <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${r}" ${style}/>${label}</g>`;
  }).join("");
  const xs = nodes.map((n) => n.x), ys = nodes.map((n) => n.y);
  const x0 = Math.min(...xs) - 200, x1 = Math.max(...xs) + 200, y0 = Math.min(...ys) - 40, y1 = Math.max(...ys) + 30;
  const vb = state.view || [x0, y0, x1 - x0, y1 - y0];
  return `<svg class="blast-svg" viewBox="${vb.join(" ")}" role="img" aria-label="Map of changed files and the files that use them">${rings}${edges}${dots}</svg>`;
}

function list(d) {
  const changed = d.nodes.filter((n) => n.level === 0).sort((a, b) => b.usedBy - a.usedBy);
  const users = (n) => d.links.filter((l) => l.target === n.id).map((l) => d.nodes.find((x) => x.id === l.source)).filter((x) => x && x.level === 1);
  return `<details class="blast-list"><summary>As a list</summary><table>
    <thead><tr><th>Changed file</th><th>Lines</th><th>Used by</th><th>New users in the map</th></tr></thead><tbody>
    ${changed.map((n) => `<tr><td title="${esc(n.path)}">${esc(n.path)}${n.fresh ? " <span class=\"pill\">new</span>" : ""}</td>
      <td><span class="good">+${n.added}</span> <span class="bad">−${n.removed}</span></td>
      <td>${n.kind === "doc" ? "–" : `${n.usedBy} files`}</td>
      <td class="muted">${users(n).map((u) => esc(u.name)).join(", ") || "–"}</td></tr>`).join("")}
  </tbody></table></details>`;
}

function tip(n) {
  const lines = [`<b>${esc(n.name)}</b>`, `<span class="muted">${esc(n.repo)} · ${esc(n.path)}</span>`, STEP_TEXT[n.level] + (n.kind === "test" ? " (test)" : "")];
  if (n.level === 0) lines.push(`${n.fresh ? "New file, " : ""}<span class="good">+${n.added}</span> <span class="bad">−${n.removed}</span> lines`);
  lines.push(`Used by ${n.usedBy} file${n.usedBy === 1 ? "" : "s"}`);
  lines.push(`<span class="muted">Click to show what it touches</span>`);
  return lines.join("<br>");
}

// ---------- tree view ----------

const dirOf = (p) => p.split("/").slice(0, -1).join("/");
const baseOf = (p) => p.split("/").pop();
const lines = (n) => `<span class="add">+${n.added}</span> <span class="del">−${n.removed}</span>`;
const usedBy = (k) => (k ? `<span class="muted">used by ${k}</span>` : `<span class="muted">not used by other files</span>`);
const isOpen = (key, dflt) => (state.open.has(key) ? true : state.open.has(`-${key}`) ? false : dflt);

function userRows(d, repo, users, depth, trail) {
  const list = users.filter((u) => state.tests || u.kind !== "test").sort((a, b) => b.changed - a.changed || b.usedBy - a.usedBy);
  if (!list.length) return `<div class="bt-empty muted">No files use it${state.tests ? "" : " (tests hidden)"}.</div>`;
  return list.map((u) => {
    const node = d.nodes.find((n) => n.id === `${repo}:${u.path}`);
    const head = `<span class="bt-name${u.kind === "test" ? " test" : ""}">${esc(baseOf(u.path))}</span>
      <span class="bt-dir">${esc(dirOf(u.path))}</span>
      ${u.changed ? `<span class="pill">changed</span>` : ""} ${u.kind === "test" ? "" : usedBy(u.usedBy)}`;
    const key = `${trail}>${u.path}`;
    if (depth >= 2 || !u.usedBy || !node?.users) return `<div class="bt-row bt-leaf">${head}</div>`;
    return `<details class="bt-user" data-key="${esc(key)}" ${isOpen(key, false) ? "open" : ""}><summary>${head}</summary>
      <div class="bt-kids">${userRows(d, repo, node.users, depth + 1, key)}</div></details>`;
  }).join("");
}

function folderTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const n of files) {
    let at = root;
    for (const part of dirOf(n.path).split("/").filter(Boolean)) {
      if (!at.dirs.has(part)) at.dirs.set(part, { dirs: new Map(), files: [] });
      at = at.dirs.get(part);
    }
    at.files.push(n);
  }
  return root;
}

function folderHtml(d, repo, dir, name, trail) {
  // Squash folders with a single subfolder and no files: "src/components/toolbars".
  while (dir.dirs.size === 1 && !dir.files.length) {
    const [k, v] = [...dir.dirs][0];
    name = name ? `${name}/${k}` : k; dir = v;
  }
  const key = `d:${repo}:${trail}/${name}`;
  const files = dir.files.sort((a, b) => b.usedBy - a.usedBy).map((n) => {
    const fkey = `f:${n.id}`;
    const head = `<span class="bt-name${n.kind === "test" ? " test" : ""}">${esc(n.name)}</span>
      ${n.fresh ? `<span class="pill">new</span>` : ""} ${lines(n)} ${n.kind === "code" ? usedBy(n.usedBy) : ""}`;
    if (!n.usedBy || n.kind === "doc") return `<div class="bt-row bt-leaf bt-changed">${head}</div>`;
    return `<details class="bt-file" data-key="${esc(fkey)}" ${isOpen(fkey, false) ? "open" : ""}><summary class="bt-changed">${head}</summary>
      <div class="bt-kids">${userRows(d, repo, n.users || [], 1, fkey)}</div></details>`;
  }).join("");
  const sub = [...dir.dirs].sort().map(([k, v]) => folderHtml(d, repo, v, k, `${trail}/${name}`)).join("");
  if (!name) return sub + files;
  return `<details class="bt-dir-node" data-key="${esc(key)}" ${isOpen(key, true) ? "open" : ""}><summary>📁 ${esc(name)}</summary>
    <div class="bt-kids">${sub}${files}</div></details>`;
}

function treeHtml(d) {
  const repos = [...new Set(d.nodes.map((n) => n.repo))];
  return repos.map((repo) => {
    const files = d.nodes.filter((n) => n.repo === repo && n.level === 0 && (state.tests || n.kind !== "test"));
    return `<div class="bt-repo"><div class="bt-repo-name">${esc(repo)} <span class="muted">· ${files.length} changed files</span></div>
      ${folderHtml(d, repo, folderTree(files), "", "")}</div>`;
  }).join("");
}

function topBar() {
  return `<div class="blast-bar">
    <span class="seg">
      <button data-mode="tree" class="${state.mode === "tree" ? "on" : ""}">Tree</button>
      <button data-mode="map" class="${state.mode === "map" ? "on" : ""}">Map</button>
    </span>
    ${state.mode === "tree" ? `<span class="blast-controls">
      <button data-tree="open">Open all</button>
      <button data-tree="close">Close all</button>
      <label><input type="checkbox" data-blast="tests" ${state.tests ? "checked" : ""}> Test files</label>
    </span>` : ""}
  </div>`;
}

function renderTree(el, d) {
  el.innerHTML = `${topBar()}<div class="blast-tree">${treeHtml(d)}</div>
    <div class="muted blast-note">Open a changed file to see which files use it, then open those to go a step further.</div>`;
  el.querySelectorAll("details[data-key]").forEach((det) => det.addEventListener("toggle", () => {
    const k = det.dataset.key;
    state.open.delete(k); state.open.delete(`-${k}`);
    state.open.add(det.open ? k : `-${k}`);
  }));
  el.querySelectorAll("[data-tree]").forEach((b) => b.addEventListener("click", () => {
    const open = b.dataset.tree === "open";
    // Open all opens folders and changed files; close all closes everything.
    el.querySelectorAll(open ? "details.bt-dir-node, details.bt-file" : "details[data-key]").forEach((det) => { det.open = open; });
  }));
  wireShared(el);
}

function wireShared(el) {
  el.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { state.mode = b.dataset.mode; renderBlast(el); }));
  el.querySelectorAll("[data-blast]").forEach((box) => box.addEventListener("change", () => {
    state[box.dataset.blast] = box.checked;
    state.view = null; state.focus = null;
    renderBlast(el);
  }));
}

export function renderBlast(el) {
  const d = state.data;
  if (!d) return;
  if (!d.nodes.length) { el.innerHTML = `<div class="muted">No changes against ${esc(d.base)} yet.</div>`; return; }
  if (state.mode === "tree") return renderTree(el, d);
  const { nodes, links } = visible(d);
  layout(nodes, links);
  const docs = d.nodes.filter((n) => n.kind === "doc");
  el.innerHTML = `${topBar()}${legend(d)}<div class="blast-wrap">${svg(nodes, links)}<div class="blast-tip" hidden></div></div>
    <div class="muted blast-note">Scroll to zoom, drag to move, click a dot to focus.${docs.length ? ` Docs changed: ${docs.map((n) => esc(n.name)).join(", ")}.` : ""}
    ${d.repos.filter((r) => !r.changed).map((r) => ` No changes in ${esc(r.repo)}.`).join("")}</div>${list(d)}`;
  wire(el, nodes);
}

function wire(el, nodes) {
  const svgEl = el.querySelector(".blast-svg"), tipEl = el.querySelector(".blast-tip");
  const byId = new Map(nodes.map((n) => [n.id, n]));
  svgEl.addEventListener("mousemove", (e) => {
    const g = e.target.closest("[data-node]");
    if (!g) { tipEl.hidden = true; return; }
    tipEl.innerHTML = tip(byId.get(g.dataset.node));
    const box = el.querySelector(".blast-wrap").getBoundingClientRect();
    tipEl.style.left = `${Math.min(e.clientX - box.left + 14, box.width - 280)}px`;
    tipEl.style.top = `${e.clientY - box.top + 14}px`;
    tipEl.hidden = false;
  });
  svgEl.addEventListener("mouseleave", () => { tipEl.hidden = true; });
  let drag = null, moved = false;
  svgEl.addEventListener("mousedown", (e) => { drag = { x: e.clientX, y: e.clientY, vb: svgEl.viewBox.baseVal }; moved = false; });
  svgEl.addEventListener("mouseup", () => { drag = null; });
  svgEl.addEventListener("mouseleave", () => { drag = null; });
  svgEl.addEventListener("mousemove", (e) => {
    if (!drag) return;
    const vb = drag.vb, k = vb.width / svgEl.clientWidth;
    const dx = (e.clientX - drag.x) * k, dy = (e.clientY - drag.y) * k;
    if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
    vb.x -= dx; vb.y -= dy; drag.x = e.clientX; drag.y = e.clientY;
    state.view = [vb.x, vb.y, vb.width, vb.height];
  });
  svgEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const vb = svgEl.viewBox.baseVal, r = svgEl.getBoundingClientRect();
    const k = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    const px = vb.x + ((e.clientX - r.left) / r.width) * vb.width, py = vb.y + ((e.clientY - r.top) / r.height) * vb.height;
    vb.x = px - (px - vb.x) * k; vb.y = py - (py - vb.y) * k; vb.width *= k; vb.height *= k;
    state.view = [vb.x, vb.y, vb.width, vb.height];
  }, { passive: false });
  svgEl.addEventListener("click", (e) => {
    if (moved) return;
    const g = e.target.closest("[data-node]");
    state.focus = g && g.dataset.node !== state.focus ? g.dataset.node : null;
    renderBlast(el);
  });
  wireShared(el);
}

export async function loadBlast(el, ticket, api) {
  if (state.ticket !== ticket) Object.assign(state, { data: null, ticket, focus: null, view: null, pos: new Map(), open: new Set() });
  if (state.data) renderBlast(el); else el.innerHTML = `<div class="muted">Drawing the map…</div>`;
  try {
    const d = await api(`/api/blast/${encodeURIComponent(ticket)}`);
    if (state.ticket !== ticket) return;
    const same = state.data && JSON.stringify(state.data) === JSON.stringify(d);
    state.data = d;
    if (!same) renderBlast(el);
  } catch (err) { el.innerHTML = `<div class="muted">${esc(err.message)}</div>`; }
}
