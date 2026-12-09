#!/usr/bin/env node
// Ticket hub: a local web app that shows the vault's tickets, their worktrees
// and notes, runs Claude agents (claude -p) on a ticket, and keeps a plain
// English chat going about the code you are changing.
//
// Usage: node server.mjs            then open http://127.0.0.1:4317
//        ./ticket-hub.sh            starts it and opens it in its own window

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as lib from "../ticket-console/ticketLib.mjs";
import { blastGraph } from "./blast.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.TICKET_HUB_PORT || 4317);
const CACHE = path.join(os.homedir(), ".cache", "ticket-hub");
const CONSOLE_CACHE = path.join(os.homedir(), ".cache", "ticket-console");
const VAULT_NAME = path.basename(lib.VAULT);
fs.mkdirSync(CACHE, { recursive: true });
// Pages from other sites can't read this, so they can't call the API.
// It is kept across restarts so an open window stays connected.
const TOKEN_FILE = path.join(CACHE, "token");
const TOKEN = (() => {
  try { const t = fs.readFileSync(TOKEN_FILE, "utf8").trim(); if (/^[0-9a-f]{32}$/.test(t)) return t; } catch { /* make one */ }
  const t = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  return t;
})();

// ---------- tickets ----------

const STATUS_ORDER = ["In Progress", "Review", "On Hold", "Unrefined", "Completed", "Cancelled"];
// Git details are only worked out for tickets still being worked on.
const LIVE = new Set(["In Progress", "Review", "On Hold"]);

function statusOf(file) {
  return path.relative(lib.TICKETS, file).split(path.sep)[0];
}

function allTickets() {
  // Notes directly in Tickets (such as Status.md) are not tickets.
  return lib.ticketFiles(lib.allTicketDirs().filter((d) => d !== lib.TICKETS)).map((file) => {
    const t = lib.parseTicket(file);
    const status = statusOf(file);
    return {
      id: t.id, summary: t.summary, type: t.fm.type || "", status,
      branch: t.branch || "", started: t.fm.started || "", finished: t.fm.finished || "",
      jira: t.fm.jira || "", path: path.relative(lib.VAULT, file),
      acTotal: t.ac.length, acDone: t.ac.filter((a) => /^done\b/i.test(a.status)).length,
      git: LIVE.has(status) ? gitSummary(t) : null,
    };
  }).sort((a, b) => (STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status)) || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

function repoSummary(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const status = lib.gitOut(dir, ["status", "--porcelain"]).split("\n").filter(Boolean);
  const ahead = lib.gitOut(dir, ["rev-list", "--count", "origin/main..HEAD"]).trim();
  const behind = lib.gitOut(dir, ["rev-list", "--count", "HEAD..origin/main"]).trim();
  return {
    dir,
    branch: lib.gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    ahead: Number(ahead) || 0,
    behind: Number(behind) || 0,
    changed: status.map((l) => ({ code: l.slice(0, 2).trim(), file: l.slice(3) })),
    last: lib.gitOut(dir, ["log", "-1", "--format=%h %s (%cr)"]).trim(),
  };
}

function gitSummary(t) {
  return { webapp: repoSummary(t.worktree), core: repoSummary(t.core) };
}

function ticketDetail(id) {
  const t = lib.parseTicket(lib.findTicketFile(id));
  return {
    id: t.id, summary: t.summary, fm: t.fm, status: statusOf(t.file), ac: t.ac,
    path: path.relative(lib.VAULT, t.file), text: t.text,
    worktree: t.worktree, core: t.core, git: gitSummary(t),
    obsidian: `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent(path.relative(lib.VAULT, t.file))}`,
  };
}

// ---------- notes ----------

const SKIP_DIRS = new Set([".git", ".obsidian", ".trash", ".claude", "node_modules", "axcel-webapp", "a3dmodelviewer", "tools"]);

function allNotes() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); }
      else if (e.name.endsWith(".md")) out.push(path.relative(lib.VAULT, path.join(dir, e.name)));
    }
  };
  walk(lib.VAULT);
  return out.sort();
}

function readNote(rel) {
  const full = path.resolve(lib.VAULT, rel);
  if (!full.startsWith(lib.VAULT + path.sep) || !full.endsWith(".md")) throw new Error("Not a note in the vault");
  return { path: rel, text: fs.readFileSync(full, "utf8") };
}

// ---------- events to the page (server-sent events) ----------

const clients = new Set();

function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- running Claude ----------

const SKILL_TOOLS = [
  ...lib.READ_ONLY_TOOLS, "Skill", "Task", "Agent",
  "Bash(git fetch:*)", "Bash(git ls-files:*)", "Bash(git merge-tree:*)", "Bash(git rev-parse:*)",
  "Bash(git rev-list:*)", "Bash(git branch:*)", "Bash(git grep:*)", "Bash(ls:*)", "Bash(wc:*)",
];

function describeTool(block) {
  const i = block.input || {};
  const name = (p) => (p ? path.basename(String(p)) : "");
  switch (block.name) {
    case "Read": return `Reading ${name(i.file_path)}`;
    case "Grep": return `Searching for "${String(i.pattern || "").slice(0, 40)}"`;
    case "Glob": return `Looking for files ${i.pattern || ""}`;
    case "Bash": return `Running ${String(i.command || "").split("\n")[0].slice(0, 60)}`;
    case "Skill": return `Loading skill ${i.skill || i.name || ""}`;
    case "Task": case "Agent": return `Asking a helper agent: ${String(i.description || "").slice(0, 50)}`;
    default: return `Using ${block.name}`;
  }
}

