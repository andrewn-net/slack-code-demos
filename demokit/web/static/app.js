// The demo manager in a browser. Reads /api/state for the sidebar and top bar,
// /api/demos/<id> for the page, and one /api/events stream for live lines.
"use strict";

const ui = {
  state: null,          // /api/state
  page: null,           // /api/demos/<id> for the selected demo
  selected: decodeURIComponent(location.hash.slice(1)) || null,
  samplesOpen: !!localStorage.samplesOpen,
  ghDialog: null,       // demo id whose GitHub sheet is open
  github: {},           // demo id → RepoState JSON, or "loading"
  output: null,         // the output dialog while it's open: {demo, action, log, status}
  githubLog: null,      // the GitHub setup dialog's log while it's open: {demo, log, done}
  selfTest: null,       // the check dialog's self-test block while it's open
  newDemoIds: null,     // demo ids before "New demo", to select the one Claude Code adds
};

// ---- helpers ------------------------------------------------------------------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const btn = (label, onclick, cls = "btn", attrs = {}) => h("button", { type: "button", class: cls, onclick, ...attrs }, label);
const link = (label, onclick, danger = false) => btn(label, onclick, danger ? "link danger" : "link");

async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.body ? "POST" : "GET"), headers: { "X-Demo-Manager": "1" } };
  if (opts.body) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error("Can't reach the demo manager. Is ./demo web still running in Terminal?");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}
const post = (path, body = {}) => api(path, { method: "POST", body });

function ago(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const plain = (line) => line.replace(ANSI, "");

function toast(text, tone = "", ms = 5000) {
  const el = h("div", { class: `toast ${tone}`, role: tone === "bad" ? "alert" : "status" }, text);
  document.getElementById("toasts").append(el);
  setTimeout(() => el.remove(), tone === "bad" ? Math.max(ms, 9000) : ms);
}
const fail = (e) => toast(e.message || String(e), "bad");

function demoById(id) {
  return ui.state?.demos.find((d) => d.id === id);
}

// ---- dialogs ------------------------------------------------------------------

const dialog = document.getElementById("dialog");
let onDialogClose = null;

function finishDialog() {
  const fn = onDialogClose;
  onDialogClose = null;
  ui.output = ui.githubLog = ui.selfTest = null;
  fn?.();
}

function openDialog(kids, { cls = "", onClose = null } = {}) {
  // Going from one dialog to the next swaps its content, so the close event
  // (which fires a moment later) never lands on the new one.
  if (dialog.open) finishDialog();
  dialog.className = cls;
  dialog.replaceChildren(...kids.filter(Boolean));
  onDialogClose = onClose;
  if (!dialog.open) dialog.showModal();
  // A text field if there is one; else Cancel when the action is destructive (Enter never deletes); else the action.
  const field = dialog.querySelector('input[type="text"]');
  const danger = dialog.querySelector(".buttons .danger");
  (field || (danger && dialog.querySelector(".buttons button")) || dialog.querySelector(".buttons .primary"))?.focus();
}
function closeDialog() {
  if (dialog.open) dialog.close();
}
dialog.addEventListener("cancel", (e) => { if (ui.githubLog?.busy?.()) e.preventDefault(); });
dialog.addEventListener("close", finishDialog);

function buttons(...items) {
  return h("div", { class: "buttons" }, ...items);
}

function confirmDialog(title, body, yes = "OK", danger = false) {
  return new Promise((resolve) => {
    let answer = false;
    openDialog([
      h("h3", {}, title),
      h("p", {}, body),
      buttons(btn("Cancel", closeDialog),
              btn(yes, () => { answer = true; closeDialog(); }, danger ? "danger" : "primary")),
    ], { onClose: () => resolve(answer) });
  });
}
// ---- small parts ----------------------------------------------------------------

const ICONS = {
  check: '<path d="M4.5 10.5l3.5 3.5 7.5-8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  chevron: '<path d="M8 5l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  down: '<path d="M5 8l5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  out: '<path d="M8 5h7v7M15 5l-9 9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  plus: '<path d="M10 4v12M4 10h12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  trash: '<path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  play: '<path d="M7 5l8 5-8 5z" fill="currentColor"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.5" fill="currentColor"/>',
  gear: '<g transform="scale(.8333)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></g>',
  moon: '<path d="M15.5 12.5A6.5 6.5 0 017.5 4.5a6.5 6.5 0 108 8z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  sun: '<circle cx="10" cy="10" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M4.7 15.3L6 14M14 6l1.3-1.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  list: '<path d="M4 6h12M4 10h12M4 14h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
};
function icon(name, cls = "icon") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 20 20");
  el.setAttribute("class", cls);
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = ICONS[name];
  return el;
}

const Agent = () => ui.state.agent.charAt(0).toUpperCase() + ui.state.agent.slice(1);
const botOn = () => ui.state.bot.running || ui.state.bot.elsewhere;

// A section of the page: a small heading, then a rounded list of rows (like iOS Settings).
function section(title, aside, rows, cls = "") {
  return h("section", { class: `section ${cls}` },
    (title || aside) && h("header", { class: "section-head" }, h("h2", {}, title), aside),
    h("div", { class: "list" }, rows.filter(Boolean)));
}

// A tappable row: label on the left, a value and a chevron on the right.
function navRow(label, value, onclick, { danger = false, href = null, external = false } = {}) {
  const kids = [h("span", { class: "nav-label" }, label), value && h("span", { class: "nav-value" }, value),
    !danger && icon(external ? "out" : "chevron", "icon chevron")];
  const cls = `nav-row${danger ? " danger" : ""}`;
  return href ? h("a", { class: cls, href, target: "_blank", rel: "noopener" }, kids)
    : h("button", { type: "button", class: cls, onclick }, kids);
}

// ---- logos and appearance ------------------------------------------------------

// Real vendor marks (from the verified logo set). "mono" ones are black and flip in dark mode.
const LOGOS = {
  claude: { file: "logo-claude.svg", name: "Claude" },
  github: { file: "logo-github.svg", name: "GitHub", mono: true },
  devin: { file: "logo-devin.svg", name: "Devin", mono: true },
  openai: { file: "logo-openai.svg", name: "OpenAI", mono: true },
  slack: { file: "logo-slack.svg", name: "Slack" },
};
function logo(key, size = "") {
  const l = LOGOS[key];
  return h("img", { class: `logo${l.mono ? " mono" : ""}${size ? " " + size : ""}`, src: `/static/${l.file}`, alt: "", "aria-hidden": "true" });
}
// The agent a persona spoofs, by its name; a letter tile when there's no logo for it.
function agentLogo(name = ui.state?.agent || "", size = "") {
  const n = name.toLowerCase();
  const key = /claude|anthropic/.test(n) ? "claude" : /github|copilot/.test(n) ? "github" : /devin|cognition/.test(n) ? "devin"
    : /openai|chatgpt|codex|gpt/.test(n) ? "openai" : null;
  return key ? logo(key, size) : h("span", { class: "monogram", "aria-hidden": "true" }, (name.trim()[0] || "?").toUpperCase());
}
const SURFACE_LOGO = { "Slack Code": "slack", "Seeded messages": "slack", "Claude Tag": "claude" };

