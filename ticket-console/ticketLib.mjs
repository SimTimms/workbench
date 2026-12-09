// Shared by ticket-console and ticket-hub: reads ticket notes, edits the AC
// table, collects git changes and builds the prompts for Claude jobs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const VAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const TICKETS = path.join(VAULT, "Tickets");
export const WORKTREES = path.join(os.homedir(), "worktrees");
// Default ticket comes from these folders; an ID given on the command line is found in any Tickets folder.
export const ACTIVE = ["In Progress", "Review"].map((d) => path.join(TICKETS, d));

// ---------- ticket files ----------

export function ticketFiles(dirs) {
  const out = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith(".md")) out.push(path.join(dir, e.name));
    }
  }
  return out;
}

export function allTicketDirs() {
  const dirs = [];
  const walk = (d) => {
    dirs.push(d);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name));
  };
  walk(TICKETS);
  return dirs;
}

export function findTicketFile(id) {
  if (id) {
    const hit = ticketFiles(allTicketDirs()).find((f) => path.basename(f).startsWith(`${id}.`) || path.basename(f) === `${id}.md`);
    if (!hit) throw new Error(`No note for ${id} in Tickets`);
    return hit;
  }
  const files = ticketFiles(ACTIVE);
  if (!files.length) throw new Error("No ticket in Tickets/In Progress or Tickets/Review");
  // Newest edited ticket wins when there is more than one.
  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0];
}

// ---------- AC table ----------

const splitRow = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const joinRow = (cells) => `|${cells.map((c) => (c ? ` ${c} ` : " ")).join("|")}|`;

export function readAcTable(lines) {
  const header = lines.findIndex((l) => /^\|\s*AC\s*\|/.test(l));
  if (header < 0) return { header, rows: [], cols: {} };
  const names = splitRow(lines[header]);
  const find = (re) => names.findIndex((n) => re.test(n));
  const cols = { unit: find(/^unit/i), e2e: find(/^e2e/i), fails: find(/^fails/i), status: find(/^status/i), manual: find(/^manual/i) };
  const rows = [];
  for (let i = header + 2; i < lines.length && lines[i].trim().startsWith("|"); i++) {
    const cells = splitRow(lines[i]);
    const m = cells[0].match(/^(\d+)\.\s*(.*)$/);
    if (!m) continue;
    rows.push({ n: Number(m[1]), text: m[2], line: i, cells, get: (k) => (cols[k] >= 0 ? cells[cols[k]] || "" : "") });
  }
  return { header, rows, cols };
}

const COLUMN_NAMES = { status: "Status", manual: "Manual test" };

// Changes AC rows in the note file. Returns false if there is no table or no such row.
export function editAcRow(file, n, change, need = ["status"]) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  let table = readAcTable(lines);
  if (table.header < 0) return false;
  for (const key of need) {
    if (table.cols[key] >= 0) continue;
    const width = splitRow(lines[table.header]).length;
    lines[table.header] = joinRow([...splitRow(lines[table.header]), COLUMN_NAMES[key]]);
    lines[table.header + 1] = joinRow([...Array(width + 1)].map(() => "---")).replace(/ /g, "");
    for (const r of table.rows) {
      const cells = splitRow(lines[r.line]);
      while (cells.length < width) cells.push("");
      lines[r.line] = joinRow([...cells, ""]);
    }
    table = readAcTable(lines);
  }
  const rows = n === "all" ? table.rows : table.rows.filter((r) => r.n === n);
  if (!rows.length) return false;
  for (const row of rows) {
    const cells = [...row.cells];
    while (cells.length < splitRow(lines[table.header]).length) cells.push("");
    change(cells, table.cols, row);
    lines[row.line] = joinRow(cells);
  }
  fs.writeFileSync(file, lines.join("\n"));
  return true;
}

export function setManual(file, n, text) {
  return editAcRow(file, n, (cells, cols) => { cells[cols.manual] = text.replace(/\|/g, "/"); }, ["manual"]);
}

export function setStatus(file, n, text) {
  return editAcRow(file, n, (cells, cols) => { cells[cols.status] = text.replace(/\|/g, "/"); });
}