// Runs claude -p and streams its reply. Resolves with { text, sessionId, error }.
function runClaude({ prompt, cwd, addDirs = [], tools = lib.READ_ONLY_TOOLS, model, effort, resume, systemPrompt, onText, onActivity, onChild }) {
  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (tools.length) args.push("--allowedTools", ...tools);
  for (const d of addDirs) if (d && fs.existsSync(d)) args.push("--add-dir", d);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (resume) args.push("--resume", resume);
  if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    onChild?.(child);
    let buf = "", live = "", err = "", result = null, sessionId = resume;
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.session_id) sessionId = ev.session_id;
        const top = !ev.parent_tool_use_id;
        if (ev.type === "stream_event" && top && ev.event?.type === "content_block_delta" && ev.event.delta?.type === "text_delta") {
          live += ev.event.delta.text;
          onText?.(live);
        } else if (ev.type === "stream_event" && top && ev.event?.type === "message_start" && live) {
          // A new turn after tool use: keep earlier words but mark the break.
          live += "\n\n";
        } else if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) if (block.type === "tool_use") onActivity?.(describeTool(block));
        } else if (ev.type === "result" || ("result" in ev && "duration_ms" in ev)) {
          result = ev;
        }
      }
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => resolve({ text: live, sessionId, error: e.message }));
    child.on("close", (code) => {
      if (result && !result.is_error && typeof result.result === "string") return resolve({ text: result.result.trim(), sessionId });
      const why = (result?.result || err.trim().split("\n").slice(-3).join(" ") || `claude exited ${code}`);
      resolve({ text: live.trim(), sessionId, error: code === null ? "Stopped" : why });
    });
  });
}

// ---------- agents ----------

// kind "prompt" uses the console's prompts. kind "skill" runs a vault skill.
const AGENTS = [
  { id: "review", name: "Micro review", kind: "prompt", effort: "medium", about: "A few quick notes on what you changed, like a colleague glancing over." },
  { id: "challenge", changes: true, name: "Second opinion", kind: "skill", skill: "challenge-changes", about: "Checks for existing code to reuse, the documented patterns, and any better way. Reports only bugs it can prove." },
  { id: "trim", changes: true, name: "Unneeded changes", kind: "skill", skill: "trim-diff", about: "Finds renames, reformatting, moved code and tidy-ups the ticket doesn't need, so the diff can be smaller." },
  { id: "cheatsheet", name: "Cheatsheet", kind: "skill", skill: "create-cheatsheet", input: "What should it cover?", about: "One line per function or event for a topic, with use counts." },
  { id: "timeline", name: "User flow timeline", kind: "skill", skill: "create-user-flow-timeline", input: "Timeline of what? (tests, ACs, a code path)", about: "What the user does and what the app does, step by step." },
  { id: "cause", name: "Likely cause", kind: "prompt", effort: "low", input: "A new finding (optional)", optional: true, about: "Best guess at what goes wrong and where to put a breakpoint." },
  { id: "repro", name: "Repro steps", kind: "prompt", about: "Steps to see the bug on main, using the app's real button names." },
  { id: "check", name: "Check the ACs", kind: "prompt", writes: true, about: "Checks each AC against the code and tests and writes a status into the note." },
  { id: "question", name: "Ask a question", kind: "prompt", effort: "low", input: "Your question", about: "A short answer about the ticket's code." },
  { id: "quick", changes: true, name: "Quick review", kind: "skill", skill: "code-review-quick", about: "Status table of the team's review checks." },
  { id: "peer", changes: true, name: "Peer review", kind: "skill", skill: "peer-review", about: "Friendly review comments against the team's guidelines." },
];

function lastOutput(id, kind) {
  try { return fs.readFileSync(path.join(CONSOLE_CACHE, kind === "review" ? `${id}.md` : `${id}.${kind}.md`), "utf8"); }
  catch { return ""; }
}

function agentPrompt(agent, t, input) {
  switch (agent.id) {
    case "review": return lib.reviewPrompt(t, lastOutput(t.id, "review"));
    case "cause": return lib.causePrompt(t, input, lastOutput(t.id, "cause"));
    case "repro": return lib.reproPrompt(t);
    case "check": return lib.checkPrompt(t);
    case "question": return lib.questionPrompt(t, input);
    default: {
      const ask = `/${agent.skill} ${t.id}${input ? ` ${input}` : ""}`;
      if (!agent.changes) return ask;
      // Git commands in the worktrees are blocked for agents, so they get the changes here.
      return `${ask}\n\nThe changes, already collected for you. Git commands may be blocked in this session, so use these instead of running git, and use Read and Grep for the code around them:\n\n${lib.collectChanges(t)}`;
    }
  }
}

const jobs = [];
const JOBS_FILE = path.join(CACHE, "jobs.json");
try { jobs.push(...JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"))); } catch { /* first run */ }
const children = new Map();

function saveJobs() {
  fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs.slice(-60), null, 1));
}

const throttle = new Map();
function jobChanged(job, now = false) {
  clearTimeout(throttle.get(job.id));
  if (now) return broadcast("job", job);
  throttle.set(job.id, setTimeout(() => broadcast("job", job), 150));
}

// Checks the request and starts the job. Throws if it can't start.
// Returns the job at once; it keeps updating as Claude replies.
function startJob(agentId, ticketId, input = "") {
  const agent = AGENTS.find((a) => a.id === agentId);
  if (!agent) throw new Error(`No agent called ${agentId}`);
  if (agent.input && !agent.optional && !input.trim()) throw new Error(`${agent.name} needs: ${agent.input}`);
  const t = lib.parseTicket(lib.findTicketFile(ticketId));
  if (!t.worktree || !fs.existsSync(t.worktree)) throw new Error(`Worktree not found: ${t.worktree || "(none in the note)"}`);
  const job = {
    id: crypto.randomUUID(), agent: agent.id, name: agent.name, ticket: t.id, input,
    state: "running", text: "", activity: "Starting", startedAt: Date.now(),
  };
  jobs.push(job);
  jobChanged(job, true);
  runJob(job, agent, t).catch((e) => {
    Object.assign(job, { state: "failed", error: e.message, endedAt: Date.now(), activity: "" });
    jobChanged(job, true);
  });
  return job;
}