// Appearance: "system" follows macOS; the choice lives in this browser.
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const theme = () => localStorage.theme || "system";
function applyTheme() {
  document.documentElement.classList.toggle("dark", theme() === "dark" || (theme() === "system" && darkQuery.matches));
}
function setTheme(t) {
  if (t === "system") localStorage.removeItem("theme"); else localStorage.theme = t;
  applyTheme();
}
darkQuery.addEventListener("change", applyTheme);

// The top bar's light/dark switch. Until it's pressed the page follows macOS;
// after that it keeps the choice (in this browser).
function renderThemeToggle() {
  const dark = document.documentElement.classList.contains("dark");
  const b = document.getElementById("theme-toggle");
  b.replaceChildren(icon(dark ? "sun" : "moon"));
  b.title = dark ? "Switch to light mode" : "Switch to dark mode";
  b.setAttribute("aria-label", b.title);
}

// ---- top bar ------------------------------------------------------------------

function renderTop() {
  const s = ui.state, b = s.bot;
  const on = botOn();
  const where = b.running ? "online in Slack" : b.elsewhere ? "online (started in another Terminal)" : "offline";
  document.getElementById("bot-status").replaceChildren(
    h("span", { class: `dot${on ? " on" : ""}`, "aria-hidden": "true" }), agentLogo(),
    h("span", {}, h("span", { class: "state" }, Agent()), ` is ${where}`));
  const toggle = document.getElementById("bot-toggle");
  toggle.replaceChildren(icon(b.running ? "stop" : "play"), b.running ? "Stop" : "Start");
  toggle.title = b.running ? `Take ${s.agent} offline` : `Bring ${s.agent} online in Slack`;
  toggle.hidden = b.elsewhere && !b.running;
}

async function toggleBot() {
  const toggle = document.getElementById("bot-toggle");
  toggle.disabled = true;
  try {
    if (ui.state.bot.running) {
      toggle.lastChild.textContent = "Stopping…";
      await post("/api/bot/stop");
    } else {
      await startBot();
    }
  } catch (e) {
    fail(e);
  } finally {
    toggle.disabled = false;
    await refresh();
  }
}

async function startBot() {
  const r = await post("/api/bot/start");
  if (r.elsewhere) {
    const ok = await confirmDialog(
      `${Agent()} is already running somewhere else`,
      "It looks like it was started in another Terminal (./run.sh). Two copies split Slack's messages " +
        "between them, so the demo misbehaves. Stop the other one first.",
      "Start anyway");
    if (ok) await post("/api/bot/start", { force: true });
  }
}

// ---- sidebar ------------------------------------------------------------------

function renderSidebar() {
  const list = document.getElementById("demo-list");
  const demos = ui.state.demos;
  const mine = demos.filter((d) => !d.example);
  const samples = demos.filter((d) => d.example);
  if (samples.some((d) => d.id === ui.selected)) ui.samplesOpen = true;

  const item = (d) => h("button", {
    type: "button", class: `demo-item${d.hidden ? " muted" : ""}`, "data-id": d.id,
    "aria-current": d.id === ui.selected ? "page" : false, onclick: () => select(d.id),
    title: d.hidden ? `${d.name} (muted)` : d.name,
  },
    h("span", { class: "name" }, d.name),
    d.hidden && h("span", { class: "tag" }, "Muted"),
    d.problems > 0 && h("span", { class: "flag", title: "Something's missing" }, h("span", { class: "visually-hidden" }, "Needs a fix")));

  const kids = [];
  const groups = new Map();
  for (const d of mine) {
    if (!groups.has(d.customer)) groups.set(d.customer, []);
    groups.get(d.customer).push(d);
  }
  for (const [customer, ds] of groups) {
    kids.push(h("div", { class: "group" }, h("div", { class: "group-head" }, customer || "No customer"), ds.map(item)));
  }
  if (!mine.length) {
    kids.push(h("div", { class: "group" }, h("div", { class: "group-head" }, "Your demos"),
      h("div", { class: "none" }, "None yet. Press New demo to build one.")));
  }
  if (samples.length) {
    kids.push(h("div", { class: "group" },
      h("button", {
        type: "button", class: "group-head toggle", "aria-expanded": String(ui.samplesOpen),
        onclick: () => { ui.samplesOpen = !ui.samplesOpen; localStorage.samplesOpen = ui.samplesOpen ? "1" : ""; renderSidebar(); },
      }, h("span", {}, "Samples"), icon(ui.samplesOpen ? "down" : "chevron", "icon tiny")),
      ui.samplesOpen && samples.map(item)));
  }
  list.replaceChildren(...kids);

  const trashRow = document.getElementById("trash-row");
  trashRow.hidden = !ui.state.trash;
  trashRow.replaceChildren(icon("trash"), h("span", { class: "name" }, "Recently deleted"),
    h("span", { class: "count" }, ui.state.trash || ""));
}

function select(id) {
  ui.selected = id;
  history.replaceState(null, "", id ? `#${encodeURIComponent(id)}` : location.pathname);
  renderSidebar();
  loadPage();
  document.getElementById("page").scrollTop = 0;
}

// Up/down moves through the list, like the terminal UI.
document.getElementById("sidebar").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...document.querySelectorAll(".demo-item")];
  const i = items.indexOf(document.activeElement);
  if (i < 0) return;
  const next = items[Math.min(items.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))];
  e.preventDefault();
  select(next.dataset.id);
  document.querySelector(`.demo-item[data-id="${CSS.escape(next.dataset.id)}"]`)?.focus();
});

// ---- the page -----------------------------------------------------------------

let pageSeq = 0;
async function loadPage() {
  const seq = ++pageSeq;
  const id = ui.selected;
  if (!id || !demoById(id)) {
    ui.page = null;
    renderPage();
    return;
  }
  try {
    const page = await api(`/api/demos/${encodeURIComponent(id)}`);
    if (seq !== pageSeq) return;
    ui.page = page;
    renderPage();
  } catch (e) {
    fail(e);
  }
}

function renderPage() {
  const main = document.getElementById("page");
  const scroll = main.scrollTop;
  // Keep any ticked action options across a re-render.
  const ticked = new Set([...main.querySelectorAll("input[data-flag]:checked")].map((b) => `${b.dataset.action} ${b.dataset.flag}`));
  main.replaceChildren(h("div", { class: "page-inner" }, ...pageContent().filter(Boolean)));
  main.querySelectorAll("input[data-flag]").forEach((b) => { b.checked = ticked.has(`${b.dataset.action} ${b.dataset.flag}`); });
  main.scrollTop = scroll;
}

