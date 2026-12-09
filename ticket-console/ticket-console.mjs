#!/usr/bin/env node
// Small console that shows the AC of the ticket in progress and, on request,
// asks Claude Code (claude -p) to review the ticket's worktree against them,
// or to write steps that reproduce the bug.
//
// Usage: node ticket-console.mjs [AX-1234]
// Keys:  1-9 = pick an AC (then s status, u/e confirm unit/E2E test fails first then passes)   a = Claude checks every AC
//        r = micro review of the changes   p = repro steps from the note   P = ask Claude for them   c = likely cause   t = cycle views   q = quit
//        /finding <text> = add a finding to the note and reassess the likely cause
//        /question <text> = ask a question, get a short answer

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as lib from "./ticketLib.mjs";

const { findTicketFile, parseTicket, manualPrompt, reproPrompt, checkPrompt, questionPrompt } = lib;
const CACHE = path.join(os.homedir(), ".cache", "ticket-console");

// The note edits re-read the ticket so the screen shows the change at once.
const refresh = (ok) => { ticket = parseTicket(ticket.file); return ok; };
const setManual = (t, n, text) => refresh(lib.setManual(t.file, n, text));
const setStatus = (t, n, text) => refresh(lib.setStatus(t.file, n, text));
const confirmTest = (t, n, kind) => refresh(lib.confirmTest(t.file, n, kind));

// ---------- Claude jobs (review, repro) ----------

// These two pass back the last reply so Claude can build on it.
const reviewPrompt = (t) => lib.reviewPrompt(t, state.review.output);
const causePrompt = (t, finding) => lib.causePrompt(t, finding, state.cause.output);
const saveCheck = (t, out) => refresh(lib.saveCheck(t.file, out));

const JOBS = {
  review: { key: "r", label: "micro review", busy: "Looking over", prompt: reviewPrompt, effort: "medium" },
  repro: { key: "P", label: "repro", busy: "Working out repro steps for", prompt: reproPrompt },
  cause: { key: "c", label: "likely cause", busy: "Looking for the likely cause in", prompt: causePrompt, effort: "low" },
  check: { key: "a", label: "AC check", busy: "Checking the AC in", prompt: checkPrompt, onDone: saveCheck },
  manual: { key: "m", label: "manual test", busy: "Writing test steps from", prompt: manualPrompt, effort: "low" },
  question: { key: "/question", label: "answer", busy: "Answering from", prompt: questionPrompt, effort: "low" },
};
const state = {};
for (const name of Object.keys(JOBS)) state[name] = { running: false, output: "", startedAt: 0, error: "", child: null };

function cachePath(t, name) {
  if (name === "manual") return path.join(CACHE, `${t.id}.manual-${state.manual.acN}.md`);
  return path.join(CACHE, name === "review" ? `${t.id}.md` : `${t.id}.${name}.md`);
}

function loadCached(t) {
  for (const name of Object.keys(JOBS)) {
    if (name === "manual") continue;
    try {
      const p = cachePath(t, name);
      state[name].output = fs.readFileSync(p, "utf8");
      state[name].at = fs.statSync(p).mtime;
    } catch { /* nothing saved yet */ }
  }
}

// ---------- manual testing ----------

function openManual(t, n, fresh) {
  if (state.manual.running) { view = "manual"; return render(); }
  state.manual.acN = n;
  state.manual.error = "";
  view = "manual";
  const p = cachePath(t, "manual");
  if (!fresh && fs.existsSync(p)) {
    state.manual.output = fs.readFileSync(p, "utf8");
    state.manual.at = fs.statSync(p).mtime;
    return render();
  }
  state.manual.output = "";
  runJob(t, "manual", n);
}

const today = () => new Date().toISOString().slice(0, 10);

// ---------- findings ----------