async function runJob(job, agent, t) {
  const input = job.input;
  // Skills live in the vault, so they run from there with the worktrees added.
  const isSkill = agent.kind === "skill";
  const res = await runClaude({
    prompt: agentPrompt(agent, t, input.trim()),
    cwd: isSkill ? lib.VAULT : t.worktree,
    addDirs: isSkill ? [t.worktree, t.core] : [t.core],
    tools: isSkill ? SKILL_TOOLS : lib.READ_ONLY_TOOLS,
    effort: agent.effort,
    onChild: (c) => children.set(job.id, c),
    onText: (text) => { job.text = text; jobChanged(job); },
    onActivity: (a) => { job.activity = a; jobChanged(job); },
  });
  children.delete(job.id);
  job.text = res.text || job.text;
  job.sessionId = res.sessionId;
  job.endedAt = Date.now();
  job.state = res.error ? "failed" : "done";
  job.error = res.error;
  job.activity = "";
  if (!res.error && agent.writes) lib.saveCheck(t.file, res.text);
  if (!res.error && agent.kind === "prompt" && ["review", "cause", "repro", "check"].includes(agent.id)) {
    // Share results with ticket-console, so each tool sees the other's last run.
    fs.mkdirSync(CONSOLE_CACHE, { recursive: true });
    fs.writeFileSync(path.join(CONSOLE_CACHE, agent.id === "review" ? `${t.id}.md` : `${t.id}.${agent.id}.md`), res.text);
  }
  saveJobs();
  jobChanged(job, true);
}

// Continues an agent's own session, so you can question or correct what it said.
const RESULT_START = "=== UPDATED RESULT ===";
const RESULT_END = "=== END ===";
const REPLY_GUIDE = `

(How to answer me: if I say something you reported is wrong, look at the code again before answering. If I'm right, say so plainly. If you still think you were right, say why in one or two sentences, pointing to file:line. If I ask a question, answer just that. Keep it short and in plain words.

If I ask you to update the result, or your answer changes what you found, rewrite the whole result in the same layout as your first reply, with the fix applied, between a line "${RESULT_START}" and a line "${RESULT_END}". It replaces your earlier result on my screen. Then, after "${RESULT_END}", write one short sentence saying what changed. Don't put the result anywhere else.)`;

// Splits an answer into a replacement result (if any) and the words around it.
function splitAnswer(text) {
  const a = text.indexOf(RESULT_START);
  if (a < 0) return { note: text };
  const b = text.indexOf(RESULT_END, a);
  const result = text.slice(a + RESULT_START.length, b < 0 ? undefined : b).trim();
  const note = [text.slice(0, a), b < 0 ? "" : text.slice(b + RESULT_END.length)].join("\n").trim();
  return { result, note, done: b >= 0 };
}

function replyToJob(id, text) {
  const job = jobs.find((j) => j.id === id);
  if (!job) throw new Error("That agent run is gone. Run it again.");
  if (job.state === "running" || job.replying) throw new Error("Still working. Wait for it to finish.");
  if (!job.sessionId) throw new Error("This run is too old to reply to. Run it again.");
  const agent = AGENTS.find((a) => a.id === job.agent);
  const t = lib.parseTicket(lib.findTicketFile(job.ticket));
  const isSkill = agent?.kind === "skill";
  job.thread = job.thread || [];
  job.thread.push({ role: "me", text, at: Date.now() });
  const answer = { role: "agent", text: "", at: Date.now() };
  job.thread.push(answer);
  job.replying = true;
  job.activity = "Reading your reply";
  jobChanged(job, true);
  // Review agents can't run git, so they get the code as it is now with every reply.
  const changes = agent?.changes
    ? `\n\nThe changes as they are now (they may have moved on since your first look). Git is blocked, so use these, and Read and Grep in the worktrees, not any other copy of the repo:\n\n${lib.collectChanges(t)}`
    : "";
  runClaude({
    prompt: text + REPLY_GUIDE + changes,
    cwd: isSkill ? lib.VAULT : t.worktree,
    addDirs: isSkill ? [t.worktree, t.core] : [t.core],
    tools: isSkill ? SKILL_TOOLS : lib.READ_ONLY_TOOLS,
    effort: agent?.effort,
    resume: job.sessionId,
    onChild: (c) => children.set(job.id, c),
    onText: (live) => {
      const part = splitAnswer(live);
      if (part.result !== undefined) {
        // Show the new result in place as it is written.
        job.text = part.result;
        answer.text = part.note || "Updating the result above…";
      } else answer.text = live;
      jobChanged(job);
    },
    onActivity: (a) => { job.activity = a; jobChanged(job); },
  }).then((res) => {
    children.delete(job.id);
    const part = splitAnswer(res.text || "");
    if (part.result) {
      job.text = part.result;
      job.updatedAt = Date.now();
      answer.text = part.note || "Updated the result above.";
      answer.updated = true;
    } else answer.text = res.text || answer.text;
    if (res.error) answer.error = res.error;
    answer.at = Date.now();
    job.sessionId = res.sessionId || job.sessionId;
    job.replying = false;
    job.activity = "";
    saveJobs();
    jobChanged(job, true);
  });
  return job;
}

function stopJob(id) {
  children.get(id)?.kill("SIGTERM");
}

// ---------- code chat ----------