// Records that the unit or E2E test for an AC failed before the fix and passes with it.
export function confirmTest(file, n, kind) {
  return editAcRow(file, n, (cells, cols) => {
    const col = cols[kind];
    if (col < 0 || !cells[col]) return;
    if (!cells[col].includes("✓")) cells[col] = `${cells[col]} ✓`;
    if (cols.fails < 0) return;
    const has = { unit: !!cells[cols.unit], e2e: !!cells[cols.e2e] };
    const old = cells[cols.fails] || "";
    const part = (k, label) => {
      if (k === kind) return "yes and passes";
      const m = old.match(new RegExp(`${label}\\s+([^,]+)`, "i"));
      if (m) return m[1].trim();
      if (old && !/unit|e2e/i.test(old)) return old.charAt(0).toLowerCase() + old.slice(1);
      return "not run";
    };
    const parts = [];
    if (has.unit) parts.push(`Unit ${part("unit", "unit")}`);
    if (has.e2e) parts.push(`E2E ${part("e2e", "e2e")}`);
    cells[cols.fails] = parts.join(", ");
  });
}

// ---------- note parsing ----------

export function parseFrontmatter(text) {
  const fm = {};
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (m) for (const line of m[1].split("\n")) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return fm;
}

// The core worktree is named in the note, or found next to the webapp one by ticket ID.
function coreWorktree(fm, id) {
  const named = fm["core-worktree"] || fm.worktree_core;
  if (named) return named;
  const guess = path.join(WORKTREES, `a3dmodelviewer-${id}`);
  return fs.existsSync(guess) ? guess : undefined;
}

