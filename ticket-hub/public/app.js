import { marked } from "/marked.js";
import { loadBlast } from "/blast.js";

const TOKEN = document.querySelector('meta[name="hub-token"]').content;
const $ = (sel, el = document) => el.querySelector(sel);

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "X-Hub-Token": TOKEN, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function ago(ms) {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

function toast(msg) {
  alert(msg);
}

// Notes are your own files, but agent replies are not, so raw HTML is shown as text.
marked.use({ breaks: true, gfm: true, renderer: { html: (token) => esc(token.text ?? token.raw ?? "") } });

let notes = [];

function resolveNote(target) {
  const t = target.trim().replace(/\\/g, "/");
  if (notes.includes(t)) return t;
  if (notes.includes(`${t}.md`)) return `${t}.md`;
  const base = t.split("/").pop().replace(/\.md$/, "");
  return notes.find((n) => n.split("/").pop().replace(/\.md$/, "") === base) || null;
}

function md(text) {
  const withLinks = String(text || "").replace(/!?\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_m, target, _hash, label) => {
    const hit = resolveNote(target);
    const shown = label || target.split("/").pop().replace(/\.md$/, "");
    return hit ? `[${shown}](#note=${encodeURIComponent(hit)})` : `[${shown}](#missing)`;
  });
  return marked.parse(withLinks);
}

// Agent replies: priority tags in colour, and the warning sign made to stand out.
function agentMd(text) {
  return md(text)
    .replace(/\((high|medium|low)\)/gi, (_m, p) => `<span class="prio ${p.toLowerCase()}">${p.toLowerCase()}</span>`)
    .replace(/⚠️?/g, '<span class="warn-sign" title="Critical miss">⚠</span>');
}

function renderNote(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const front = m ? `<div class="frontmatter">${esc(m[1])}</div>` : "";
  return `<div class="md">${front}${md(m ? text.slice(m[0].length) : text)}</div>`;
}

// ---------- state ----------

let tickets = [];
let agents = [];
let jobs = [];
let current = null; // { kind: "ticket", id } or { kind: "note", path }
let detail = null;
let chat = null;
const closedGroups = new Set(JSON.parse(localStorage.getItem("closedGroups") || '["Completed","Cancelled","Unrefined"]'));

// ---------- sidebar ----------

function gitPills(t) {
  const out = [];
  for (const [label, r] of Object.entries(t.git || {})) {
    if (!r) continue;
    if (r.changed.length) out.push(`<span class="pill warn">${label}: ${r.changed.length} changed</span>`);
    if (r.ahead) out.push(`<span class="pill">${label}: ${r.ahead} commit${r.ahead > 1 ? "s" : ""}</span>`);
  }
  return out.join("");
}

function renderBoard() {
  const groups = new Map();
  for (const t of tickets) {
    if (!groups.has(t.status)) groups.set(t.status, []);
    groups.get(t.status).push(t);
  }
  $("#board").innerHTML = [...groups].map(([status, list]) => `
    <div class="group ${closedGroups.has(status) ? "closed" : ""}" data-status="${esc(status)}">
      <h3>${esc(status)} (${list.length})</h3>
      <div class="cards">
        ${list.map((t) => `
          <button class="card ${current?.kind === "ticket" && current.id === t.id ? "on" : ""}" data-ticket="${esc(t.id)}">
            <div class="id">${esc(t.id)} <span class="muted">${esc(t.type)}</span></div>
            <div class="sum">${esc(t.summary)}</div>
            <div class="meta">
              ${t.acTotal ? `<span class="pill ${t.acDone === t.acTotal ? "good" : ""}">AC ${t.acDone}/${t.acTotal}</span>` : ""}
              ${gitPills(t)}
            </div>
          </button>`).join("")}
      </div>
    </div>`).join("");
}

$("#board").addEventListener("click", (e) => {
  const h = e.target.closest("h3");
  if (h) {
    const g = h.parentElement;
    g.classList.toggle("closed");
    const s = g.dataset.status;
    g.classList.contains("closed") ? closedGroups.add(s) : closedGroups.delete(s);
    localStorage.setItem("closedGroups", JSON.stringify([...closedGroups]));
    return;
  }
  const card = e.target.closest("[data-ticket]");
  if (card) location.hash = `ticket=${encodeURIComponent(card.dataset.ticket)}`;
});