const CHAT_QUIET_MS = 2 * 60 * 1000; // wait until saving stops for this long
const CHAT_GAP_MS = 10 * 60 * 1000; // and at least this long between chats
const CHAT_MAX_DIFF = 40000;
// The chat runs often and only needs short replies, so it uses a cheaper, faster model.
const CHAT_MODEL = process.env.TICKET_HUB_CHAT_MODEL || "sonnet";

// Three voices share one chat. One Claude call writes each round, so they can
// react to each other without a back-and-forth of separate calls.
const PERSONAS = [
  { name: "Amos", avatar: "/avatars/amos.svg", colour: "#7aa2f7", about: "the curious one", voice: "Curious and upbeat. Wonders what I'm aiming for and why I picked this way. Asks the odd \"what if\"." },
  { name: "Naomi", avatar: "/avatars/naomi.svg", colour: "#e0af68", about: "the careful one", voice: "Calm and a bit cautious. Notices what could break, what I might have missed, or when something happens in the wrong order." },
  { name: "Alex", avatar: "/avatars/alex.svg", colour: "#73c991", about: "the tidy one", voice: "Relaxed and practical. Spots a simpler way, code that already does the job, or a change that touches more than it needs to." },
];
const NAMES = PERSONAS.map((p) => p.name);
// Bump this when the chat style changes, so old chats start a fresh session.
const CHAT_STYLE_VERSION = 4;

const CHAT_STYLE = `You voice three friendly developers who sit next to me while I code and chat about what I'm changing, like a team group chat. This is not a code review.

The three:
${PERSONAS.map((p) => `- ${p.name}, ${p.about}: ${p.voice}`).join("\n")}

How each round goes:
- Write 1 to 3 messages. Usually one person speaks first and at most one or two others react to them or add something. Only add a message if it says something new. Often one message is enough.
- They may talk to each other ("Good point, Naomi"), but never more than 3 messages in a round, and don't let them argue on.
- Pick whoever has the most useful thing to say to go first. Don't always start with the same person.
- If I name one of them, that one answers first.
- If nothing meaningful changed, one person says so in a few words.

How they talk:
- Very short and chatty, like texting a colleague. Each message is at most 20 words, usually one sentence.
- Plain English. No jargon, no acronyms, no code formatting, no file paths, no function names unless I ask. Describe things by what they do for the person using the app ("the brush", "the measuring tool").
- At most one question in the whole round.
- No lists, headings, praise or sign-offs. Don't repeat earlier points.
- Emojis now and then, not in every message. Use at most one per message, and only when it fits:
  - 💩 when something is a bit rubbish: a hack, a messy workaround, copied code, or something likely to break.
  - ❤️ when a change cleans up bad code or makes it easier to read.
  - Others are fine when they fit, such as 👍 when something works, 🤔 when something's puzzling or 😬 when something's risky.
  - Most rounds have no emoji at all.

Reply format, exactly one line per message and nothing else:
<Name>: <message>

Checking each other:
- Most rounds say something about how the code behaves ("the B key doesn't turn the brush on") or ask something the code could answer. Unless you read the code this round and confirmed it, add one last line for the claim or question that matters most:
CHECK: <name of who said it> | <the claim or question to check, in one plain sentence>
- At most one CHECK line per round. Leave it out only if the round says nothing about the code. Another person will go and check it.

You can read the code (Read, Grep, git) to understand it, but never edit anything.`;

const CHAT_FILE = (id) => path.join(CACHE, `chat-${id}.json`);
const chat = {
  ticket: null, paused: false, busy: false, lastChangeAt: 0, lastChatAt: 0,
  watchers: [], timer: null, child: null, data: null,
};

const freshChat = () => ({ sessionId: null, messages: [], fingerprint: "", style: CHAT_STYLE_VERSION });

function loadChat(id) {
  let data;
  try { data = JSON.parse(fs.readFileSync(CHAT_FILE(id), "utf8")); }
  catch { return freshChat(); }
  // An old session keeps talking the old way, so start a new one but keep the history.
  if (data.style !== CHAT_STYLE_VERSION) Object.assign(data, { sessionId: null, style: CHAT_STYLE_VERSION });
  return data;
}

const CHECK_RE = /^\**CHECK\**\s*:/i;

// The "CHECK: <who> | <claim>" line at the end of a round, if any.
function parseCheck(text) {
  const line = text.split("\n").map((l) => l.trim()).find((l) => CHECK_RE.test(l));
  if (!line) return null;
  const [who, ...rest] = line.replace(CHECK_RE, "").split("|");
  const claim = rest.join("|").trim();
  const name = NAMES.find((n) => who.trim().toLowerCase().startsWith(n.toLowerCase()));
  return claim ? { who: name || "", claim } : null;
}

// Splits a round into one message per speaker. Lines without a name join the message above.
function splitRound(text) {
  const out = [];
  const re = new RegExp(`^\\**(${NAMES.join("|")})\\**\\s*:\\s*(.*)$`);
  for (const line of text.split("\n")) {
    if (CHECK_RE.test(line.trim())) continue;
    const m = line.trim().match(re);
    if (m) out.push({ who: m[1], text: m[2].trim() });
    else if (line.trim() && out.length) out.at(-1).text += ` ${line.trim()}`;
    else if (line.trim()) out.push({ who: NAMES[0], text: line.trim(), loose: true });
  }
  // Lines before the first name are stray. Keep them only if no one was named at all.
  const named = out.filter((m) => !m.loose);
  return (named.length ? named : out).filter((m) => m.text).map(({ who, text }) => ({ who, text })).slice(0, 3);
}

function saveChat() {
  if (chat.ticket) fs.writeFileSync(CHAT_FILE(chat.ticket.id), JSON.stringify(chat.data, null, 1));
}