function pageContent() {
  const d = ui.page;
  if (!d || d.id !== ui.selected) {
    if (ui.state.demos.length) return [];
    return [h("div", { class: "empty-state" },
      h("h1", {}, "No demos yet"),
      h("p", {}, "Claude Code asks about your customer and story, then writes the demo for you."),
      btn("New demo", newDemo, "btn primary large"))];
  }
  const head = h("header", { class: "page-head" },
    h("p", { class: "eyebrow" }, h("span", {}, d.example ? "Sample" : d.customer),
      ...(d.kind ? d.kind.split(" · ") : []).map((k) => [h("span", { "aria-hidden": "true" }, "·"),
        h("span", { class: "surface" }, SURFACE_LOGO[k] && logo(SURFACE_LOGO[k], "sm"), k)])),
    h("h1", {}, d.name),
    d.summary && h("p", { class: "summary" }, d.summary));
  return [head, readySection(d), presentSection(d), docsSection(d), moreSection(d)];
}

// ---- 1. Get ready: what has to be true before you present ---------------------

function readyItems(d) {
  const s = ui.state, items = [];
  if (d.errors.length) {
    const more = d.errors.length > 1 ? ` (and ${d.errors.length - 1} more)` : "";
    items.push({ done: false, title: "Something's missing", sub: `${d.errors[0]}${more}.`,
      action: (primary) => btn("See what", checkDialog, primary ? "btn primary" : "btn") });
  }
  const featureName = { slack_code: "Slack Code", tag: "In-thread tasks" };
  for (const key of d.features_off_keys || []) {
    items.push({ done: false, title: `Turn on ${featureName[key]}`,
      sub: `It's off for ${s.agent}, so this demo won't start.`,
      action: (primary) => btn("Turn on", () => turnOnFeature(key), primary ? "btn primary" : "btn") });
  }
  if (d.actions.length) items.push(sceneItem(d, d.actions[0]));
  if (d.startable) {
    const on = botOn();
    items.push({ done: on, logo: agentLogo(), title: on ? `${Agent()} is online` : `Bring ${s.agent} online`,
      sub: on ? (s.bot.running ? "It answers for every demo." : "Started in another Terminal.")
        : "Start it once. It answers for every demo, so leave it running.",
      action: (primary) => !on && btn([icon("play"), "Start"], toggleBot, primary ? "btn primary" : "btn") });
  }
  if (d.hidden && d.routes) {
    items.push({ done: false, title: "Unmute this demo",
      sub: `It's muted, so ${s.agent} ignores its phrase.`,
      action: (primary) => btn("Unmute", () => setResponds(d, true), primary ? "btn primary" : "btn") });
  }
  return items;
}

function sceneItem(d, a) {
  const busy = !!ui.state.running;
  const done = !!(a.last && a.last.ok) && !a.running;
  const failed = a.last && !a.last.ok && !a.running;
  let status = null;
  if (a.running) status = h("div", { class: "live-line", id: "live-line" }, "Working on it…");
  else if (failed) status = h("div", { class: "status bad" }, `Didn't finish ${ago(a.last.started)}. `, link("See why", () => showOutput(d, a)));
  else if (done) {
    status = h("div", { class: "status" }, `Done ${ago(a.last.started)}`,
      a.has_output && [" · ", link("Show output", () => showOutput(d, a))]);
  }
  const extras = [];
  if (a.options.length) {
    extras.push(h("div", { class: "options" }, a.options.map((o) =>
      h("label", {}, h("input", { type: "checkbox", "data-flag": o.flag, "data-action": a.id }), o.label))));
  }
  const others = d.actions.slice(1);
  if (others.length) {
    extras.push(h("div", { class: "row-links" }, others.map((x) => h("span", {},
      link(x.label, () => startAction(d, x), x.destructive),
      x.running && h("span", { class: "status" }, " Running…"),
      !x.running && x.last && !x.last.ok && h("span", { class: "status bad" }, " didn't finish"),
      !x.running && x.has_output && !x.preview && h("span", { class: "status" }, " · ", link("output", () => showOutput(d, x))),
    ))));
  }
  return { done, running: a.running, title: a.step || "Set the scene", sub: a.note, status, extras,
    action: (primary) => btn(a.running ? "Working…" : done ? `${a.label} again` : a.label,
      () => startAction(d, a), primary ? "btn primary" : "btn", { disabled: a.running || busy, title: a.note || "" }) };
}

function readySection(d) {
  const items = readyItems(d);
  if (!items.length) return null;
  const next = items.findIndex((x) => !x.done);
  const left = items.filter((x) => !x.done).length;
  const aside = left ? h("span", { class: "section-aside" }, `${items.length - left} of ${items.length} done`)
    : h("span", { class: "section-aside good" }, icon("check", "icon tiny"), "All set");
  const rows = items.map((x, i) => {
    const mark = x.running ? h("span", { class: "mark busy", "aria-hidden": "true" })
      : h("span", { class: `mark${x.done ? " done" : ""}${i === next ? " next" : ""}`, "aria-hidden": "true" }, x.done && icon("check"));
    return h("div", { class: `ready-row${x.done ? " done" : ""}` }, mark,
      h("div", { class: "ready-body" },
        h("div", { class: "ready-title" }, x.logo, x.title, x.done && h("span", { class: "visually-hidden" }, " (done)")),
        x.sub && h("div", { class: "ready-sub" }, x.sub),
        x.status, ...(x.extras || [])),
      // Step buttons are all outlined; the ring on the next step's circle shows where you are.
      h("div", { class: "ready-action" }, x.action(false)));
  });
  return section("Get ready", aside, rows);
}

async function turnOnFeature(key) {
  try {
    const r = await post("/api/settings", { [key === "tag" ? "tag" : "slack_code"]: true });
    toast(r.restarting ? `Turned it on. Restarting ${ui.state.agent}…` : "Turned it on.");
  } catch (e) {
    fail(e);
  }
  await refresh();
}

// ---- 2. Present: what you do in front of the customer ------------------------

function presentSection(d) {
  const s = ui.state;
  const ready = readyItems(d).every((x) => x.done);
  const open = (d.startable ? d.channels.slice(0, 2) : d.channels).map((c) =>
    btn([logo("slack", "sm"), `Open #${c}`, icon("out")], () => openChannel(c), "btn"));
  if (!d.startable) {
    if (!open.length) return null;
    return section("Present", openInControl(), [h("div", { class: "present" },
      h("p", { class: "present-where" }, d.channels.length > 1
        ? "This story is told in Slack messages, across these channels." : "This story is told in Slack messages. Open its channel to begin."),
      h("div", { class: "present-actions" }, open))]);
  }
  const where = d.where.replace(/ with$/, ", type:").replace("the bot", `@${s.agent}`);
  return section("Present", open.length ? openInControl() : null, [h("div", { class: "present" },
    h("p", { class: "present-where" }, where),
    h("button", { type: "button", class: "phrase", title: "Copy", onclick: () => copyTrigger(d) },
      agentLogo(), h("span", { class: "at" }, `@${s.agent} `), d.trigger),
    h("div", { class: "present-actions" },
      btn("Copy phrase", () => copyTrigger(d), ready ? "btn primary" : "btn"), ...open),
    !ready && h("p", { class: "present-note" }, `Finish getting ready first, or ${s.agent} won't answer.`))]);
}