function addFinding(t, text) {
  const date = new Date().toISOString().slice(0, 10);
  const tidy = text.charAt(0).toUpperCase() + text.slice(1);
  const bullet = `- **Console, ${date}:** ${tidy.replace(/\s+$/, "").replace(/([^.!?])$/, "$1.")}`;
  const lines = fs.readFileSync(t.file, "utf8").split("\n");
  const start = lines.findIndex((l) => /^### Findings\s*$|^## Findings\s*$/.test(l));
  if (start >= 0) {
    const level = lines[start].match(/^#+/)[0].length;
    let end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}} `).test(l));
    if (end < 0) end = lines.length;
    while (end > start + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(end, 0, bullet);
  } else {
    let at = lines.findIndex((l) => /^## AI log/.test(l));
    if (at < 0) at = lines.length;
    lines.splice(at, 0, "## Findings", bullet, "");
  }
  fs.writeFileSync(t.file, lines.join("\n"));
  ticket = parseTicket(t.file);
  runJob(ticket, "cause", text);
}

// ---------- command line ----------

let command = null;

function runCommand(line) {
  const m = line.trim().replace(/^\//, "").match(/^(\w+)\s*(.*)$/s);
  if (!m) return;
  const [, name, rest] = m;
  if ((name === "finding" || name === "f") && rest.trim()) return addFinding(ticket, rest.trim());
  if ((name === "question" || name === "q") && rest.trim()) {
    if (state.question.running) { view = "question"; return render(); }
    state.question.asked = rest.trim();
    state.question.output = "";
    return runJob(ticket, "question", rest.trim());
  }
  const target = name === "question" || name === "q" ? "question" : "cause";
  state[target].error = name === "finding" || name === "f" ? "Type the finding after /finding."
    : target === "question" ? "Type the question after /question."
    : `Unknown command: /${name}. Try /finding or /question.`;
  view = target;
  render();
}

function runJob(t, name, extra) {
  const job = JOBS[name];
  const st = state[name];
  view = name;
  if (st.running) return render();
  if (!t.worktree || !fs.existsSync(t.worktree)) {
    st.error = `Worktree not found: ${t.worktree || "(none in frontmatter)"}`;
    return render();
  }
  Object.assign(st, { running: true, startedAt: Date.now(), error: "" });
  const args = [
    "-p", job.prompt(t, extra),
    "--output-format", "text",
    "--allowedTools", ...lib.READ_ONLY_TOOLS,
  ];
  if (t.core && fs.existsSync(t.core)) args.push("--add-dir", t.core);
  if (job.effort) args.push("--effort", job.effort);
  const child = spawn("claude", args, { cwd: t.worktree, stdio: ["ignore", "pipe", "pipe"] });
  st.child = child;
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", (code) => {
    st.child = null;
    st.running = false;
    if (code === 0 && out.trim()) {
      st.output = st.asked ? `Q: ${st.asked}\n\n${out.trim()}` : out.trim();
      st.at = new Date();
      fs.mkdirSync(CACHE, { recursive: true });
      fs.writeFileSync(cachePath(t, name), st.output);
      if (job.onDone) { job.onDone(t, out.trim()); view = "ac"; }
    } else {
      st.error = `claude exited ${code}: ${err.trim().split("\n").slice(-3).join(" ")}`;
    }
    render();
  });
  render();
}

// ---------- rendering ----------

let ticket;
let view = "ac";
const spin = "|/-\\";

function wrap(s, width, indent = "") {
  const out = [];
  for (const para of s.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      if ((line + word).length > width && line) { out.push(line.trimEnd()); line = indent; }
      line += word + " ";
    }
    out.push(line.trimEnd());
  }
  return out;
}

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;

let selected = null;
let statusInput = null;

function render() {
  const w = Math.max(30, (process.stdout.columns || 60) - 2);
  const lines = [];
  lines.push(bold(cyan(ticket.id)) + " " + dim(`[${view === "ac" ? "AC" : view === "steps" ? "repro steps" : view === "manual" ? `manual test, AC ${state.manual.acN}` : JOBS[view].label}]`));
  lines.push(...wrap(ticket.summary, w));
  lines.push(dim("─".repeat(w)));

  if (view === "steps") {
    if (ticket.repro) for (const l of ticket.repro.split("\n")) lines.push(...wrap(l, w, "   "));
    else lines.push(dim("No Reproduction section in the note. Press P to ask Claude."));
  } else if (view === "ac") {
    if (!ticket.ac.length) lines.push(dim("No AC table found in the note."));
    if (state.check.running) {
      const secs = Math.floor((Date.now() - state.check.startedAt) / 1000);
      lines.push(dim(`${spin[secs % 4]} Checking the AC... ${secs}s`));
    }
    if (state.check.error) lines.push(`\x1b[31m${state.check.error}\x1b[0m`);
    for (const a of ticket.ac) {
      const tick = (cell) => (cell.includes("✓") ? " ✓" : "");
      const tests = [a.unit && `unit${tick(a.unit)}`, a.e2e && `e2e${tick(a.e2e)}`].filter(Boolean).join(" + ");
      const tag = tests ? dim(` (${tests})`) : "";
      const isSel = selected === a.n;
      const num = isSel ? `\x1b[7m${a.n}.\x1b[0m` : `${a.n}.`;
      const wrapped = wrap(`${a.n}. ${a.text}`, w, "   ").map((l, i, arr) => (i === arr.length - 1 ? l + tag : l));
      wrapped[0] = num + wrapped[0].slice(String(a.n).length + 1);
      lines.push(...wrapped);
      if (a.manual) lines.push(...wrap(`   Manual test: ${a.manual}`, w, "   ").map(/^Passed/.test(a.manual) ? green : red));
      if (a.status) lines.push(...wrap(`   ${a.status}`, w, "   ").map(yellow));
      if (isSel) {
        if (a.unit) lines.push(...wrap(`   Unit: ${a.unit}`, w, "     ").map(dim));
        if (a.e2e) lines.push(...wrap(`   E2E: ${a.e2e}`, w, "     ").map(dim));
        if (a.fails) lines.push(...wrap(`   Fails first: ${a.fails}`, w, "     ").map(dim));
      }
    }
  } else {
    const st = state[view];
    const job = JOBS[view];
    if (st.running) {
      const secs = Math.floor((Date.now() - st.startedAt) / 1000);
      if (st.asked) lines.push(...wrap(`Q: ${st.asked}`, w, "   ").map(bold), "");
      lines.push(`${spin[secs % 4]} ${job.busy} ${path.basename(ticket.worktree)}... ${secs}s`);
    } else if (st.output) {
      if (st.at) lines.push(dim(`Last ${job.label}: ${st.at.toLocaleString()}`));
      for (const l of st.output.split("\n")) {
        const wrapped = wrap(l, w, "   ");
        lines.push(...(/^[A-Z]+$|^Q: /.test(l.trim()) ? wrapped.map(bold) : wrapped));
      }
    } else {
      lines.push(dim(job.key.startsWith("/") ? `Nothing yet. Type ${job.key} <text>.` : `No ${job.label} yet. Press ${job.key}.`));
    }
    if (st.error) lines.push("", `\x1b[31m${st.error}\x1b[0m`);
    if (view === "manual" && !st.running && st.output) {
      const a = ticket.ac.find((x) => x.n === st.acN);
      lines.push("");
      if (a?.manual) lines.push(...wrap(`Last result: ${a.manual}`, w, "   ").map(/^Passed/.test(a.manual) ? green : red));
      lines.push(bold("Did this work as expected? y/n"));
    }
  }
  lines.push("");
  if (statusInput) lines.push(`${statusInput.kind === "failed" ? `AC ${statusInput.n}, what happened?` : `AC ${statusInput.n} status:`} ${statusInput.text}\x1b[7m \x1b[0m`);
  else if (view === "manual" && command === null) lines.push(dim(`y worked · n didn't · M new steps · Esc back to AC`));
  else if (command !== null) lines.push(`/${command}\x1b[7m \x1b[0m`);
  else if (selected && view === "ac") lines.push(dim(`AC ${selected}: m test by hand · s status · u unit ✓ · e e2e ✓ · Esc`));
  else lines.push(dim("1-9 pick AC · a check AC · r review · p repro · P ask · c cause"), dim("/finding · /question · t cycle · q quit"));
  process.stdout.write("\x1b[2J\x1b[H" + lines.join("\n"));
}

// ---------- main ----------

function reload() {
  try { ticket = parseTicket(findTicketFile(process.argv[2])); }
  catch (e) { console.error(e.message); process.exit(1); }
}

reload();
loadCached(ticket);
render();

// Refresh when the note changes (Obsidian or Claude edits it).
let debounce;
// Watch the note itself, so it keeps working if the note moves folder in Obsidian.
function watchTicket() {
  fs.watchFile(ticket.file, { interval: 500 }, () => {
    if (!fs.existsSync(ticket.file)) return;
    ticket = parseTicket(ticket.file);
    render();
  });
}
watchTicket();
setInterval(() => { if (Object.values(state).some((s) => s.running)) render(); }, 1000);
process.stdout.on("resize", render);

process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  if (data.startsWith("\u001b[")) return;
  for (const ch of data) onKey(ch);
});

function onKey(k) {
  if (statusInput) {
    if (k === "\u0003" || k === "\u001b") statusInput = null;
    else if (k === "\r" || k === "\n") {
      if (statusInput.kind === "failed") {
        setManual(ticket, statusInput.n, `Failed ${today()}${statusInput.text.trim() ? `: ${statusInput.text.trim()}` : ""}`);
        view = "ac";
      } else setStatus(ticket, statusInput.n, statusInput.text.trim());
      statusInput = null;
    } else if (k === "\u007f" || k === "\b") statusInput.text = statusInput.text.slice(0, -1);
    else if (k >= " ") statusInput.text += k;
    return render();
  }
  if (command === null && /^[1-9]$/.test(k) && ticket.ac.some((a) => a.n === Number(k))) {
    selected = Number(k);
    view = "ac";
    return render();
  }
  if (command === null && view === "manual" && !state.manual.running) {
    const n = state.manual.acN;
    if (k === "y") { setManual(ticket, n, `Passed ${today()}`); view = "ac"; return render(); }
    if (k === "n") { statusInput = { n, text: "", kind: "failed" }; return render(); }
    if (k === "M") return openManual(ticket, n, true);
    if (k === "\u001b") { view = "ac"; return render(); }
  }
  if (command === null && selected && view === "ac") {
    if (k === "m") return openManual(ticket, selected, false);
    const a = ticket.ac.find((x) => x.n === selected);
    if (k === "\u001b") { selected = null; return render(); }
    if (k === "s" || k === "\r") { statusInput = { n: selected, text: a?.status || "" }; return render(); }
    if (k === "u" || k === "e") { confirmTest(ticket, selected, k === "u" ? "unit" : "e2e"); return render(); }
  }
  if (command !== null) {
    if (k === "\u0003" || k === "\u001b") command = null;
    else if (k === "\r" || k === "\n") {
      const line = command;
      command = null;
      render();
      return runCommand(line);
    } else if (k === "\u007f" || k === "\b") command = command.slice(0, -1);
    else if (k >= " ") command += k;
    return render();
  }
  if (k === "/") { command = ""; return render(); }
  if (k === "q" || k === "\u0003") {
    for (const st of Object.values(state)) st.child?.kill();
    process.stdout.write("\x1b[2J\x1b[H");
    process.exit(0);
  }
  if (k === "r") runJob(ticket, "review");
  if (k === "p") { view = "steps"; render(); }
  if (k === "P") runJob(ticket, "repro");
  if (k === "c") runJob(ticket, "cause");
  if (k === "a") { runJob(ticket, "check"); view = "ac"; render(); }
  if (k === "t") { const views = ["ac", "steps", ...Object.keys(JOBS).filter((j) => j !== "manual")]; view = views[(views.indexOf(view) + 1) % views.length]; render(); }
}