function renderNoteList() {
  const q = $("#note-filter").value.toLowerCase();
  const shown = notes.filter((n) => n.toLowerCase().includes(q)).slice(0, 400);
  $("#note-list").innerHTML = shown.map((n) => {
    const parts = n.split("/");
    const name = parts.pop().replace(/\.md$/, "");
    return `<li data-note="${esc(n)}" class="${current?.kind === "note" && current.path === n ? "on" : ""}">${esc(name)} <span class="dir">${esc(parts.join("/"))}</span></li>`;
  }).join("");
}

$("#note-filter").addEventListener("input", renderNoteList);
$("#note-list").addEventListener("click", (e) => {
  const li = e.target.closest("[data-note]");
  if (li) location.hash = `note=${encodeURIComponent(li.dataset.note)}`;
});

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

function showTab(tab) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $("#board").hidden = tab !== "board";
  $("#notes").hidden = tab !== "notes";
}

// ---------- ticket page ----------

function repoCard(label, r) {
  if (!r) return "";
  const files = r.changed.map((c) => `<li><code>${esc(c.code)}</code>${esc(c.file)}</li>`).join("");
  return `<div class="repo">
    <div class="name">${esc(label)} <span class="muted">${esc(r.branch)}</span></div>
    <div class="path">${esc(r.dir)}</div>
    <div class="muted" style="font-size:12px;margin-top:4px">
      ${r.ahead} commit${r.ahead === 1 ? "" : "s"} on the branch${r.behind ? `, ${r.behind} behind main` : ""}
      ${r.last ? `<br>Last: ${esc(r.last)}` : ""}
    </div>
    ${files ? `<ul>${files}</ul>` : `<div class="muted" style="font-size:12px;margin-top:4px">No uncommitted changes</div>`}
  </div>`;
}

// What the Manual test cell says, as passed, failed or untested.
function manualResult(cell) {
  if (/^passed\b/i.test(cell || "")) return "passed";
  if (/^failed\b/i.test(cell || "")) return "failed";
  return "untested";
}

function acTable(ac) {
  if (!ac.length) return `<div class="muted">No AC table in the note.</div>`;
  return `<table class="ac">${ac.map((a) => {
    const tests = [a.unit && `Unit: ${a.unit}`, a.e2e && `E2E: ${a.e2e}`, a.fails && `Fails first: ${a.fails}`].filter(Boolean).join(" · ");
    const result = manualResult(a.manual);
    const btn = (r, label) => `<button class="mt ${r} ${result === r ? "on" : ""}" data-manual="${r}" data-n="${a.n}" title="Mark AC ${a.n} as ${label.toLowerCase()} by hand">${label}</button>`;
    return `<tr>
      <td class="n">${a.n}.</td>
      <td>${esc(a.text)}${tests ? `<div class="tests">${esc(tests)}</div>` : ""}${a.manual ? `<div class="tests manual ${result}">Manual: ${esc(a.manual)}</div>` : ""}</td>
      <td class="status ${/^done\b/i.test(a.status) ? "done" : ""}">${esc(a.status)}</td>
      <td class="manual-btns">${btn("passed", "Passed")}${btn("failed", "Failed")}${btn("untested", "Untested")}</td>
    </tr>`;
  }).join("")}</table>`;
}

const replyDrafts = new Map(); // keeps half-typed replies when a card re-renders

function threadHtml(j) {
  return (j.thread || []).map((m) => m.role === "me"
    ? `<div class="turn me"><div class="who">You</div>${esc(m.text)}</div>`
    : `<div class="turn agent ${m.updated ? "updated" : ""}"><div class="who">${esc(j.name)}${m.updated ? " · updated the result above" : ""}</div>${m.text ? `<div class="md">${agentMd(m.text)}</div>` : `<p class="muted">Thinking…</p>`}${m.error ? `<div class="activity" style="color:var(--bad);padding:0">${esc(m.error)}</div>` : ""}</div>`).join("");
}