function chatState() {
  return {
    ticket: chat.ticket?.id || null, paused: chat.paused, busy: chat.busy,
    lastChangeAt: chat.lastChangeAt, lastChatAt: chat.lastChatAt,
    quietMs: CHAT_QUIET_MS, gapMs: CHAT_GAP_MS, personas: PERSONAS,
    messages: chat.data?.messages || [], live: chat.live || "", activity: chat.activity || "",
    checking: !!chat.checking,
    team: { enabled: team.enabled, busy: team.busy, lastCheck: team.lastCheck, error: team.error, everyMs: TEAM_MS },
  };
}

function chatChanged() { broadcast("chat", chatState()); }

// What the code looks like now: uncommitted changes, new files and the last commit, per repo.
function codeSnapshot(t) {
  const parts = [];
  for (const [label, dir] of [["webapp", t.worktree], ["core", t.core]]) {
    if (!dir || !fs.existsSync(dir)) continue;
    const head = lib.gitOut(dir, ["rev-parse", "--short", "HEAD"]).trim();
    const diff = lib.gitOut(dir, ["diff", "HEAD", "-U3"]);
    const fresh = lib.gitOut(dir, ["ls-files", "--others", "--exclude-standard"]).trim();
    parts.push({ label, dir, head, diff, fresh });
  }
  return parts;
}

function fingerprint(snap) {
  return crypto.createHash("sha1").update(JSON.stringify(snap)).digest("hex");
}

function snapshotText(snap, since) {
  const out = [];
  for (const p of snap) {
    const commits = since?.[p.label] && since[p.label] !== p.head
      ? lib.gitOut(p.dir, ["log", "--format=- %s", `${since[p.label]}..HEAD`]).trim() : "";
    if (!p.diff.trim() && !p.fresh && !commits) continue;
    out.push(`## ${p.label} (${p.dir})`);
    if (commits) out.push(`New commits since we last talked:\n${commits}`);
    if (p.diff.trim()) out.push(`Uncommitted changes right now:\n<<<\n${p.diff.length > CHAT_MAX_DIFF ? `${p.diff.slice(0, CHAT_MAX_DIFF)}\n... (cut)` : p.diff}\n>>>`);
    if (p.fresh) out.push(`New files: ${p.fresh.split("\n").join(", ")}`);
  }
  return out.join("\n\n");
}

async function chatTurn(userText) {
  if (!chat.ticket || chat.busy) return;
  const t = lib.parseTicket(lib.findTicketFile(chat.ticket.id));
  const snap = codeSnapshot(t);
  const fp = fingerprint(snap);
  const auto = userText === undefined;
  if (auto && fp === chat.data.fingerprint) return; // nothing new to talk about
  const heads = Object.fromEntries(snap.map((p) => [p.label, p.head]));

  let prompt;
  if (auto) {
    const changes = snapshotText(snap, chat.data.heads);
    if (!changes) { chat.data.fingerprint = fp; saveChat(); return; }
    prompt = chat.data.sessionId
      ? `I've carried on working. Here is where the code is now. Chat about what's new since last time.\n\n${changes}`
      : `We're working on ticket ${t.id}: ${t.summary}.\nThe ticket note, for background:\n<<<\n${t.text}\n>>>\n\nHere is what I've changed so far. Start the chat.\n\n${changes}`;
  } else {
    prompt = chat.data.sessionId ? userText
      : `We're working on ticket ${t.id}: ${t.summary}.\nThe ticket note, for background:\n<<<\n${t.text}\n>>>\n\n${snapshotText(snap) ? `Where the code is now:\n\n${snapshotText(snap)}\n\n` : ""}${userText}`;
    chat.data.messages.push({ role: "me", text: userText, at: Date.now() });
  }

  if (chat.data.notes?.length) {
    prompt = `(Since your last round: ${chat.data.notes.join(" ")})\n\n${prompt}`;
    chat.data.notes = [];
  }

  chat.busy = true;
  chat.live = "";
  chat.activity = auto ? "Looking at your changes" : "Thinking";
  chatChanged();
  const res = await runClaude({
    prompt, cwd: t.worktree, addDirs: [t.core], model: CHAT_MODEL, effort: "low",
    resume: chat.data.sessionId || undefined, systemPrompt: CHAT_STYLE,
    onChild: (c) => { chat.child = c; },
    onText: (text) => { chat.live = text; chatChanged(); },
    onActivity: (a) => { chat.activity = a; chatChanged(); },
  });
  chat.child = null;
  chat.busy = false;
  chat.live = "";
  chat.activity = "";
  if (res.error && !res.text) {
    chat.data.messages.push({ role: "error", text: res.error, at: Date.now() });
    // A session that can't be resumed is dropped, so the next turn starts fresh.
    if (/session|resume/i.test(res.error)) chat.data.sessionId = null;
  } else {
    chat.data.sessionId = res.sessionId || chat.data.sessionId;
    const at = Date.now();
    for (const m of splitRound(res.text)) chat.data.messages.push({ role: "claude", who: m.who, text: m.text, at, auto });
    chat.lastChatAt = Date.now();
    chat.data.fingerprint = fp;
    chat.data.heads = heads;
    // If no one flagged anything, a question from one of them still gets checked.
    const asked = splitRound(res.text).find((m) => m.text.includes("?"));
    const check = parseCheck(res.text) || (asked ? { who: asked.who, claim: asked.text } : null);
    if (check) checkClaim(check, t).catch((e) => console.error(e));
  }
  chat.data.messages = chat.data.messages.slice(-200);
  saveChat();
  chatChanged();
}

