// Claude Pet — a desktop companion that watches Claude Code work.
//
// Always-on-top frameless overlay (same pattern as the Codex avatar overlay)
// that tails ~/.claude/projects/**/*.jsonl transcripts and animates Sunny
// through the turn lifecycle: reading → thinking → working (per-step) →
// writing → done (with a macOS notification) → sleeping.
//
// Tracks EVERY active session at once (one row per session in the card) and
// stays unobtrusive: mouse events pass straight through the transparent
// window except when the cursor is over Sunny or the card.
//
// Run: npm run pet
// Claude-only by construction: it reads Claude Code transcripts and nothing else.

import { app, BrowserWindow, Notification, ipcMain, screen } from "electron";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const HOME = homedir();
const PROJECTS_DIR = join(HOME, ".claude", "projects");
const PET_DIR = join(HOME, ".claude", "pet");
const CONFIG_PATH = join(PET_DIR, "config.json");

// Your name, used in the pet's chatter ("extra nice, it's for <name>"). Set it
// in ~/.claude/pet/config.json as { "name": "Sam" }, or with CLAUDE_PET_NAME.
// Leave it unset and the pet simply never says a name.
function readOwnerName() {
  if (process.env.CLAUDE_PET_NAME) return process.env.CLAUDE_PET_NAME;
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (typeof raw?.name === "string" && raw.name.trim()) return raw.name.trim();
  } catch { /* no config yet, or unreadable — the pet just stays nameless */ }
  return null;
}
const WINDOW_STATE_FILE = join(PET_DIR, "window.json");
const CODEX_STATE_FILE = join(HOME, ".codex", ".codex-global-state.json");

const WIN_W = 340;
const WIN_H = 344;
const ACTIVE_WINDOW_MS = 15 * 60 * 1000;  // transcripts touched within this are shown
const DONE_QUIET_MS = 4000;               // text-only reply + this much quiet → turn finished
const SEED_TAIL_BYTES = 1536 * 1024; // big enough to usually reach the current turn's start
const SESSION_FILE_RE = /^[0-9a-f][0-9a-f-]{20,}\.jsonl$/; // main session transcripts only

let win = null;

// ---------------------------------------------------------------------------
// Transcript watcher — one state machine per active session
// ---------------------------------------------------------------------------

const offsets = new Map();  // file path → byte offset already parsed
const seeded = new Set();   // file paths whose first (possibly partial) line was skipped
const sessions = new Map(); // file path → session state

function newSession(file) {
  return {
    file,
    project: null,
    branch: null,
    phase: "reading",
    prompt: null,
    promptAt: null,
    doneAt: null,
    steps: 0,
    stepLabel: null,
    thought: null,
    lastMtime: 0,
    agentsUntil: 0,
    doneNotified: true,
  };
}