function jobCard(j) {
  const secs = Math.round(((j.endedAt || Date.now()) - j.startedAt) / 1000);
  const busy = j.state === "running" || j.replying;
  const canReply = j.state !== "running" && j.sessionId;
  return `<div class="job ${j.state}" data-job="${esc(j.id)}">
    <header>
      <span class="dot ${busy ? "running" : j.state}"></span>
      <span class="title">${esc(j.name)}${j.input ? ` <span class="muted">· ${esc(j.input)}</span>` : ""}</span>
      <span class="muted" style="font-size:12px">${j.state === "running" ? `${secs}s` : j.updatedAt ? `updated ${ago(j.updatedAt)}` : `${ago(j.endedAt)} · ${secs}s`}</span>
      ${busy ? `<button data-stop="${esc(j.id)}">Stop</button>` : `<button data-rerun="${esc(j.agent)}" data-input="${esc(j.input || "")}">Run again</button>`}
    </header>
    ${busy && j.activity ? `<div class="activity">${esc(j.activity)}…</div>` : ""}
    ${j.error ? `<div class="activity" style="color:var(--bad)">${esc(j.error)}</div>` : ""}
    <div class="body md">${j.text ? agentMd(j.text) : `<p class="muted">Waiting for the first words…</p>`}</div>
    ${j.thread?.length ? `<div class="thread">${threadHtml(j)}</div>` : ""}
    ${canReply ? `<form class="reply" data-reply="${esc(j.id)}">
      <textarea rows="2" placeholder="Reply, ask a question, or correct it (for example: the 2nd one is wrong, Landmarking clears the tool on exit)" ${j.replying ? "disabled" : ""}>${esc(replyDrafts.get(j.id) || "")}</textarea>
      <button type="submit" class="primary" ${j.replying ? "disabled" : ""}>Send</button>
    </form>` : ""}
  </div>`;
}

function renderJobs() {
  const box = $("#jobs");
  if (!box || !detail) return;
  // One window per agent: only its latest run for this ticket.
  const latest = new Map();
  for (const j of jobs) if (j.ticket === detail.id) latest.set(j.agent, j);
  const mine = [...latest.values()].sort((a, b) => (b.updatedAt || b.startedAt) - (a.updatedAt || a.startedAt));
  box.innerHTML = mine.length ? mine.map(jobCard).join("") : `<div class="muted">No agent runs yet for this ticket.</div>`;
}

function renderTicket() {
  const d = detail;
  const fm = d.fm;
  $("#main").innerHTML = `
    <div class="ticket-head">
      <h1>${esc(d.id)} ${esc(d.summary)}</h1>
      <div class="links">
        <span>${esc(d.status)}</span>
        ${fm.type ? `<span>${esc(fm.type)}</span>` : ""}
        ${fm.started ? `<span>Started ${esc(fm.started)}</span>` : ""}
        ${fm.jira ? `<a href="${esc(fm.jira)}" target="_blank" rel="noreferrer">Jira</a>` : ""}
        <a href="${esc(d.obsidian)}">Open in Obsidian</a>
        <a href="#note=${encodeURIComponent(d.path)}">Read note</a>
      </div>
    </div>

    <div class="section">
      <h2>Worktrees</h2>
      <div class="repos">${repoCard("webapp", d.git.webapp)}${repoCard("core", d.git.core)}${!d.git.webapp && !d.git.core ? `<div class="muted">No worktree found for this ticket.</div>` : ""}</div>
    </div>

    <div class="section">
      <h2>Blast radius</h2>
      <div id="blast"></div>
    </div>

    <div class="section">
      <h2>Acceptance criteria</h2>
      <div id="ac">${acTable(d.ac)}</div>
    </div>

    <div class="section">
      <h2>Agents</h2>
      <div class="agents">
        ${agents.map((a) => `<button class="agent" data-agent="${esc(a.id)}" title="${esc(a.about)}"><b>${esc(a.name)}</b><span>${esc(a.about)}</span></button>`).join("")}
      </div>
      <div id="jobs"></div>
    </div>

    <div class="section">
      <details class="note"><summary>Ticket note</summary>${renderNote(d.text)}</details>
    </div>`;
  renderJobs();
  loadBlast($("#blast"), d.id, api);
}

$("#main").addEventListener("input", (e) => {
  const form = e.target.closest("[data-reply]");
  if (form) replyDrafts.set(form.dataset.reply, e.target.value);
});

$("#main").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && e.target.closest("[data-reply]")) {
    e.preventDefault();
    e.target.closest("form").requestSubmit();
  }
});

$("#main").addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-reply]");
  if (!form) return;
  e.preventDefault();
  const id = form.dataset.reply;
  const text = form.querySelector("textarea").value.trim();
  if (!text) return;
  try {
    replyDrafts.delete(id);
    upsertJob(await api("/api/reply", { id, text }));
  } catch (err) { replyDrafts.set(id, text); toast(err.message); }
});