// One of the others goes and reads the code to see if a claim holds up.
const CHECK_STYLE = (checker, who) => `You are ${checker}, a developer in my team chat. ${who || "Someone"} just said something about the code, and you said you'd check it. Read the code to find out if it's true (Read, Grep, git). Never edit anything.

Reply with one message only, at most 35 words, like texting a colleague:
- Start with "Yep," if it's right, "Nope," if it's wrong, "Partly," if it's half right, or "Not sure," if the code doesn't settle it.
- Then say what you found, in plain English. Describe things by what they do for the person using the app. No jargon, no code formatting, no file paths or function names unless they're the point.
- No lists or sign-offs. Don't start with your name.
- You may add one emoji if it fits: 💩 if the code is a bit rubbish, ❤️ if it's nicely cleaned up. Usually none.`;

async function checkClaim(check, t) {
  if (chat.checking || !chat.data) return;
  chat.checking = true;
  // Naomi, the careful one, checks unless she made the claim.
  const checker = check.who === "Naomi" ? "Alex" : "Naomi";
  const ticketId = chat.ticket?.id;
  chat.data.messages.push({ role: "claude", who: checker, text: "👀 Looking into that.", at: Date.now(), checking: true });
  saveChat();
  chatChanged();
  const changes = snapshotText(codeSnapshot(t));
  const res = await runClaude({
    prompt: `${check.who || "Someone"} said: "${check.claim}"\n\nTicket ${t.id}: ${t.summary}.\n\n${changes ? `The current changes:\n\n${changes}` : "There are no uncommitted changes."}`,
    cwd: t.worktree, addDirs: [t.core], model: CHAT_MODEL, effort: "medium",
    systemPrompt: CHECK_STYLE(checker, check.who),
  });
  chat.checking = false;
  // The chat may have moved to another ticket while checking.
  if (!chat.data || chat.ticket?.id !== ticketId) return chatChanged();
  const text = (res.text || "").replace(new RegExp(`^\\**${checker}\\**\\s*:\\s*`), "").trim();
  if (res.error && !text) {
    chat.data.messages.push({ role: "error", text: `${checker} couldn't check it: ${res.error}`, at: Date.now() });
  } else {
    chat.data.messages.push({ role: "claude", who: checker, text, at: Date.now(), checked: true });
    // The next round hears about it, so nobody repeats the claim.
    chat.data.notes = [...(chat.data.notes || []), `${checker} checked "${check.claim}" and found: ${text}`].slice(-5);
  }
  chat.data.messages = chat.data.messages.slice(-200);
  saveChat();
  chatChanged();
}

const IGNORE = /(^|\/)(\.git|node_modules|dist|build|coverage|\.vite|\.cache|test-results|playwright-report)(\/|$)/;

function scheduleChat() {
  clearTimeout(chat.timer);
  if (chat.paused || !chat.ticket) return;
  const now = Date.now();
  const due = Math.max(chat.lastChangeAt + CHAT_QUIET_MS, chat.lastChatAt + CHAT_GAP_MS);
  chat.timer = setTimeout(() => { chatTurn().catch((e) => console.error(e)); }, Math.max(1000, due - now));
}

function watchTicket(id) {
  for (const w of chat.watchers) w.close();
  chat.watchers = [];
  clearTimeout(chat.timer);
  chat.child?.kill("SIGTERM");
  if (!id) { chat.ticket = null; chat.data = null; return chatChanged(); }
  const t = lib.parseTicket(lib.findTicketFile(id));
  chat.ticket = { id: t.id };
  chat.data = loadChat(t.id);
  chat.lastChatAt = chat.data.messages.filter((m) => m.role === "claude").at(-1)?.at || 0;
  for (const dir of [t.worktree, t.core]) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      chat.watchers.push(fs.watch(dir, { recursive: true }, (_ev, file) => {
        if (!file || IGNORE.test(file)) return;
        chat.lastChangeAt = Date.now();
        scheduleChat();
        chatChanged();
      }));
    } catch (e) { console.error(`Can't watch ${dir}: ${e.message}`); }
  }
  fs.writeFileSync(path.join(CACHE, "watching.json"), JSON.stringify({ ticket: t.id, paused: chat.paused }));
  chatChanged();
}

// ---------- team news from Jira ----------

// Every few minutes a small agent reads recent Jira changes through your
// Atlassian connection. The hub compares them with the last look and, if
// something new happened, the chat personalities pass it on.
const TEAM_MS = 5 * 60 * 1000;
const TEAM_SITE = process.env.TICKET_HUB_JIRA_SITE || "axial3d.atlassian.net";
const TEAM_PROJECT = process.env.TICKET_HUB_JIRA_PROJECT || "AX";
const TEAM_FILE = path.join(CACHE, "team.json");
const team = { enabled: true, busy: false, lastCheck: 0, error: "", timer: null, state: null };
try { Object.assign(team, JSON.parse(fs.readFileSync(TEAM_FILE, "utf8")), { busy: false, timer: null }); } catch { /* first run */ }

function saveTeam() {
  const { enabled, lastCheck, error, state } = team;
  fs.writeFileSync(TEAM_FILE, JSON.stringify({ enabled, lastCheck, error, state }, null, 1));
}

const TEAM_FETCH_PROMPT = `Use the Jira search tool (cloudId "${TEAM_SITE}") with this JQL:
project = ${TEAM_PROJECT} AND (updated >= "-20m" OR (assignee = currentUser() AND statusCategory != Done)) ORDER BY updated DESC
Ask for fields: summary, status, assignee, updated, comment, customfield_10000. Use maxResults 50 and responseContentFormat "markdown".

Reply with only a JSON array, no other words and no code fences. One object per issue:
{"key":"AX-1","summary":"...","status":"...","assignee":"display name or empty","mine":true if it is assigned to me (the current user),"pr":{"open":0,"merged":0,"declined":0},
 "comments":[{"id":"comment id","author":"display name","created":"timestamp","text":"plain text, at most 300 characters"}]}

Rules:
- "pr" comes from customfield_10000 (the Development field). It looks like pullrequest={dataType=pullrequest, state=OPEN, stateCount=2}. Put stateCount under the state named (open, merged or declined). Use zeros if there is no pull request part.
- Only include comments created in the last 20 minutes. Use an empty list if none.
- Comment text: plain words only. Drop mentions markup, images, links markup and formatting, but keep the meaning.
- If the search finds nothing, reply with [].`;