function snippet(text, max = 160) {
  if (!text) return null;
  const clean = String(text).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function stepLabelFor(name, input = {}) {
  const file = input.file_path || input.notebook_path;
  switch (name) {
    case "Bash": return snippet(input.description || input.command, 60);
    case "Read": return `read ${basename(file || "file")}`;
    case "Edit": return `edit ${basename(file || "file")}`;
    case "Write": return `write ${basename(file || "file")}`;
    case "Grep": return `search: ${snippet(input.pattern, 40)}`;
    case "Glob": return `find files: ${snippet(input.pattern, 40)}`;
    case "Agent": return `agent: ${snippet(input.description, 46)}`;
    case "Workflow": return "orchestrating agents";
    case "WebFetch": try { return `fetch ${new URL(input.url).hostname}`; } catch { return "fetch page"; }
    case "WebSearch": return `web: ${snippet(input.query, 44)}`;
    default: return name;
  }
}

function listActiveTranscripts() {
  if (!existsSync(PROJECTS_DIR)) return [];
  const cutoff = Date.now() - ACTIVE_WINDOW_MS;
  const found = [];
  for (const dir of readdirSync(PROJECTS_DIR)) {
    const dirPath = join(PROJECTS_DIR, dir);
    let entries;
    try { entries = readdirSync(dirPath); } catch { continue; }
    for (const entry of entries) {
      if (!SESSION_FILE_RE.test(entry)) continue;
      const filePath = join(dirPath, entry);
      let st;
      try { st = statSync(filePath); } catch { continue; }
      if (st.mtimeMs < cutoff) continue;
      found.push({ path: filePath, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return found;
}

function readNewLines(filePath, size) {
  let offset = offsets.get(filePath);
  if (offset == null) offset = Math.max(0, size - SEED_TAIL_BYTES);
  if (size <= offset) { offsets.set(filePath, Math.min(offset, size)); return []; }
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(size - offset);
  try { readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
  const skipFirst = offset > 0 && !seeded.has(filePath);
  offsets.set(filePath, size);
  seeded.add(filePath);
  let text = buf.toString("utf8");
  if (skipFirst) {
    const nl = text.indexOf("\n");
    text = nl >= 0 ? text.slice(nl + 1) : "";
  }
  return text.split("\n").filter(Boolean);
}

function isToolResultRecord(rec) {
  const content = rec?.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some(b => b?.type === "tool_result");
}

function applyRecord(sess, rec) {
  if (!rec || typeof rec !== "object") return;
  if (rec.cwd) sess.project = basename(rec.cwd);
  if (rec.gitBranch) sess.branch = rec.gitBranch;

  if (rec.isSidechain) {
    sess.agentsUntil = Date.now() + 30_000;
    return;
  }

  if (rec.type === "user") {
    if (isToolResultRecord(rec) || rec.isMeta) return;
    const content = rec.message?.content;
    let text = null;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) text = content.find(b => b?.type === "text")?.text || null;
    if (text == null) return;
    if (text.startsWith("<") && !text.includes(" ")) return; // command/system stubs
    sess.prompt = snippet(text, 90);
    sess.promptAt = rec.timestamp ? Date.parse(rec.timestamp) : Date.now();
    sess.doneAt = null;
    sess.steps = 0;
    sess.stepLabel = null;
    sess.thought = null;
    sess.phase = "reading";
    sess.doneNotified = false;
    return;
  }

  if (rec.type === "assistant") {
    const content = rec.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "thinking") {
        sess.phase = "thinking";
        sess.thought = snippet(block.thinking, 150);
      } else if (block.type === "tool_use") {
        sess.steps += 1;
        sess.phase = "working";
        sess.stepLabel = stepLabelFor(block.name, block.input || {});
      } else if (block.type === "text" && snippet(block.text)) {
        sess.phase = "wrapping";
      }
    }
  }
}

function notifyDone(sess) {
  if (sess.doneNotified) return;
  sess.doneNotified = true;
  const ms = (sess.doneAt || Date.now()) - (sess.promptAt || Date.now());
  const mins = Math.floor(ms / 60000);
  const secs = Math.round((ms % 60000) / 1000);
  const dur = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  const body = `${dur} · ${sess.steps} step${sess.steps === 1 ? "" : "s"}`;
  try {
    new Notification({
      title: `Claude finished ✓ — ${sess.project || "Claude Code"}`,
      body,
      silent: false,
    }).show();
  } catch { /* notifications unavailable — the happy bounce still shows */ }
}

function tick() {
  const active = listActiveTranscripts();
  const seen = new Set();
  const now = Date.now();

  for (const file of active) {
    seen.add(file.path);
    let sess = sessions.get(file.path);
    if (!sess) {
      sess = newSession(file.path);
      sessions.set(file.path, sess);
    }
    sess.lastMtime = file.mtimeMs;
    for (const line of readNewLines(file.path, file.size)) {
      try { applyRecord(sess, JSON.parse(line)); } catch { /* partial line */ }
    }
    if (sess.phase === "wrapping" && now - sess.lastMtime > DONE_QUIET_MS) {
      sess.phase = "done";
      sess.doneAt = sess.lastMtime;
      notifyDone(sess);
    }
  }

  for (const key of sessions.keys()) {
    if (!seen.has(key)) sessions.delete(key); // aged out of the window
  }

  pushState();
}

let lastPushed = "";
function pushState() {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const list = [...sessions.values()]
    .sort((a, b) => b.lastMtime - a.lastMtime)
    .map(sess => ({
      id: sess.file,
      project: sess.project,
      branch: sess.branch,
      phase: sess.phase,
      prompt: sess.prompt,
      promptAt: sess.promptAt,
      doneAt: sess.doneAt,
      steps: sess.steps,
      stepLabel: sess.stepLabel,
      thought: sess.thought,
      agentsActive: now < sess.agentsUntil,
    }));
  const state = { sessions: list };
  const encoded = JSON.stringify(state);
  if (encoded === lastPushed) return;
  lastPushed = encoded;
  win.webContents.send("pet-state", state);
}

// ---------------------------------------------------------------------------
// Window placement — dock beside the Codex pet when it exists
// ---------------------------------------------------------------------------

function loadJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function initialBounds() {
  const saved = loadJson(WINDOW_STATE_FILE);
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  let x, y;
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    ({ x, y } = saved);
  } else {
    const codex = loadJson(CODEX_STATE_FILE)?.["electron-avatar-overlay-bounds"];
    if (codex && Number.isFinite(codex.x)) {
      x = codex.x - WIN_W - 10; // sit just left of the Codex pet
      y = codex.y;
    } else {
      x = area.x + area.width - WIN_W - 380;
      y = area.y + area.height - WIN_H - 16;
    }
  }
  x = Math.min(Math.max(x, area.x), area.x + area.width - WIN_W);
  y = Math.min(Math.max(y, area.y), area.y + area.height - WIN_H);
  return { x, y, cardMode: saved?.cardMode === "pinned" || saved?.cardMode === "hidden" ? saved.cardMode : "auto" };
}

function saveWindowState(extra = {}) {
  try {
    if (!existsSync(PET_DIR)) mkdirSync(PET_DIR, { recursive: true });
    const [x, y] = win.getPosition();
    const prev = loadJson(WINDOW_STATE_FILE) || {};
    writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ ...prev, x, y, ...extra }));
  } catch { /* best effort */ }
}