async function copyTrigger(d) {
  try {
    await navigator.clipboard.writeText(d.trigger);
    toast(`Copied. In Slack, type @${ui.state.agent}, pick it, then paste.`);
  } catch {
    toast("Couldn't copy. Select the phrase and copy it by hand.", "bad");
  }
}

// Where "Open #channel" goes: the Slack app or a browser tab. Remembered in this browser.
const openIn = () => localStorage.openIn === "browser" ? "browser" : "app";

async function openChannel(name) {
  // Open the tab now, while the click still counts as the user's, then point it at Slack.
  const tab = openIn() === "browser" ? window.open("about:blank", "_blank") : null;
  try {
    const { url, web_url } = await api(`/api/channel/${encodeURIComponent(name)}`);
    if (tab) tab.location.href = web_url;
    else location.href = url;
  } catch (e) {
    tab?.close();
    fail(e);
  }
}

function openInControl() {
  const seg = h("div", { class: "segmented small", role: "group", "aria-label": "Open channels in" });
  const paint = () => seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === openIn())));
  for (const [v, label] of [["app", "App"], ["browser", "Browser"]]) {
    seg.append(h("button", { type: "button", "data-v": v, title: v === "app" ? "Open channels in the Slack app" : "Open channels in a browser tab",
      onclick: () => { localStorage.openIn = v; paint(); } }, label));
  }
  paint();
  return h("span", { class: "section-aside open-in" }, "Open in", seg);
}

// ---- 3. Docs -------------------------------------------------------------------

function docKind(path) {
  const ext = path.split(".").pop().toLowerCase();
  return { md: "Document", markdown: "Document", html: "Web page", htm: "Web page", png: "Image", jpg: "Image",
    jpeg: "Image", gif: "Image", pdf: "PDF", txt: "Text" }[ext] || "File";
}

function docsSection(d) {
  if (!d.docs.length) return null;
  return section("Docs", null, d.docs.map((doc) => doc.markdown
    ? navRow(doc.label, docKind(doc.path), () => openDoc(d, doc))
    : navRow(doc.label, docKind(doc.path), null, { href: `/files/${doc.path}`, external: true })));
}

// ---- 4. More: the rarely-touched things --------------------------------------

function moreSection(d) {
  const rows = [];
  if (d.routes) rows.push(navRow("Trigger phrases", d.hidden ? "Muted" : `${d.phrases.length + 1} phrases`, () => phrasesDialog(d)));
  if (d.github) rows.push(navRow([logo("github"), "GitHub pull request"], githubValue(d), () => githubDialog(d)));
  const out = [];
  if (rows.length) out.push(section("More", null, rows));
  if (!d.example) out.push(section(null, null, [navRow("Delete demo…", null, () => deleteDemo(d), { danger: true })], "tail"));
  return out;
}

function phrasesDialog(d) {
  const agent = ui.state.agent;
  const toggle = h("input", { type: "checkbox", role: "switch", checked: !d.hidden, "aria-label": `${agent} responds to this demo`,
    onchange: async (e) => { await setResponds(d, e.target.checked); d = ui.page?.id === d.id ? ui.page : d; } });
  const words = !d.phrases.length
    ? h("p", { class: "caption" }, "Also answers any build request that no other demo claims.")
    : h("div", {}, h("p", { class: "caption" }, d.task_words.length
        ? `It also opens when an @-mention has one of these and a task word (${d.task_words.join(", ")}…):`
        : "It also opens when an @-mention has one of these:"),
      h("ul", { class: "phrases" }, d.phrases.map((p) => h("li", {}, p))));
  const input = h("input", { type: "text", placeholder: d.trigger || "implement the homepage redesign", autocomplete: "off" });
  const result = h("p", { class: "route-result", "aria-live": "polite" });
  wireRouteTest(input, result);
  openDialog([
    h("h3", {}, "Trigger phrases"),
    h("div", { class: "rows" }, split(`${Agent()} responds to this demo`,
      "Turn off to mute it. Nothing is deleted.", h("label", { class: "switch" }, toggle))),
    h("h4", {}, "The phrase"),
    h("div", { class: "phrase static" }, h("span", { class: "at" }, `@${agent} `), d.trigger),
    words,
    d.instead && h("p", { class: "caption", style: "margin-top:10px" },
      `${d.hidden ? "While it's muted" : "If you mute it"}, the phrase ${d.instead} instead.`),
    h("h4", {}, "Try other wording"),
    input, result,
    buttons(btn("Done", closeDialog, "primary")),
  ], { cls: "wide" });
}

function wireRouteTest(input, result) {
  let seq = 0, timer;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const n = ++seq;
      try {
        const r = await api(`/api/route?phrase=${encodeURIComponent(input.value)}`);
        if (n === seq) result.textContent = r.explanation;
      } catch (e) {
        result.textContent = e.message;
      }
    }, 150);
  });
}

// A settings-style row: what it is on the left, the control on the right.
function split(title, sub, control) {
  return h("div", { class: "row-split" },
    h("div", { class: "grow" }, h("div", { class: "row-title" }, title), sub && h("div", { class: "row-sub" }, sub)),
    control);
}

async function setResponds(d, on) {
  try {
    await post(`/api/demos/${encodeURIComponent(d.id)}/responds`, { on });
    toast(on ? `${Agent()} responds to “${d.name}” again.`
      : `Muted “${d.name}”. ${Agent()} ignores its phrase until you unmute it.`);
  } catch (e) {
    fail(e);
  }
  await refresh();
}


// ---- actions ------------------------------------------------------------------

async function startAction(d, a) {
  if (ui.state.running) {
    toast("Hang on, the last action is still running.", "bad");
    return;
  }
  const flags = [...document.querySelectorAll(`input[data-action="${CSS.escape(a.id)}"]:checked`)].map((b) => b.dataset.flag);
  const label = a.label.replace(/…$/, "");
  if (a.destructive || a.confirm) {
    if (!(await confirmDialog(`${label}?`, a.confirm || "This changes things in Slack.", label, a.destructive))) return;
  } else if (a.last && a.last.ok && a.repeat_warning) {
    if (!(await confirmDialog(`${a.label} again?`, `Last done ${ago(a.last.started)}. ${a.repeat_warning}`, `${a.label} again`))) return;
  }
  try {
    await post(`/api/demos/${encodeURIComponent(d.id)}/run`, { action: a.id, flags });
  } catch (e) {
    fail(e);
    return;
  }
  if (a.preview) showOutput(d, a);
}

