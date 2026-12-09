// Blast radius: which files a ticket changed, and which files use them.
// Builds an import graph of each worktree's src, then walks it backwards
// from the changed files ("who imports this?") up to two steps.
import fs from "node:fs";
import path from "node:path";
import { gitOut } from "../ticket-console/ticketLib.mjs";

const CODE = /\.(ts|tsx|js|mjs|vue)$/;
const EXTS = ["", ".ts", ".tsx", ".js", ".mjs", ".vue", "/index.ts", "/index.js"];
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
const MAX_FAR = 120; // cap on files two steps away, so the map stays readable

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (CODE.test(e.name)) out.push(p);
  }
  return out;
}

function resolve(spec, from, root, files) {
  let base;
  if (spec.startsWith("@/")) base = path.join(root, "src", spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const ext of EXTS) if (files.has(base + ext)) return base + ext;
  return null;
}

// Map of file -> files that import it (all relative to root).
function importers(root) {
  const src = path.join(root, "src");
  if (!fs.existsSync(src)) return new Map();
  const list = walk(src);
  const files = new Set(list);
  const back = new Map();
  for (const f of list) {
    const text = fs.readFileSync(f, "utf8");
    for (const m of text.matchAll(IMPORT_RE)) {
      const to = resolve(m[1] || m[2] || m[3], f, root, files);
      if (!to || to === f) continue;
      const a = path.relative(root, to), b = path.relative(root, f);
      if (!back.has(a)) back.set(a, new Set());
      back.get(a).add(b);
    }
  }
  return back;
}

function kindOf(p) {
  if (/(__tests__|\.spec\.|\.test\.|^playwright\/)/.test(p)) return "test";
  if (/\.md$/.test(p)) return "doc";
  if (CODE.test(p)) return "code";
  return "other";
}

// Changed files with lines added and removed, against the branch's base,
// including uncommitted and untracked work.
function changedFiles(dir, base) {
  const mb = gitOut(dir, ["merge-base", base, "HEAD"]).trim() || base;
  const out = new Map();
  for (const line of gitOut(dir, ["diff", "--numstat", mb]).split("\n")) {
    const [a, r, p] = line.split("\t");
    if (p) out.set(p, { added: Number(a) || 0, removed: Number(r) || 0 });
  }
  for (const p of gitOut(dir, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean)) {
    let n = 0;
    try { n = fs.readFileSync(path.join(dir, p), "utf8").split("\n").length; } catch {}
    out.set(p, { added: n, removed: 0, fresh: true });
  }
  return out;
}

export function blastGraph(t, base = "origin/main") {
  const nodes = [], links = [], repos = [];
  for (const [repo, dir] of [["webapp", t.worktree], ["core", t.core]]) {
    if (!dir || !fs.existsSync(dir)) continue;
    const changed = changedFiles(dir, base);
    repos.push({ repo, dir, changed: changed.size });
    if (!changed.size) continue;
    const back = importers(dir);
    const id = (p) => `${repo}:${p}`;
    const level = new Map();
    for (const p of changed.keys()) level.set(p, 0);

    // Breadth first, two steps out from the changed code files.
    let frontier = [...changed.keys()].filter((p) => kindOf(p) === "code");
    let far = 0;
    for (const step of [1, 2]) {
      const next = [];
      for (const p of frontier) {
        for (const q of back.get(p) || []) {
          if (level.has(q)) continue;
          if (step === 2 && far >= MAX_FAR) continue;
          level.set(q, step);
          if (step === 2) far++;
          next.push(q);
        }
      }
      frontier = next;
    }

    for (const [p, lv] of level) {
      const c = changed.get(p);
      nodes.push({
        id: id(p), repo, path: p, name: path.basename(p), level: lv, kind: kindOf(p),
        added: c?.added || 0, removed: c?.removed || 0, fresh: !!c?.fresh,
        usedBy: (back.get(p) || new Set()).size,
        // Every file that imports this one, for the tree view (two levels deep).
        users: lv < 2 ? [...(back.get(p) || [])].sort().map((q) => ({ path: q, usedBy: (back.get(q) || new Set()).size, kind: kindOf(q), changed: changed.has(q) })) : undefined,
      });
    }
    for (const [p] of level) {
      for (const q of back.get(p) || []) if (level.has(q)) links.push({ source: id(q), target: id(p) });
    }
    if (far >= MAX_FAR) repos.at(-1).capped = MAX_FAR;
  }
  return { nodes, links, repos, base };
}