function parseJsonArray(text) {
  const a = text.indexOf("["), b = text.lastIndexOf("]");
  if (a < 0 || b < a) throw new Error("Jira reply was not a list");
  const list = JSON.parse(text.slice(a, b + 1));
  if (!Array.isArray(list)) throw new Error("Jira reply was not a list");
  return list;
}

// Your Jira name: the assignee of tickets you have notes for in In Progress or Review.
function myNames(issues) {
  const mine = new Set(lib.ticketFiles(lib.ACTIVE).map((f) => path.basename(f, ".md")));
  const names = new Set((process.env.TICKET_HUB_ME || "").split(",").map((n) => n.trim()).filter(Boolean));
  for (const i of issues) if ((i.mine === true || mine.has(i.key)) && i.assignee) names.add(i.assignee);
  for (const n of team.state?.me || []) names.add(n);
  return names;
}

function teamEvents(issues, prev, me) {
  const events = [];
  for (const i of issues) {
    const before = prev.issues[i.key];
    const who = i.assignee || "Someone";
    const mineTicket = me.has(i.assignee);
    const about = `${i.key} (${i.summary})`;
    for (const c of i.comments || []) {
      if (prev.comments.includes(String(c.id)) || me.has(c.author)) continue;
      const whose = mineTicket ? "YOUR ticket" : i.assignee ? `${i.assignee}'s ticket` : "an unassigned ticket";
      events.push({ kind: "comment", mine: mineTicket, text: `${c.author} commented on ${whose} ${about}: "${c.text}"` });
    }
    if (!before || mineTicket) continue; // new to us, or your own ticket: only comments count
    const pr = i.pr || {}, was = before.pr || {};
    if ((pr.open || 0) > (was.open || 0)) events.push({ kind: "pr", text: `${who} raised a pull request for ${about}.` });
    if ((pr.merged || 0) > (was.merged || 0)) events.push({ kind: "pr", text: `A pull request for ${about} was merged${i.assignee ? ` (${who})` : ""}.` });
    if (before.status && before.status !== i.status) events.push({ kind: "status", text: `${about} moved from ${before.status} to ${i.status}${i.assignee ? `, with ${who}` : ""}.` });
    if (before.assignee !== i.assignee && i.assignee) events.push({ kind: "assign", text: `${who} picked up ${about}.` });
  }
  return events;
}

const TEAM_STYLE = `You voice three friendly developers in my team chat: ${PERSONAS.map((p) => `${p.name} (${p.about})`).join(", ")}. Pass on news about what the rest of the team is doing, like a quick heads-up in a group chat.

- Write 1 to 3 messages in total, whoever fits best. Cover every news item, grouping small ones.
- Each message is at most 25 words. Keep people's names, ticket numbers and quoted comment text.
- Say in a few plain words what a ticket is about, from its title. No jargon.
- Only say a ticket is mine when the news item says "YOUR ticket". Otherwise say whose ticket it is, exactly as the item gives it, or that it's unassigned. Never guess who owns a ticket.
- If a news item says "YOUR ticket", put it first.
- No questions, lists, emojis or sign-offs.

Reply format, exactly one line per message and nothing else:
<Name>: <message>`;

function postTeamNews(lines) {
  if (!chat.data) return;
  const at = Date.now();
  for (const m of lines) chat.data.messages.push({ role: "claude", who: m.who, text: m.text, at, team: true });
  chat.data.messages = chat.data.messages.slice(-200);
  saveChat();
  chatChanged();
}

async function checkTeam() {
  if (!team.enabled || team.busy) return;
  team.busy = true;
  chatChanged();
  try {
    const res = await runClaude({ prompt: TEAM_FETCH_PROMPT, cwd: CACHE, tools: ["mcp__atlassian__searchJiraIssuesUsingJql"], model: "haiku" });
    if (res.error) throw new Error(res.error);
    const issues = parseJsonArray(res.text);
    const first = !team.state;
    const prev = team.state || { issues: {}, comments: [], me: [] };
    const me = myNames(issues);
    const events = first ? [] : teamEvents(issues, prev, me);
    // Remember what was seen, so the same thing is never reported twice.
    for (const i of issues) prev.issues[i.key] = { status: i.status, assignee: i.assignee, pr: i.pr };
    prev.comments = [...new Set([...prev.comments, ...issues.flatMap((i) => (i.comments || []).map((c) => String(c.id)))])].slice(-500);
    prev.me = [...me];
    team.state = prev;
    team.error = "";
    if (events.length) {
      events.sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0));
      const said = await runClaude({ prompt: `News since the last look:\n${events.map((e) => `- ${e.text}`).join("\n")}`, cwd: CACHE, tools: [], model: CHAT_MODEL, effort: "low", systemPrompt: TEAM_STYLE });
      const lines = said.error ? [] : splitRound(said.text);
      // If the wording step fails, still pass the news on as it is.
      postTeamNews(lines.length ? lines : events.map((e, n) => ({ who: NAMES[n % NAMES.length], text: e.text })));
    }
  } catch (e) {
    team.error = e.message.slice(0, 200);
  } finally {
    team.busy = false;
    team.lastCheck = Date.now();
    saveTeam();
    chatChanged();
  }
}