async function showOutput(d, a) {
  const log = h("pre", { class: "log", "aria-live": "polite" });
  const status = h("p", { class: "status", style: "margin-top:8px" });
  const note = a.note || (a.preview ? "Nothing in Slack changes." : "");
  openDialog([
    h("h3", {}, `${a.label}: ${d.name}`),
    note && h("p", { class: "caption" }, note),
    log, status,
    buttons(btn("Done", closeDialog, "primary")),
  ], { cls: "wide" });
  const o = ui.output = { demo: d.id, action: a.id, log, status, lines: 0, finished: null, pending: [] };
  outputStatus(null, true);
  try {
    const out = await api(`/api/demos/${encodeURIComponent(d.id)}/output/${encodeURIComponent(a.id)}`);
    if (ui.output !== o) return;
    // Lines may have streamed in while this was on its way; add only the ones still missing.
    out.lines.forEach((line, i) => addOutputLine(line, i + 1));
    o.pending.forEach(([line, n]) => addOutputLine(line, n));
    o.pending = null;
    if (o.finished != null) outputStatus(o.finished, false);
    else outputStatus(out.code, out.running);
  } catch (e) {
    fail(e);
  }
}

function addOutputLine(line, n, streamed = false) {
  const o = ui.output;
  if (streamed && o.pending) {  // still fetching what came before; add these after it
    o.pending.push([line, n]);
    return;
  }
  if (n <= o.lines) return;
  o.lines = n;
  const atEnd = o.log.scrollHeight - o.log.scrollTop - o.log.clientHeight < 30;
  o.log.append(plain(line) + "\n");
  if (atEnd) o.log.scrollTop = o.log.scrollHeight;
}

function outputStatus(code, running) {
  const o = ui.output;
  if (!o) return;
  let text = "", cls = "status";
  if (running) text = "Running…";
  else if (code === 0) [text, cls] = ["Finished.", "status good"];
  else if (code != null) [text, cls] = [`Didn't finish (exit ${code}). The lines above say why.`, "status bad"];
  if (!o.lines && !running) text = `It didn't print anything. ${text}`;
  o.status.className = cls;
  o.status.textContent = text;
}

async function deleteDemo(d) {
  let plan;
  try {
    plan = await api(`/api/demos/${encodeURIComponent(d.id)}/delete-plan`);
  } catch (e) {
    fail(e);
    return;
  }
  const n = plan.move.length, kept = plan.kept.length;
  let body = `Its ${n} file${n === 1 ? "" : "s"} move to Recently deleted, where you can restore them. Nothing in Slack changes.`;
  if (kept) body += ` ${kept} file${kept === 1 ? "" : "s"} another demo uses stay where they are.`;
  if (!(await confirmDialog(`Delete “${d.name}”?`, body, "Delete", true))) return;
  try {
    const r = await post(`/api/demos/${encodeURIComponent(d.id)}/delete`);
    toast(`Deleted “${d.name}”. Restore it from Recently deleted in the sidebar.` +
      (r.bot_running ? " Restart the bot so it lets go of this demo." : ""), "", 8000);
    ui.selected = null;
    await refresh();
  } catch (e) {
    fail(e);
  }
}

// ---- docs ---------------------------------------------------------------------

async function openDoc(d, doc) {
  let text;
  try {
    const res = await fetch(`/files/${doc.path}`);
    if (!res.ok) throw new Error(`Can't find ${doc.path}.`);
    text = await res.text();
  } catch (e) {
    fail(e);
    return;
  }
  const md = h("div", { class: "md" });
  md.innerHTML = markdown(text, doc.path.split("/").slice(0, -1).join("/"));
  openDialog([
    !/^#\s/.test(text.trimStart()) && h("h3", {}, `${doc.label}: ${d.name}`), md,
    buttons(h("a", { class: "left", href: `/files/${doc.path}`, target: "_blank", rel: "noopener" }, "Open as plain text ↗"),
      btn("Done", closeDialog, "primary")),
  ], { cls: "doc" });
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(s, dir) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    href = href.replace(/&amp;/g, "&");
    if (/^(javascript|data|vbscript):/i.test(href)) return label;
    if (!/^[a-z]+:|^#|^\//i.test(href)) href = `/files/${dir ? dir + "/" : ""}${href}`;
    return `<a href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<strong>${a || b}</strong>`);
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|\W)_([^_\s][^_]*)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

function markdown(src, dir) {
  const lines = src.replace(/\r/g, "").split("\n");
  const out = [];
  let i = 0;
  const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      i++;
    } else if (/^#{1,6}\s/.test(line)) {
      const n = line.match(/^#+/)[0].length;
      out.push(`<h${n}>${inline(line.replace(/^#+\s*/, ""), dir)}</h${n}>`);
      i++;
    } else if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      out.push("<hr>");
      i++;
    } else if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-+/.test(lines[i + 1] || "")) {
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      out.push("<table><thead><tr>" + head.map((c) => `<th>${inline(c, dir)}</th>`).join("") + "</tr></thead><tbody>" +
        rows.map((r) => "<tr>" + r.map((c) => `<td>${inline(c, dir)}</td>`).join("") + "</tr>").join("") + "</tbody></table>");
    } else if (/^\s*([-*+]|\d+[.)])\s/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s/.test(lines[i])) {
        let item = lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, "");
        for (i++; i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s/.test(lines[i]); i++) item += " " + lines[i].trim();
        items.push(`<li>${inline(item, dir)}</li>`);
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else if (/^>\s?/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i++) quote.push(lines[i].replace(/^>\s?/, ""));
      out.push(`<blockquote>${inline(quote.join(" "), dir)}</blockquote>`);
    } else if (!line.trim()) {
      i++;
    } else {
      const para = [];
      for (; i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\s*\||\s*([-*+]|\d+[.)])\s)/.test(lines[i]); i++) para.push(lines[i]);
      if (!para.length) para.push(lines[i++]);
      out.push(`<p>${inline(para.join(" "), dir)}</p>`);
    }
  }
  return out.join("\n");
}
// ---- GitHub PR tab ------------------------------------------------------------

function githubLoad(d) {
  if (ui.github[d.id] !== undefined) return;
  ui.github[d.id] = "loading";
  api(`/api/demos/${encodeURIComponent(d.id)}/github`)
    .then((r) => { ui.github[d.id] = r; })
    .catch((e) => { ui.github[d.id] = { error: e.message }; })
    .finally(() => {
      if (ui.selected === d.id) renderPage();
      if (ui.ghDialog === d.id) githubDialog(d);
    });
}

function githubValue(d) {
  githubLoad(d);
  const st = ui.github[d.id];
  if (!st || st === "loading") return "…";
  if (st.error) return "Can't check";
  if (st.connected) return "On";
  if (st.exists && st.pr_url) return "Not connected";
  return "Off";
}

function githubDialog(d) {
  githubLoad(d);
  openDialog([
    h("h3", {}, "GitHub pull request"),
    h("p", { class: "caption" }, "Optional. Shows a real GitHub PR in the code channel's Code tab instead of the scripted diff. " +
      "If GitHub isn't connected in Slack, the demo falls back to the diff by itself."),
    ...githubEl(d),
    buttons(btn("Done", closeDialog, "primary")),
  ], { cls: "wide", onClose: () => { ui.ghDialog = null; } });
  ui.ghDialog = d.id;
}