// One Sunny only — a second launch (e.g. manual run while the launch agent
// already has her up) exits quietly instead of spawning a twin.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

app.whenReady().then(() => {
  if (process.platform === "darwin") app.dock?.hide();

  const { x, y, cardMode } = initialBounds();
  win = new BrowserWindow({
    x, y,
    width: WIN_W,
    height: WIN_H,
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: "Claude Pet",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // "screen-saver" level sits above the Codex overlay's "floating" level, so
  // dragging the Codex pet around can't bury Sunny; moveTop below re-asserts.
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  setInterval(() => {
    if (win && !win.isDestroyed() && win.isVisible()) win.moveTop();
  }, 4000);
  // Unobtrusive by default: clicks fall through the transparent window.
  // The renderer flips this off while the cursor is over Sunny or the card.
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(join(__dirname, "pet.html"));

  win.webContents.on("did-finish-load", () => {
    win.webContents.send("pet-init", { cardMode, ownerName: readOwnerName() });
    lastPushed = "";
    pushState();
  });

  ipcMain.on("pet-interactive", (_event, value) => {
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(!value, { forward: true });
  });

  // Body drag: renderer streams screen-space deltas from pointer capture.
  let dragOrigin = null;
  ipcMain.on("pet-drag-begin", () => { dragOrigin = win.getPosition(); });
  ipcMain.on("pet-drag-move", (_event, { dx, dy }) => {
    if (!dragOrigin) return;
    win.setPosition(Math.round(dragOrigin[0] + dx), Math.round(dragOrigin[1] + dy));
  });
  ipcMain.on("pet-drag-end", () => {
    if (dragOrigin) saveWindowState();
    dragOrigin = null;
  });

  ipcMain.on("pet-card-mode", (_event, mode) => saveWindowState({ cardMode: mode }));
  ipcMain.on("pet-open-app", () => execFile("open", ["-a", "Claude"], () => {}));
  ipcMain.on("pet-quit", () => app.quit());

  setInterval(tick, 1000);
  tick();

  // Global cursor position → renderer, so Sunny's eyes can follow the mouse
  // anywhere on screen (window-relative coordinates).
  let lastCursor = { x: -1, y: -1 };
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const p = screen.getCursorScreenPoint();
      const [wx, wy] = win.getPosition();
      const rel = { x: p.x - wx, y: p.y - wy };
      if (Math.abs(rel.x - lastCursor.x) < 2 && Math.abs(rel.y - lastCursor.y) < 2) return;
      lastCursor = rel;
      win.webContents.send("pet-cursor", rel);
    } catch { /* screen may be locked */ }
  }, 120);

  if (process.env.CLAUDE_PET_SHOT) {
    setTimeout(async () => {
      try {
        const image = await win.webContents.capturePage();
        writeFileSync(process.env.CLAUDE_PET_SHOT, image.toPNG());
        console.log(`[pet] screenshot → ${process.env.CLAUDE_PET_SHOT}`);
      } catch (error) {
        console.error("[pet] screenshot failed", error);
      }
    }, 4500);
  }
});

app.on("window-all-closed", () => app.quit());