export function parseTicket(file) {
  const text = fs.readFileSync(file, "utf8");
  const fm = parseFrontmatter(text);
  const id = fm.ticket || path.basename(file, ".md");
  const ac = readAcTable(text.split("\n")).rows.map((r) => ({
    n: r.n, text: r.text, unit: r.get("unit"), e2e: r.get("e2e"), fails: r.get("fails"), status: r.get("status"), manual: r.get("manual"),
  }));
  const repro = (text.match(/^## Reproduction[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m) || [])[1]?.trim() || "";
  return { file, text, fm, repro, id, summary: fm.summary || "", worktree: fm.worktree, core: coreWorktree(fm, id), branch: fm.branch, ac };
}

// ---------- git ----------

export function gitOut(cwd, args) {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return ""; }
}

// Collects the diffs for a review, so Claude starts reading at once.
// Work in progress (uncommitted) comes first, then the rest of the branch.
export function collectDiffs(t) {
  const MAX = 60000;
  const cap = (s) => (s.length > MAX ? `${s.slice(0, MAX)}\n... (cut, read the files for the rest)` : s);
  const parts = [];
  for (const [label, dir] of [["webapp", t.worktree], ["core", t.core]]) {
    if (!dir || !fs.existsSync(dir)) continue;
    const now = gitOut(dir, ["diff", "HEAD", "-U5"]);
    const fresh = gitOut(dir, ["ls-files", "--others", "--exclude-standard"]).trim();
    const branch = gitOut(dir, ["diff", "origin/main...HEAD", "-U3"]);
    if (!now.trim() && !fresh && !branch.trim()) continue;
    parts.push(`### ${label} worktree: ${dir}`);
    if (now.trim()) parts.push(`Uncommitted changes (being worked on now):\n<<<\n${cap(now)}\n>>>`);
    if (fresh) parts.push(`New files not yet added to git (Read them):\n${fresh}`);
    if (branch.trim()) parts.push(`Committed on this branch (vs origin/main):\n<<<\n${cap(branch)}\n>>>`);
  }
  return parts.join("\n\n") || "(no changes found)";
}

// Every kind of change per repo, kept apart: commits on the branch, staged,
// unstaged and new files. For skills that can't run git themselves.
export function collectChanges(t, base = "origin/main") {
  const MAX = 50000;
  const cap = (s) => (s.length > MAX ? `${s.slice(0, MAX)}\n... (cut, read the files for the rest)` : s);
  const parts = [];
  for (const [label, dir] of [["webapp", t.worktree], ["core", t.core]]) {
    if (!dir || !fs.existsSync(dir)) continue;
    const commits = gitOut(dir, ["log", "--oneline", `${base}..HEAD`]).trim();
    const committed = gitOut(dir, ["diff", `${base}...HEAD`, "-U3"]);
    const staged = gitOut(dir, ["diff", "--cached", "-U5"]);
    const unstaged = gitOut(dir, ["diff", "-U5"]);
    const fresh = gitOut(dir, ["ls-files", "--others", "--exclude-standard"]).trim();
    if (!commits && !staged.trim() && !unstaged.trim() && !fresh) {
      parts.push(`### ${label} worktree: ${dir}\nNo changes against ${base}.`);
      continue;
    }
    parts.push(`### ${label} worktree: ${dir} (branch ${gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()})`);
    if (commits) parts.push(`Commits on the branch since ${base}:\n${commits}\n\nCommitted diff:\n<<<\n${cap(committed)}\n>>>`);
    if (staged.trim()) parts.push(`Staged:\n<<<\n${cap(staged)}\n>>>`);
    if (unstaged.trim()) parts.push(`Unstaged:\n<<<\n${cap(unstaged)}\n>>>`);
    if (fresh) parts.push(`New untracked files (Read them):\n${fresh}`);
  }
  return parts.join("\n\n") || "(no worktrees found)";
}

export function ticketHeader(t) {
  return `Ticket ${t.id}: ${t.summary}.
Branch: ${t.branch || "unknown"}. The working directory is the webapp worktree.${t.core ? ` The core worktree is ${t.core}.` : ""}

Ticket note (context only, may be out of date):
<<<
${t.text}
>>>`;
}

// ---------- prompts ----------

export function reviewPrompt(t, previousOutput = "") {
  // Older full reviews have a different shape, so only pass back micro review notes.
  const previous = /^(- |Looks good)/.test(previousOutput)
    ? `\nYour notes from the last look:\n<<<\n${previousOutput}\n>>>\nDrop notes that are now fixed. Keep ones that still apply, but put new ones first.\n`
    : "";
  return `You are a senior developer pair programming with me. Glance at what I've changed and give a few quick, useful notes, like you would leaning over my shoulder. This is a micro review, not a full review.
${ticketHeader(t)}

My changes:
${collectDiffs(t)}
${previous}
Review both the webapp and the core (modelviewer) changes equally. Focus most on the uncommitted changes. Read the changed files around the diff (Read, Grep) only where you need more context, such as callers of a changed function. Do not edit anything and do not run tests.

Look for things like:
- a missing guard or null check
- a typo in a name, comment or string
- a formatting or naming slip
- a possible regression for existing callers
- a race condition or ordering problem
- code that is more complicated than it needs to be, and a simpler way
- a leftover console.log, TODO or dead code

Only say things that are worth my time. Skip praise and skip things the linter or type checker will catch.

Reply in plain text. No headings, no markdown, no backticks, no blank lines. Give at most 6 notes, most important first, one line each:

- <file>:<line> <note>

Each note is at most 8 words and makes one point. No reasons or explanations; I will look myself. Use the file name only, with core/ in front for core files. For example:
- core/cameraBase.ts:358 unlockControlsForTool has no guard for unknown tools
- landmarks.ts:646 lockControlsForTool is quite complicated
- core/a3dCamera.ts:222 possible race with multiview sync
- core/cameraBase.ts:391 double blank line

If nothing is worth saying, reply with just: Looks good.`;
}

export function reproPrompt(t) {
  return `You write steps a developer follows in the running app to see the bug or missing behaviour this ticket is about, as it is on origin/main (before this branch's fix).
${ticketHeader(t)}

Use the ticket note first. If it already has reproduction steps, check them against the code and improve them. Read the code on origin/main (git show origin/main:<path>, git log, Grep, Read) to find the real button names, panel names, labels and keys, so every step names something the user can actually see. Do not edit anything.

Reply in plain text for a narrow terminal (about 60 characters wide). No tables, no markdown headings. Use exactly this shape:

SETUP
- <what to open or load first, such as the case type>

STEPS
1. <one action the user does>. <what they see, if it matters>
(numbered, one action per step)

EXPECTED
- <what should happen>

ACTUAL
- <what happens instead on main>

UNSURE
- <anything you could not confirm from the code>
(leave out this section if there is nothing)

Keep sentences short and plain.`;
}

export function causePrompt(t, finding, previousOutput = "") {
  const previous = previousOutput
    ? `\nYour previous guess was:\n<<<\n${previousOutput}\n>>>\n`
    : "";
  const fresh = finding
    ? `\nThe developer has just found this: "${finding}". Reassess your previous guess in the light of it. If it rules the guess out, say so in CAUSE and give a new one.\n`
    : "";
  return `Find the most likely cause of the bug in this ticket, quickly. You are helping a developer start debugging, not fixing it.
${ticketHeader(t)}
${previous}${fresh}
Start from the reproduction steps and the Findings section in the note; the developer's findings are facts from the running app and outweigh guesses from reading code. Use Grep and Read in the working directory to find the code that handles those user actions. Stop as soon as you have a good guess; do not read the whole codebase. Do not edit anything.

Reply in plain text for a narrow terminal (about 60 characters wide). No tables, no markdown headings. Use exactly this shape:

CAUSE
<one sentence of at most 20 words, no jargon, saying what probably goes wrong>

WHERE
- <file:line> <function name>

DEBUG
- <breakpoint|watch|console.log> at <file:line>: <what to look at, in a few words>
(at most 3, best first)

CONFIDENCE
<high|medium|low> - <a few words on why>`;
}

export function manualPrompt(t, n) {
  const a = t.ac.find((x) => x.n === n);
  return `Write the steps a tester follows by hand in the running app to check one acceptance criterion of this ticket on this branch.
${ticketHeader(t)}

The criterion to test: ${n}. ${a ? a.text : ""}
Look in the note for this criterion's full wording (often under "Full wording") and the reproduction steps, and use them. Read the code that handles these actions (Grep, Read, git diff origin/main...HEAD) only as much as you need to name the real buttons, panels, labels and keys the tester will see. Do not edit anything.

Reply in plain text for a narrow terminal (about 60 characters wide). No markdown, no backticks, no jargon. Use exactly this shape:

SETUP
- <what to open or load first>

STEPS
1. <one action>
(numbered, one action per step, at most 8)

EXPECTED
- <what the tester should see if it works>`;
}

export function checkPrompt(t) {
  const rows = t.ac.map((a) => `${a.n}. ${a.text} | unit: ${a.unit || "-"} | e2e: ${a.e2e || "-"} | fails first: ${a.fails || "-"} | manual test: ${a.manual || "-"} | status: ${a.status || "-"}`).join("\n");
  return `Check each acceptance criterion of this ticket against the code and tests on this branch, and say what still needs doing.
${ticketHeader(t)}

Acceptance criteria, with what the note says about each:
${rows}

Look at the branch's changes against origin/main (git diff origin/main...HEAD, git status, git diff) and read the code and test files named. A test file listed in the note may not exist yet or may not cover the criterion; check. A ✓ after a test file means the developer confirmed it failed before the fix and passes with it. "manual test" is the result of the developer testing it by hand in the app. Treat that and any status the developer wrote as fact unless the code clearly contradicts it. Do not edit anything and do not run tests.

Reply with exactly one line per criterion and nothing else:
<n>: <status>

The status is at most 12 words, plain, no jargon, no markdown. Say "Done" if nothing is left. Otherwise name what is missing or wrong, for example "Fix in, unit test missing" or "Not covered yet" or "E2E written, not confirmed failing first". If there are several problems, separate them with "; ".`;
}

// Writes the AC check reply ("<n>: <status>" lines) into the note's AC table.
export function saveCheck(file, out) {
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s*[:.)-]\s*(.+)$/);
    if (m) setStatus(file, Number(m[1]), m[2].trim());
  }
}

export function questionPrompt(t, question) {
  return `Answer the developer's question about this ticket and its code.
${ticketHeader(t)}

Question: ${question}

Use Grep and Read in the working directory (and git log, git diff, git show) only as much as you need to answer. Do not edit anything.

How to answer:
- If the question can be answered with yes or no, your whole reply is the single word "Yes" or "No". Nothing else: no reason, no file, no bullets. The developer will ask if they want more.
- Otherwise reply in one or two short sentences that answer exactly what was asked, and nothing beyond it.
- If a file or line is the answer, give it as file:line.
- No preamble, no restating the question, no headings, no markdown, no backticks, no jargon.
- If you can't tell, say so in one sentence.`;
}

// Read-only tools every Claude job gets.
export const READ_ONLY_TOOLS = [
  "Read", "Grep", "Glob",
  "Bash(git diff:*)", "Bash(git log:*)", "Bash(git status:*)", "Bash(git show:*)",
];