function githubEl(d) {
  const st = ui.github[d.id];
  if (!st || st === "loading") return [h("p", { class: "status" }, "Checking GitHub…")];
  const go = (what) => githubDo(d, st, what);
  const again = () => { delete ui.github[d.id]; githubDialog(d); };
  const repo = `${st.owner}/${st.repo}`;
  const ext = (label, href) => h("a", { class: "btn", href, target: "_blank", rel: "noopener" }, label, icon("out"));
  let title, sub, main = [], extra = [];
  if (st.error) {
    title = "Couldn't check GitHub";
    sub = st.error;
    main = [btn("Check again", again)];
  } else if (st.connected) {
    title = "On";
    sub = `The demo shows ${repo} PR #${st.pr_number}.`;
    main = [ext("View PR", st.pr_url)];
    extra = [link("Reset the PR's code…", () => githubSetup(d, st)), link("Turn off", () => go("disconnect"))];
  } else if (st.exists && st.pr_url) {
    title = "Ready, but not in use";
    sub = `${repo} has draft PR #${st.pr_number}. Turn it on to show it in the demo.`;
    main = [btn("Turn on", () => go("connect"), "btn primary"), ext("View PR", st.pr_url)];
    extra = [link("Reset the PR's code…", () => githubSetup(d, st))];
  } else if (st.exists) {
    title = "Off";
    sub = `${repo} exists but has no PR for this demo.`;
    main = [btn("Create the PR…", () => githubSetup(d, st), "btn primary")];
  } else {
    title = "Off";
    sub = "Creates a public repo with this demo's code and a draft PR, then uses it.";
    main = [btn("Set up…", () => githubSetup(d, st), "btn primary")];
  }
  if (st.exists) extra.push(h("a", { href: st.repo_url, target: "_blank", rel: "noopener" }, "View repo ↗"),
    link("Delete the repo…", () => go("delete"), true));
  return [
    h("div", { class: "rows" }, split(title, sub, h("div", { class: "row" }, main))),
    extra.length && h("div", { class: "row", style: "margin-top:12px" }, extra),
  ];
}

async function githubDo(d, st, what) {
  if (what === "delete" && !(await confirmDialog(`Delete ${st.owner}/${st.repo} on GitHub?`,
    "This deletes the repo and its PRs on GitHub for good, and turns the demo back to its scripted diff. " +
      "Other demos using this repo lose their PR tab too.", "Delete repo", true))) return githubDialog(d);
  try {
    await post(`/api/demos/${encodeURIComponent(d.id)}/github/${what}`);
    if (what === "delete") toast(`Deleted ${st.owner}/${st.repo}.`);
  } catch (e) {
    fail(e);
  }
  delete ui.github[d.id];
  renderPage();
  githubDialog(d);
}

async function githubSetup(d, st) {
  const reset = !!(st.exists && st.pr_url && st.owner);
  const log = h("pre", { class: "log", hidden: true });
  const status = h("p", { class: "status" });
  const owners = h("div", {}, h("p", { class: "caption" }, "Looking up your GitHub accounts…"));
  const yes = btn(reset ? "Reset code" : "Create", null, "primary", { disabled: !reset });
  const no = btn("Cancel", closeDialog);
  let done = false;
  openDialog([
    h("h3", {}, `GitHub PR tab: ${d.name}`),
    h("p", {}, reset
      ? `Puts the code in ${st.owner}/${st.repo} PR #${st.pr_number} back to the demo's original two commits (the first ` +
        "version and the fix). Anything else pushed to the PR's branch is replaced. The PR's open/closed state and its " +
        "comments aren't changed."
      : "Puts this demo's code in a public GitHub repo: the starting files on the main branch, and a draft PR with two " +
        "commits, the first version and the fix. An existing repo or PR is reused; the PR's branch is rewritten to match the demo."),
    !reset && h("h4", {}, "Create it under"),
    !reset && h("p", { class: "caption" }, "The Slack Code GitHub App must be installed on this organization."),
    !reset && owners,
    log, status,
    buttons(no, yes),
  ], { cls: "wide", onClose: () => { delete ui.github[d.id]; if (ui.selected === d.id) renderPage(); } });
  ui.githubLog = { demo: d.id, log, finish: null };

  if (!reset) {
    try {
      const r = await api("/api/github/owners");
      if (!r.owners.length) {
        owners.replaceChildren(h("p", { class: "status bad" }, "Couldn't reach GitHub. Check your connection and try again."));
      } else {
        owners.replaceChildren(h("div", { class: "rows" }, r.owners.map((o, i) => h("label", { class: "choice" },
          h("input", { type: "radio", name: "owner", value: o, checked: i === 0 }),
          h("span", {}, o, h("span", { class: "note" }, `/${st.repo}`)),
          h("span", { class: "row-sub", style: "margin-left:auto" }, o === r.me ? "personal account: PR tabs need an organization" : "organization")))));
        yes.disabled = false;
      }
    } catch (e) {
      owners.replaceChildren(h("p", { class: "status bad" }, e.message));
    }
  }

  yes.onclick = async () => {
    if (done) return closeDialog();
    const owner = reset ? st.owner : dialog.querySelector('input[name="owner"]:checked')?.value;
    if (!owner) return;
    dialog.querySelectorAll('input[name="owner"]').forEach((r) => { r.disabled = true; });
    log.hidden = false;
    yes.disabled = no.disabled = true;
    status.className = "status";
    status.textContent = "Working on it…";
    ui.githubLog.finish = (ok, prUrl, error) => {
      no.disabled = false;
      if (ok) {
        done = true;
        log.append(`PR: ${prUrl}\n`);
        const same = reset && prUrl === st.pr_url && st.connected;
        status.className = "status good";
        status.textContent = same ? "Done. New code channels show the reset PR; no restart needed."
          : "Done. Restart the bot so the demo picks up the PR tab.";
        yes.textContent = "Done";
        yes.disabled = false;
        no.hidden = true;
      } else {
        log.append(`✗ ${error}\n`);
        status.className = "status bad";
        status.textContent = "Stopped. The line above says why; fix it and press Try again.";
        yes.textContent = "Try again";
        yes.disabled = false;
        dialog.querySelectorAll('input[name="owner"]').forEach((r) => { r.disabled = false; });
      }
    };
    try {
      await post(`/api/demos/${encodeURIComponent(d.id)}/github/setup`, { owner });
    } catch (e) {
      ui.githubLog.finish(false, null, e.message);
    }
  };
  // While it's working, Escape mustn't close the dialog.
  ui.githubLog.busy = () => no.disabled;
}

// ---- Settings -----------------------------------------------------------------