$("#main").addEventListener("click", async (e) => {
  const mt = e.target.closest("[data-manual]");
  if (mt && detail) {
    const result = mt.dataset.manual;
    let note = "";
    if (result === "failed") {
      note = prompt(`AC ${mt.dataset.n} failed. What happened? (optional)`);
      if (note === null) return;
    }
    try {
      detail = await api("/api/ac/manual", { ticket: detail.id, n: Number(mt.dataset.n), result, note });
      $("#ac").innerHTML = acTable(detail.ac);
    } catch (err) { toast(err.message); }
    return;
  }

  const a = e.target.closest("[data-agent],[data-rerun]");
  if (a && detail) {
    const id = a.dataset.agent || a.dataset.rerun;
    const agent = agents.find((x) => x.id === id);
    let input = a.dataset.input || "";
    if (a.dataset.agent && agent.input) {
      const answer = prompt(agent.input);
      if (answer === null) return;
      input = answer;
    }
    try {
      const job = await api("/api/run", { agent: id, ticket: detail.id, input });
      upsertJob(job);
    } catch (err) { toast(err.message); }
    return;
  }
  const stop = e.target.closest("[data-stop]");
  if (stop) api("/api/stop", { id: stop.dataset.stop }).catch((err) => toast(err.message));
});

function upsertJob(job) {
  const i = jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) jobs[i] = job; else jobs.push(job);
  if (detail && job.ticket === detail.id) {
    const el = document.querySelector(`[data-job="${CSS.escape(job.id)}"]`);
    // A new run of the same agent replaces its window, so re-render the list.
    if (el) el.outerHTML = jobCard(job); else renderJobs();
  }
}

// ---------- routing ----------

async function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith("ticket=")) {
    current = { kind: "ticket", id: h.slice(7) };
    showTab("board");
    try { detail = await api(`/api/ticket/${encodeURIComponent(current.id)}`); renderTicket(); }
    catch (err) { $("#main").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
  } else if (h.startsWith("note=")) {
    current = { kind: "note", path: h.slice(5) };
    detail = null;
    showTab("notes");
    try {
      const n = await api(`/api/note?path=${encodeURIComponent(current.path)}`);
      $("#main").innerHTML = `<div class="ticket-head"><h1>${esc(n.path.split("/").pop().replace(/\.md$/, ""))}</h1><div class="links"><span>${esc(n.path)}</span></div></div>${renderNote(n.text)}`;
    } catch (err) { $("#main").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
  }
  renderBoard();
  renderNoteList();
}

window.addEventListener("hashchange", route);

// ---------- code chat ----------

function teamStatus() {
  const t = chat?.team;
  if (!t?.enabled) return "Team news off";
  if (t.busy) return "Checking Jira…";
  if (t.error) return `Team news: ${t.error}`;
  return t.lastCheck ? `Team news checked ${ago(t.lastCheck)}` : "Team news on";
}

function chatStatus() {
  if (!chat) return "";
  if (!chat.ticket) return "Not watching any ticket.";
  if (chat.busy) return `${chat.activity || "Thinking"}…`;
  if (chat.paused) return `Paused. Watching ${chat.ticket}'s worktrees.`;
  const parts = [`Watching ${chat.ticket}`];
  if (chat.lastChangeAt) {
    parts.push(`last save ${ago(chat.lastChangeAt)}`);
    const due = Math.max(chat.lastChangeAt + chat.quietMs, chat.lastChatAt + chat.gapMs);
    if (due > Date.now() && chat.lastChangeAt > chat.lastChatAt) parts.push(`next look in about ${Math.max(1, Math.round((due - Date.now()) / 60000))} min`);
  } else parts.push("no saves yet");
  return parts.join(" · ");
}

function renderChat() {
  if (!chat) return;
  $("#chat-status").textContent = `${chatStatus()} · ${teamStatus()}`;
  $("#chat-pause").textContent = chat.paused ? "Resume" : "Pause";
  $("#team-toggle").textContent = chat.team?.enabled ? "Team news: on" : "Team news: off";
  const sel = $("#chat-ticket");
  const live = tickets.filter((t) => ["In Progress", "Review", "On Hold"].includes(t.status));
  const want = `<option value="">Not watching</option>${live.map((t) => `<option value="${esc(t.id)}">${esc(t.id)}</option>`).join("")}`;
  if (sel.dataset.html !== want) { sel.innerHTML = want; sel.dataset.html = want; }
  sel.value = chat.ticket || "";

  const log = $("#chat-log");
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  const people = Object.fromEntries((chat.personas || []).map((p) => [p.name, p]));
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const bubble = (m, extra = "") => {
    if (m.role !== "claude") return `<div class="msg ${esc(m.role)}">${esc(m.text)}${m.at ? `<span class="when">${time(m.at)}</span>` : ""}</div>`;
    const p = people[m.who];
    const name = p ? `<span class="who" style="color:${esc(p.colour)}">${esc(p.name)}</span>` : "";
    const face = p?.avatar ? `<img class="avatar" src="${esc(p.avatar)}" alt="${esc(p.name)}" title="${esc(p.name)}, ${esc(p.about)}">` : `<span class="avatar"></span>`;
    return `<div class="row">${face}<div class="msg claude ${extra}">${name}${esc(m.text)}${m.at ? `<span class="when">${m.team ? "team news · " : m.checked ? "checked the code · " : m.auto ? "noticed a change · " : ""}${time(m.at)}</span>` : ""}</div></div>`;
  };
  // While a round is being written, show each speaker's line as it arrives.
  const names = Object.keys(people).join("|");
  const liveMsgs = chat.busy && chat.live && names
    ? chat.live.split("\n").map((l) => l.trim().match(new RegExp(`^\\**(${names})\\**\\s*:\\s*(.*)$`))).filter(Boolean).map((m) => ({ role: "claude", who: m[1], text: m[2] }))
    : [];
  log.innerHTML = chat.messages.map((m) => bubble(m)).join("")
    + liveMsgs.map((m) => bubble(m, "live")).join("")
    + (chat.busy && !liveMsgs.length ? `<div class="muted typing">${esc(chat.activity || "Thinking")}…</div>` : "")
    + (!chat.messages.length && !chat.busy ? `<div class="muted" style="font-size:13px">${(chat.personas || []).map((p) => `<img class="avatar small" src="${esc(p.avatar)}" alt=""> <b style="color:${esc(p.colour)}">${esc(p.name)}</b> (${esc(p.about)})`).join(", ")} will chat about your changes once you pause saving for a couple of minutes. Say something, or press Look now.</div>` : "");
  if (nearBottom) log.scrollTop = log.scrollHeight;
  $("#chat-look").disabled = chat.busy || !chat.ticket;
}

$("#chat-ticket").addEventListener("change", (e) => api("/api/chat/watch", { ticket: e.target.value || null }).catch((err) => toast(err.message)));
$("#chat-pause").addEventListener("click", () => api("/api/chat/pause", { paused: !chat?.paused }).catch((err) => toast(err.message)));
$("#team-toggle").addEventListener("click", () => api("/api/team", { enabled: !chat?.team?.enabled }).catch((err) => toast(err.message)));
$("#chat-look").addEventListener("click", () => api("/api/chat/look", {}).catch((err) => toast(err.message)));
$("#chat-clear").addEventListener("click", () => {
  if (confirm("Start a new chat? The current one will be cleared.")) api("/api/chat/clear", {}).catch((err) => toast(err.message));
});
$("#chat-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#chat-input").value.trim();
  if (!text) return;
  try { await api("/api/chat/say", { text }); $("#chat-input").value = ""; }
  catch (err) { toast(err.message); }
});
$("#chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#chat-form").requestSubmit(); }
});

