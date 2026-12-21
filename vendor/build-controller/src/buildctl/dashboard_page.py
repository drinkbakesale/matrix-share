"""The dashboard's single page (dashboard.py serves it). No build step and nothing fetched from anywhere else: it
must work with the network down. Everything a model or a repository wrote is put on the page as text, never as markup."""

PAGE = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Build dashboard</title>
<style>
:root {
  --bg: #0f172a; --panel: #1e293b; --line: #334155; --text: #f1f5f9; --muted: #94a3b8;
  --go: #22c55e; --go-text: #052e16; --warn: #fbbf24; --bad: #f87171; --calm: #38bdf8; --focus: #f8fafc;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
}
@media (prefers-color-scheme: light) {
  :root { --bg: #f8fafc; --panel: #ffffff; --line: #cbd5e1; --text: #0f172a; --muted: #475569;
          --go: #15803d; --go-text: #ffffff; --warn: #b45309; --bad: #b91c1c; --calm: #0369a1; --focus: #0f172a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 var(--sans); }
header { position: sticky; top: 0; z-index: 10; background: var(--bg); border-bottom: 1px solid var(--line);
         padding: 12px 20px; display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap; }
h1 { font-size: 17px; margin: 0; font-weight: 650; }
#counts, #status { color: var(--muted); font-size: 13px; }
#status { margin-left: auto; }
main { max-width: 1080px; margin: 0 auto; padding: 8px 20px 60px; }
h2 { font-size: 12px; letter-spacing: .08em; text-transform: uppercase; margin: 26px 0 8px; color: var(--muted); }
h2.bad { color: var(--bad); } h2.warn { color: var(--warn); } h2.calm { color: var(--calm); }
.card { background: var(--panel); border: 1px solid var(--line); border-left-width: 3px; border-radius: 8px;
        padding: 12px 14px; margin-bottom: 10px; }
.card.bad { border-left-color: var(--bad); } .card.warn { border-left-color: var(--warn); }
.card.calm { border-left-color: var(--calm); } .card.done { border-left-color: var(--line); opacity: .85; }
.top { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
.project { font-weight: 650; }
.id, .next { font-family: var(--mono); font-size: 12.5px; color: var(--muted); overflow-wrap: anywhere; }
.chip { font-size: 12px; border: 1px solid var(--line); border-radius: 999px; padding: 1px 9px; color: var(--muted); }
.when { margin-left: auto; color: var(--muted); font-size: 12.5px; }
.detail, .question { margin: 8px 0 0; max-width: 78ch; overflow-wrap: anywhere; }
.question { border-left: 2px solid var(--warn); padding-left: 10px; }
.next { margin-top: 6px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
form { margin-top: 12px; display: grid; gap: 8px; max-width: 78ch; }
fieldset { border: 0; padding: 0; margin: 0; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
legend, label { font-size: 12.5px; color: var(--muted); }
button, .choice span { font: inherit; font-size: 13.5px; min-height: 36px; padding: 6px 14px; border-radius: 6px;
        border: 1px solid var(--line); background: transparent; color: var(--text); cursor: pointer;
        transition: background-color .15s, border-color .15s; display: inline-flex; align-items: center; }
button:hover, .choice span:hover { border-color: var(--muted); }
button.go { background: var(--go); border-color: var(--go); color: var(--go-text); font-weight: 600; }
button.danger { color: var(--bad); border-color: var(--bad); }
button:disabled { opacity: .5; cursor: progress; }
.choice input { position: absolute; opacity: 0; }
.choice input:checked + span { border-color: var(--go); box-shadow: inset 0 0 0 1px var(--go); }
.choice input:focus-visible + span, button:focus-visible, textarea:focus-visible, input:focus-visible {
        outline: 2px solid var(--focus); outline-offset: 2px; }
textarea, input[type=number] { font: inherit; background: var(--bg); color: var(--text);
        border: 1px solid var(--line); border-radius: 6px; padding: 7px 9px; }
textarea { width: 100%; min-height: 70px; resize: vertical; }
input[type=number] { width: 9ch; }
.msg { font-size: 13px; margin-top: 8px; } .msg.err { color: var(--bad); } .msg.ok { color: var(--go); }
.muted { color: var(--muted); font-size: 12.5px; }
.empty { color: var(--muted); padding: 6px 0; }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>
</head>
<body>
<header><h1>Build dashboard</h1><span id="counts"></span><span id="status" role="status" aria-live="polite"></span></header>
<main id="main"><p class="empty">Loading…</p></main>
<script>
const TOKEN = "__TOKEN__";
const EVERY = 10000;
const notes = {};        // task id -> {text, ok}: the result of the last action, kept across redraws
let busy = false, loading = false, again = false;

function el(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") node.className = v; else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids) if (kid !== null && kid !== undefined) node.append(kid);
  return node;
}

async function call(path, body) {
  const options = body === undefined ? {headers: {"X-Dashboard-Token": TOKEN}}
    : {method: "POST", headers: {"Content-Type": "application/json", "X-Dashboard-Token": TOKEN},
       body: JSON.stringify(body)};
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({error: "the dashboard server sent an unreadable reply"}));
  if (!response.ok) throw new Error(data.error || ("request failed: " + response.status));
  return data;
}

async function act(taskId, button, path, body, done) {
  if (busy) return;
  busy = true; button.disabled = true;
  try {
    notes[taskId] = {ok: true, text: done(await call(path, body))};
  } catch (error) {
    notes[taskId] = {ok: false, text: error.message};
  }
  busy = false;
  await refresh(true);
}

function answerForm(item) {
  const d = item.decision, name = "choice-" + item.task_id;
  const text = el("textarea", {id: "text-" + item.task_id, "aria-label": "Your answer, in your words"});
  const choices = el("fieldset", {}, el("legend", {}, "Choice"));
  d.choices.forEach((choice, n) => choices.append(el("label", {class: "choice"},
    el("input", {type: "radio", name, value: choice, checked: d.choices.length === 1, "data-only": d.choices.length === 1}),
    el("span", {}, choice.replaceAll("_", " ")))));
  const send = el("button", {class: "go", type: "submit"}, "Send answer");
  return el("form", {onsubmit: (event) => {
    event.preventDefault();
    const picked = event.target.querySelector("input[name='" + name + "']:checked");
    if (!picked) { notes[item.task_id] = {ok: false, text: "Pick a choice first."}; return refresh(true); }
    act(item.task_id, send, "/api/answer",
        {task_id: item.task_id, decision_id: d.decision_id, choice: picked.value, text: text.value},
        (r) => "Answer sent (" + picked.value.replaceAll("_", " ") + "). The build is now " + r.state + ".");
  }}, choices, el("label", {for: text.id}, "Your words (sent with the choice)"), text, el("div", {}, send));
}

function resumeForm(item) {
  const fields = {}, row = el("fieldset", {}, el("legend", {}, "Resume with"));
  const words = {calls: "model calls", seconds: "seconds", repairs: "repairs"};
  for (const grant of item.resume.grants) {
    const required = item.resume.required === grant;
    fields[grant] = el("input", {type: "number", min: required ? 1 : 0, step: grant === "seconds" ? "any" : 1,
                                 id: grant + "-" + item.task_id, required, placeholder: required ? "N" : "0"});
    row.append(el("label", {for: fields[grant].id}, words[grant] + (required ? " (required)" : "")), fields[grant]);
  }
  const go = el("button", {class: "go", type: "submit"}, "Resume");
  return el("form", {onsubmit: (event) => {
    event.preventDefault();
    const body = {task_id: item.task_id};
    for (const [grant, input] of Object.entries(fields)) body["grant_" + grant] = Number(input.value || 0);
    act(item.task_id, go, "/api/resume", body, (r) => "Resumed into " + r.into + ".");
  }}, row, el("div", {}, go), el("span", {class: "muted"}, "Grants spend money: nothing is granted unless you type it."));
}

function cancelControl(item) {
  const box = el("span", {});
  const ask = el("button", {class: "danger", type: "button", onclick: () => {
    const yes = el("button", {class: "danger", type: "button", "data-confirm": true}, "Yes, cancel " + item.task_id);
    yes.addEventListener("click", () => act(item.task_id, yes, "/api/cancel",
      {task_id: item.task_id, confirm: item.task_id}, () => "Cancelled."));
    box.replaceChildren(yes, " ", el("button", {type: "button", onclick: () => refresh(true)}, "Keep it"));
    yes.focus();
  }}, "Cancel build");
  box.append(ask);
  return box;
}

function chatControls(item) {
  if (!item.chat) {
    return [el("span", {class: "muted"}, item.builder === "session"
      ? "No chat linked (buildctl link-chat " + item.task_id + " --session ID --cwd DIR)" : "Built by a worker, no chat")];
  }
  const open = (announce, label) => {
    const button = el("button", {type: "button", title: item.chat.cwd}, label);
    button.addEventListener("click", () => act(item.task_id, button, "/api/open-chat",
      {task_id: item.task_id, announce}, (r) => "Shown in Matrix desktop (session " + r.session + ")" +
        (r.announced ? ", and told the build moved." : ".")));
    return button;
  };
  return [open(false, "Open chat"), open(true, "Open chat and tell it to continue")];
}

function card(item, tone) {
  const node = el("section", {class: "card " + tone, "aria-label": item.repo + " " + item.task_id},
    el("div", {class: "top"}, el("span", {class: "project"}, item.repo), el("span", {class: "id"}, item.task_id),
       el("span", {class: "chip"}, (item.stage || item.reason || item.state).replaceAll("_", " ").toLowerCase()),
       el("span", {class: "when"}, "started " + item.started + " · updated " + item.updated)));
  if (item.detail) node.append(el("p", {class: "detail"}, item.detail));
  if (item.decision) node.append(el("p", {class: "question"}, item.decision.question), answerForm(item));
  else if (item.question) node.append(el("p", {class: "question"}, item.question));
  if (item.resume) node.append(resumeForm(item));
  if (item.next && !item.decision && !item.resume) node.append(el("div", {class: "next"}, item.next));
  const actions = el("div", {class: "actions"}, ...chatControls(item));
  if (item.can_cancel) actions.append(cancelControl(item));
  node.append(actions);
  const note = notes[item.task_id];
  if (note) node.append(el("div", {class: "msg " + (note.ok ? "ok" : "err"), role: note.ok ? "status" : "alert"}, note.text));
  return node;
}

function editing() {
  const active = document.activeElement;
  if (active && ["TEXTAREA", "INPUT"].includes(active.tagName)) return true;
  if (document.querySelector("[data-confirm], input[type=radio]:checked:not([data-only])")) return true;  // half made
  return [...document.querySelectorAll("textarea, input[type=number]")].some((field) => field.value !== "");
}

function render(data) {
  const main = document.getElementById("main");
  const section = (title, tone, items, build, empty) => {
    main.append(el("h2", {class: tone}, title + " (" + items.length + ")"));
    if (!items.length) main.append(el("p", {class: "empty"}, empty || "Nothing here."));
    items.forEach((item) => main.append(build(item)));
  };
  // What the person has typed or picked survives every redraw: an action on one build must not empty another's form.
  const drafts = {}, picked = {};
  main.querySelectorAll("textarea[id], input[type=number][id]").forEach((f) => { if (f.value !== "") drafts[f.id] = f.value; });
  main.querySelectorAll("input[type=radio]:checked").forEach((r) => { picked[r.name] = r.value; });
  const focused = document.activeElement && document.activeElement.id;
  main.replaceChildren();
  section("Problems", "bad", data.problems, (p) => el("section", {class: "card bad"},
    el("div", {class: "top"}, el("span", {class: "project"}, p.project || p.kind),
       el("span", {class: "chip"}, (p.kind || "").replaceAll("_", " "))), el("p", {class: "detail"}, p.message)),
    data.problems_checked ? null : "Checking workers, disk and the GPU queue…");
  section("Needs you", "warn", data.needs_you, (item) => card(item, "warn"));
  section("Running", "calm", data.running, (item) => card(item, "calm"));
  section("Finished in the last " + data.hours + " hours", "", data.finished, (item) => card(item, "done"));
  for (const [id, value] of Object.entries(drafts)) { const f = document.getElementById(id); if (f) f.value = value; }
  main.querySelectorAll("input[type=radio]").forEach((r) => { if (picked[r.name] === r.value) r.checked = true; });
  if (focused && document.getElementById(focused)) document.getElementById(focused).focus();
  document.getElementById("counts").textContent = data.problems.length + " problems · " + data.needs_you.length
    + " need you · " + data.running.length + " running";
}

async function refresh(force) {
  const status = document.getElementById("status");
  if (!force && (busy || editing())) { status.textContent = "Paused while you type"; return; }
  if (loading) { again = again || force; return; }
  loading = true;
  try {
    render(await call("/api/state"));
    status.textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (error) {
    status.textContent = "Cannot reach the controller: " + error.message;
  }
  loading = false;
  if (again) { again = false; return refresh(true); }  // an action finished while a poll was in flight
}

refresh(true);
setInterval(() => refresh(false), EVERY);
</script>
</body>
</html>
"""