async function settingsDialog(selected) {
  let s;
  try {
    s = await api("/api/settings");
  } catch (e) {
    fail(e);
    return;
  }
  const pick = typeof selected === "string" ? selected : s.current;
  const code = h("input", { type: "checkbox", role: "switch", "aria-label": "Slack Code", checked: s.features.slack_code });
  const tag = h("input", { type: "checkbox", role: "switch", "aria-label": "In-thread tasks", checked: s.features.tag });
  const choices = s.personas.map((p) => h("label", { class: "choice" },
    h("input", { type: "radio", name: "persona", value: p.slug, checked: p.slug === pick }),
    agentLogo(`${p.slack_name} ${p.name}`), h("span", { class: "grow" }, p.slack_name),
    p.slug === s.current ? h("span", { class: "pill" }, "Current")
      : !p.builtin && h("button", { type: "button", class: "link danger row-del",
          onclick: (e) => { e.preventDefault(); e.stopPropagation(); deletePersona(p); } }, "Delete…")));
  openDialog([
    h("h3", {}, "Settings"),
    h("p", { class: "caption" }, "One bot runs every demo, so these apply to all of them."),
    h("h4", {}, "Appears in Slack as"),
    h("div", { class: "rows" }, choices),
    h("p", { style: "margin:10px 0 0" }, link("New persona…", newPersonaDialog)),
    s.mismatch && h("div", { class: "warning", style: "margin-top:10px" }, s.mismatch),
    h("h4", {}, "Features"),
    h("div", { class: "rows" },
      split("Slack Code", "Build and fix requests open a code channel.", h("label", { class: "switch" }, code)),
      split("In-thread tasks (Claude Tag)", "Claude Tag phrases run a checklist in the thread.", h("label", { class: "switch" }, tag))),
    s.app_settings && h("h4", {}, "Picture"),
    s.app_settings && h("p", { class: "caption" }, "Slack doesn't let apps change their own picture, so upload it in your app's settings. ",
      h("a", { href: s.app_settings, target: "_blank", rel: "noopener" }, "Open app settings ↗")),
    h("p", { class: "caption", style: "margin-top:14px" }, "Applying restarts the bot if it's running. A new name shows in Slack within about 10 seconds."),
    buttons(h("span", { class: "left" }, link("Check setup…", checkDialog)), btn("Cancel", closeDialog), btn(s.bot_running ? "Apply & restart" : "Apply", async () => {
      const persona = dialog.querySelector('input[name="persona"]:checked')?.value || null;
      try {
        const r = await post("/api/settings", { persona, slack_code: code.checked, tag: tag.checked });
        closeDialog();
        if (r.renamed) toast(`The bot now appears as ${r.renamed}. Upload its picture in your app settings.`, "", 8000);
        else if (r.restarting) toast("Restarting the bot…");
      } catch (e) {
        fail(e);
      }
      refresh();
    }, "primary")),
  ]);
}

async function deletePersona(p) {
  const ok = await confirmDialog(`Delete the ${p.slack_name} persona?`,
    `It disappears from this list. Its file is kept in .trash/personas/ in case you want it back.`, "Delete", true);
  if (ok) {
    try {
      await post(`/api/personas/${encodeURIComponent(p.slug)}/delete`);
      toast(`Deleted the ${p.slack_name} persona.`);
    } catch (e) {
      fail(e);
    }
  }
  settingsDialog();
}

function newPersonaDialog() {
  const name = h("input", { type: "text", id: "p-name", placeholder: "GitHub Copilot", autocomplete: "off" });
  const maker = h("input", { type: "text", id: "p-maker", placeholder: "GitHub", autocomplete: "off" });
  const err = h("p", { class: "error-text" });
  const create = async () => {
    try {
      const { slug } = await post("/api/personas", { name: name.value, maker: maker.value });
      settingsDialog(slug);
    } catch (e) {
      err.textContent = e.message;
    }
  };
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); create(); } },
    h("label", { class: "field", for: "p-name" }, "Name"), name,
    h("label", { class: "field", for: "p-maker" }, "Made by"), maker,
    err,
    buttons(btn("Cancel", () => settingsDialog()), h("button", { type: "submit", class: "primary" }, "Create")));
  openDialog([
    h("h3", {}, "New persona"),
    h("p", { class: "caption" }, "The agent your audience sees in Slack. It talks like the Claude persona, under its own name."),
    form,
  ]);
}

function checkList(items) {
  return h("ul", { class: "checks" }, items.map((c) => h("li", { class: c.ok ? "ok" : c.warn ? "warn" : "bad" },
    c.label, !c.ok && c.detail && h("span", { class: "detail" }, c.detail))));
}

function selfTestEl(r) {
  if (!r) return [h("p", { class: "caption" }, "Not run yet. It takes about 30 seconds and changes nothing.")];
  if (r.running) return [h("p", { class: "caption" }, "Running… (about 30 seconds)")];
  const when = r.at ? ` (${ago(r.at)})` : "";
  if (r.exit_code === 0) return [checkList([{ ok: true, label: `All ${r.passed} checks passed${when}` }])];
  return [checkList([{ ok: false, label: `${r.failed} of ${r.passed + r.failed} checks failed${when}` }]),
    r.problems && h("pre", { class: "log" }, r.problems.join("\n"))];
}

async function checkDialog() {
  let c;
  try {
    c = await api("/api/check");
  } catch (e) {
    fail(e);
    return;
  }
  const test = h("div", {}, ...selfTestEl(c.self_test));
  const run = link("Run the self-test", async () => {
    run.hidden = true;
    test.replaceChildren(...selfTestEl({ running: true }));
    try {
      await post("/api/self-test");
    } catch (e) {
      fail(e);
    }
  });
  run.hidden = !!c.self_test?.running;
  openDialog([
    h("h3", {}, "Check setup"),
    h("h4", {}, "This Mac"), checkList(c.setup),
    h("h4", {}, "Demos"),
    c.demos.length ? checkList(c.demos) : checkList([{ ok: true, label: `All ${c.count} demos have everything they need` }]),
    h("h4", {}, "Self-test"), test,
    buttons(h("span", { class: "left" }, run), btn("Done", closeDialog, "primary")),
  ], { cls: "wide" });
  ui.selfTest = { el: test, run };
}

async function trashDialog() {
  let entries;
  try {
    entries = await api("/api/trash");
  } catch (e) {
    fail(e);
    return;
  }
  const act = async (e, what) => {
    if (what === "forget" && !(await confirmDialog("Delete it for good?", "You can't undo this.", "Delete", true))) {
      return trashDialog();
    }
    try {
      const r = await post(`/api/trash/${encodeURIComponent(e.name)}/${what}`);
      if (what === "restore") {
        toast(`Restored “${e.demo_name}”.`);
        await refresh();
        if (demoById(r.demo_id)) select(r.demo_id);
      }
    } catch (err) {
      fail(err);
    }
    trashDialog();
  };
  openDialog([
    h("h3", {}, "Recently deleted"),
    entries.length
      ? h("ul", { class: "trash-list rows" }, entries.map((e) => h("li", {},
          h("strong", {}, e.demo_name), h("span", { class: "when" }, `deleted ${ago(e.deleted_at)}`),
          link("Delete now", () => act(e, "forget"), true), btn("Restore", () => act(e, "restore")))))
      : h("p", { class: "caption" }, "Nothing here. Deleted demos wait here until you restore them."),
    buttons(btn("Done", closeDialog, "primary")),
  ], { cls: "wide" });
}