setInterval(() => {
  if (chat) $("#chat-status").textContent = `${chatStatus()} · ${teamStatus()}`;
  for (const j of jobs) if ((j.state === "running" || j.replying) && detail && j.ticket === detail.id && !document.activeElement?.closest?.(`[data-reply="${CSS.escape(j.id)}"]`)) upsertJob(j);
}, 5000);

// ---------- live updates ----------

async function loadTickets() {
  tickets = await api("/api/tickets");
  renderBoard();
  renderChat();
}

function connect() {
  const es = new EventSource(`/api/events?token=${TOKEN}`);
  es.addEventListener("job", (e) => upsertJob(JSON.parse(e.data)));
  es.addEventListener("chat", (e) => { chat = JSON.parse(e.data); renderChat(); });
  let t;
  es.addEventListener("tickets", () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      await loadTickets();
      if (current?.kind === "ticket" && !document.querySelector(".job .dot.running")) {
        detail = await api(`/api/ticket/${encodeURIComponent(current.id)}`);
        renderTicket();
      }
    }, 300);
  });
}

// ---------- start ----------

(async () => {
  [notes, agents, jobs] = await Promise.all([api("/api/notes"), api("/api/agents"), api("/api/jobs")]);
  await loadTickets();
  connect();
  if (!location.hash) {
    const first = tickets.find((t) => t.status === "In Progress");
    if (first) location.hash = `ticket=${encodeURIComponent(first.id)}`;
  }
  route();
})();