function scheduleTeam() {
  clearInterval(team.timer);
  if (!team.enabled) return;
  team.timer = setInterval(() => checkTeam().catch((e) => console.error(e)), TEAM_MS);
  checkTeam().catch((e) => console.error(e));
}

// ---------- tickets changing on disk ----------

let ticketsTimer;
fs.watch(lib.TICKETS, { recursive: true }, () => {
  clearTimeout(ticketsTimer);
  ticketsTimer = setTimeout(() => broadcast("tickets", { at: Date.now() }), 400);
});

// ---------- HTTP ----------

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = "";
    req.on("data", (d) => { s += d; if (s.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}

function serveStatic(res, file) {
  const ext = path.extname(file);
  let body = fs.readFileSync(file, "utf8");
  if (ext === ".html") body = body.replace("__TOKEN__", TOKEN);
  send(res, 200, body, TYPES[ext] || "text/plain");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === "/" || p === "/index.html") return serveStatic(res, path.join(HERE, "public/index.html"));
    if (p === "/app.js" || p === "/blast.js" || p === "/style.css") return serveStatic(res, path.join(HERE, "public", p));
    if (/^\/avatars\/[a-z]+\.svg$/.test(p) && fs.existsSync(path.join(HERE, "public", p))) return serveStatic(res, path.join(HERE, "public", p));
    if (p === "/marked.js") return serveStatic(res, path.join(HERE, "node_modules/marked/lib/marked.esm.js"));

    if (!p.startsWith("/api/")) return send(res, 404, { error: "Not found" });
    const token = req.headers["x-hub-token"] || url.searchParams.get("token");
    if (token !== TOKEN) return send(res, 403, { error: "Bad token. Reload the page." });

    if (p === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(`event: chat\ndata: ${JSON.stringify(chatState())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 25000);
      req.on("close", () => { clients.delete(res); clearInterval(ping); });
      return;
    }
    if (p === "/api/tickets") return send(res, 200, allTickets());
    if (p.startsWith("/api/ticket/")) return send(res, 200, ticketDetail(decodeURIComponent(p.slice(12))));
    if (p.startsWith("/api/blast/")) return send(res, 200, blastGraph(lib.parseTicket(lib.findTicketFile(decodeURIComponent(p.slice(11))))));
    if (p === "/api/notes") return send(res, 200, allNotes());
    if (p === "/api/note") return send(res, 200, readNote(url.searchParams.get("path") || ""));
    if (p === "/api/agents") return send(res, 200, AGENTS);
    if (p === "/api/jobs") return send(res, 200, jobs.slice(-60));
    if (p === "/api/info") return send(res, 200, { vault: VAULT_NAME });

    if (req.method === "POST") {
      const body = await readBody(req);
      if (p === "/api/run") return send(res, 200, startJob(body.agent, body.ticket, body.input || ""));
      if (p === "/api/ac/manual") {
        // Records a hand test of one AC in the note's "Manual test" column, the same way ticket-console does.
        const t = lib.parseTicket(lib.findTicketFile(body.ticket));
        const n = Number(body.n);
        const day = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
        const note = String(body.note || "").trim();
        const text = body.result === "passed" ? `Passed ${day}`
          : body.result === "failed" ? `Failed ${day}${note ? `: ${note}` : ""}`
          : body.result === "untested" ? "" : null;
        if (text === null) return send(res, 400, { error: "Result must be passed, failed or untested." });
        if (!lib.setManual(t.file, n, text)) return send(res, 400, { error: `No AC ${n} in the note's AC table.` });
        return send(res, 200, ticketDetail(t.id));
      }
      if (p === "/api/reply") {
        const text = String(body.text || "").trim();
        if (!text) return send(res, 400, { error: "Type a reply first." });
        return send(res, 200, replyToJob(body.id, text));
      }
      if (p === "/api/stop") { stopJob(body.id); return send(res, 200, { ok: true }); }
      if (p === "/api/chat/watch") { watchTicket(body.ticket || null); return send(res, 200, chatState()); }
      if (p === "/api/chat/pause") {
        chat.paused = !!body.paused;
        if (chat.paused) clearTimeout(chat.timer); else scheduleChat();
        chatChanged();
        return send(res, 200, chatState());
      }
      if (p === "/api/chat/say") {
        if (!chat.ticket) return send(res, 400, { error: "Pick a ticket to watch first." });
        if (chat.busy) return send(res, 409, { error: "Still replying. Try again in a moment." });
        chatTurn(String(body.text || "").trim() || undefined).catch((e) => console.error(e));
        return send(res, 200, { ok: true });
      }
      if (p === "/api/chat/look") {
        if (!chat.ticket) return send(res, 400, { error: "Pick a ticket to watch first." });
        chat.data.fingerprint = ""; // look even if nothing changed since last time
        chatTurn().catch((e) => console.error(e));
        return send(res, 200, { ok: true });
      }
      if (p === "/api/team") {
        team.enabled = !!body.enabled;
        saveTeam();
        scheduleTeam();
        chatChanged();
        return send(res, 200, chatState());
      }
      if (p === "/api/chat/clear") {
        if (chat.data) { chat.data = freshChat(); saveChat(); chatChanged(); }
        return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

// Start watching the last ticket, or the newest one in progress.
try {
  const saved = JSON.parse(fs.readFileSync(path.join(CACHE, "watching.json"), "utf8"));
  chat.paused = !!saved.paused;
  watchTicket(saved.ticket);
} catch {
  try { watchTicket(lib.parseTicket(lib.findTicketFile()).id); } catch { /* no ticket in progress */ }
}

scheduleTeam();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Ticket hub on http://127.0.0.1:${PORT}`);
});