// ---- activity drawer ----------------------------------------------------------

const activityLog = document.getElementById("activity-log");
const botLog = document.getElementById("bot-log");

function appendLog(el, node) {
  const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  el.querySelector(".empty")?.remove();
  el.append(node);
  while (el.childNodes.length > 3000) el.firstChild.remove();
  if (atEnd) el.scrollTop = el.scrollHeight;
}

function activityLine(entry) {
  const t = new Date(entry.at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return h("div", {}, h("span", { class: "time" }, `${t}  `), h("span", { class: entry.tone || "" }, entry.text));
}

function showActivity(tab = null) {
  const drawer = document.getElementById("activity");
  drawer.hidden = tab === false ? true : tab ? false : !drawer.hidden;
  if (tab && tab !== true) {
    for (const b of drawer.querySelectorAll("[data-tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
    activityLog.hidden = tab !== "log";
    botLog.hidden = tab !== "bot";
  }
}

document.querySelectorAll("#activity [data-tab]").forEach((b) => b.addEventListener("click", () => showActivity(b.dataset.tab)));
document.getElementById("activity-close").addEventListener("click", () => showActivity(false));

// ---- New demo -----------------------------------------------------------------

async function newDemo() {
  if (!ui.state.claude) {
    toast("Claude Code isn't installed, so it can't build a demo here.", "bad");
    return;
  }
  ui.newDemoIds = new Set(ui.state.demos.map((d) => d.id));
  let r;
  try {
    r = await post("/api/new-demo");
  } catch (e) {
    fail(e);
    return;
  }
  const cmd = h("div", { class: "cmd" }, r.command);
  openDialog([
    h("h3", {}, "New demo"),
    h("p", {}, r.opened
      ? "Claude Code is opening in a new Terminal window. It asks about your customer and story, then writes the demo. " +
        "When it's done, come back here and the demo shows up in the list."
      : "Open Terminal and paste this. Claude Code asks about your customer and story, then writes the demo. " +
        "When it's done, come back here and the demo shows up in the list."),
    !r.opened && cmd,
    buttons(!r.opened && btn("Copy", async () => {
      await navigator.clipboard.writeText(r.command).catch(() => {});
      toast("Copied.");
    }), btn("OK", closeDialog, "primary")),
  ]);
}

// ---- live updates -------------------------------------------------------------

let refreshing = null;
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      ui.state = await api("/api/state");
    } catch (e) {
      fail(e);
      return;
    } finally {
      refreshing = null;
    }
    if (ui.newDemoIds) {
      const added = ui.state.demos.find((d) => !ui.newDemoIds.has(d.id));
      if (added) {
        ui.newDemoIds = null;
        ui.selected = added.id;
        toast("Your new demo is ready.");
      }
    }
    const ids = ui.state.demos.map((d) => d.id);
    if (!ids.includes(ui.selected)) {
      ui.selected = ui.state.demos.find((d) => !d.example)?.id || ids[0] || null;
    }
    renderTop();
    renderSidebar();
    await loadPage();
  })();
  return refreshing;
}

function connect() {
  const es = new EventSource("/api/events");
  es.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "changed") refresh();
    else if (m.type === "activity") appendLog(activityLog, activityLine(m.entry));
    else if (m.type === "bot-log") appendLog(botLog, document.createTextNode(plain(m.line) + "\n"));
    else if (m.type === "notify") toast(m.text, m.tone);
    else if (m.type === "output") {
      appendLog(activityLog, h("div", {}, plain(m.line)));
      if (ui.output && ui.output.demo === m.demo && ui.output.action === m.action) addOutputLine(m.line, m.n, true);
      const live = document.getElementById("live-line");
      if (live && m.line.trim()) live.textContent = plain(m.line).slice(0, 140);
    } else if (m.type === "output-done") {
      if (ui.output && ui.output.demo === m.demo && ui.output.action === m.action) {
        ui.output.finished = m.code;
        outputStatus(m.code, false);
      }
      if (m.code !== 0 && !(ui.output && ui.output.demo === m.demo)) {
        const a = ui.page?.id === m.demo && ui.page.actions.find((x) => x.id === m.action);
        toast(`“${a ? a.label : m.action}” didn't finish. Click Show output to see why.`, "bad");
      }
    } else if (m.type === "github-log") {
      if (ui.githubLog && ui.githubLog.demo === m.demo) ui.githubLog.log.append(`• ${m.line}\n`);
    } else if (m.type === "github-done") {
      if (ui.githubLog && ui.githubLog.demo === m.demo && ui.githubLog.finish) ui.githubLog.finish(m.ok, m.pr_url, m.error);
    } else if (m.type === "self-test") {
      if (ui.selfTest) {
        ui.selfTest.el.replaceChildren(...selfTestEl(m.result));
        ui.selfTest.run.hidden = false;
        ui.selfTest.run.textContent = "Run it again";
      }
    }
  };
  // EventSource reconnects by itself; catch up on whatever changed meanwhile.
  es.onopen = () => refresh();
}

async function loadLogs() {
  try {
    const logs = await api("/api/logs");
    activityLog.replaceChildren(...(logs.activity.length ? logs.activity.map(activityLine)
      : [h("div", { class: "empty" }, "What you do here, and what your demos' actions print, shows up here.")]));
    botLog.replaceChildren(logs.bot.length ? document.createTextNode(logs.bot.map(plain).join("\n") + "\n")
      : h("div", { class: "empty" }, "The bot's output shows up here once you start it."));
  } catch (e) {
    fail(e);
  }
}

// ---- wiring -------------------------------------------------------------------

document.getElementById("bot-toggle").addEventListener("click", toggleBot);
document.getElementById("settings").addEventListener("click", () => settingsDialog());
document.getElementById("activity-toggle").addEventListener("click", () => showActivity());
document.getElementById("new-demo").addEventListener("click", newDemo);
document.getElementById("trash-row").addEventListener("click", trashDialog);
document.getElementById("settings").prepend(icon("gear"));
document.getElementById("activity-toggle").prepend(icon("list"));
document.getElementById("new-demo").prepend(h("span", { class: "new-icon" }, logo("claude")));
document.getElementById("theme-toggle").addEventListener("click", () => {
  setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark");
  renderThemeToggle();
});
darkQuery.addEventListener("change", renderThemeToggle);
applyTheme();
renderThemeToggle();
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !dialog.open && !document.getElementById("activity").hidden) showActivity(false);
});
window.addEventListener("focus", () => refresh());
// "Done 3 min ago" stays true without a reload.
setInterval(() => { if (!dialog.open && ui.page) renderPage(); }, 60000);

(async () => {
  await refresh();
  await loadLogs();
  connect();
  if (ui.state?.setup_errors.length) checkDialog();
})();
