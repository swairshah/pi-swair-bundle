#!/usr/bin/env node
// pi-canvas standalone server (daemon).
//
// This is a long-lived process that owns the shared Canvas port. Every Pi
// session talks to it as an HTTP client (see index.ts). Because the server is
// nobody's Pi session, it can be restarted from any Pi process without killing
// a conversation, and it keeps serving the phone/iPad UI across sessions.
//
// Spawned on demand by the extension via `node pi-canvas-server.mjs`.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { basename, extname, join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_PORT = 18120;
const DEFAULT_BIND = "0.0.0.0";
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const REQUEST_TTL_MS = 5 * 60 * 1000;
const POLL_MS = 1200;

const stateDir = join(homedir(), ".pi", "agent", "pi-canvas");
const inboxBaseDir = join(homedir(), ".pi", "agent", "pi-canvas-inbox");
const mediaBaseDir = join(homedir(), ".pi", "agent", "pi-canvas-media");
const PID_PATH = process.env.PI_CANVAS_PID_PATH || join(stateDir, "server.pid");

function envPort() {
  const raw = process.env.PI_CANVAS_PORT;
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT;
}

function envBind() {
  return process.env.PI_CANVAS_BIND || DEFAULT_BIND;
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

function getConfiguredToken() {
  return process.env.PI_CANVAS_TOKEN?.trim() || "";
}

function projectNameForCwd(cwd) {
  return basename(cwd) || "pi";
}

function normalizeMode(value) {
  const mode = value?.trim().toLowerCase();
  if (mode === "draw" || mode === "photo" || mode === "annotate" || mode === "auto") return mode;
  return undefined;
}

// Constant-time string compare. Returns false on length mismatch (which leaks
// length only — acceptable for a high-entropy token) so timingSafeEqual never
// throws on unequal-length buffers.
function safeStrEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(req, token, url) {
  // No token configured => open, by design: the MVP relies on Tailscale as the
  // network boundary (see index.ts getConfiguredToken). When a token IS set,
  // compare it in constant time.
  if (!token) return true;
  const queryToken = url.searchParams.get("token");
  if (queryToken && safeStrEqual(queryToken, token)) return true;
  const auth = req.headers.authorization;
  if (auth && safeStrEqual(auth, `Bearer ${token}`)) return true;
  return false;
}

function isLoopbackAddress(address) {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1" || address.startsWith("127.");
}

function isLoopbackRequest(req) {
  return isLoopbackAddress(req.socket?.remoteAddress);
}

// Resolve `target` and require it to live inside `baseDir`. Defends path-based
// endpoints against traversal / arbitrary-path access from the network.
function assertWithinBase(baseDir, target) {
  let realBase;
  try { realBase = realpathSync(baseDir); } catch { throw httpError(400, "Server media directory unavailable."); }
  let realTarget;
  try { realTarget = realpathSync(target); } catch { throw httpError(404, "File not found."); }
  const prefix = realBase.endsWith("/") ? realBase : realBase + "/";
  if (realTarget !== realBase && !realTarget.startsWith(prefix)) {
    throw httpError(403, "Path is outside the allowed directory.");
  }
  return realTarget;
}

// Content-Type derived from the extension; never trust a client-supplied mime.
function mimeFromExtPath(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

function writeHtml(res, html) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache, no-store, must-revalidate",
  });
  res.end(html);
}

function writeJson(res, statusCode, value) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache, no-store, must-revalidate",
  });
  res.end(JSON.stringify(value));
}

function serveCanvasFont(name, res) {
  const allowed = /^(Reader-(Regular|Italic|Medium|Bold)|GoogleSansCode-(Regular|Medium))\.ttf$/.test(name);
  if (!allowed) return false;
  const fontPath = join(homedir(), "Library", "Fonts", name);
  try {
    const data = readFileSync(fontPath);
    res.writeHead(200, {
      "Content-Type": "font/ttf",
      "Cache-Control": "public, max-age=86400",
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function getHttpStatus(error) {
  if (error && typeof error === "object" && "statusCode" in error) {
    const statusCode = Number(error.statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) return statusCode;
  }
  return 500;
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw httpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, maxBytes = MAX_JSON_BYTES) {
  const body = await readBody(req, maxBytes);
  if (body.length === 0) throw httpError(400, "Missing JSON body.");
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw httpError(400, "Invalid JSON body.");
  }
}

function mimeToExt(mimeType) {
  const lower = mimeType.toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("heic")) return "heic";
  return "jpg";
}

function safeBase64ToBuffer(imageBase64) {
  const cleaned = imageBase64.includes(",") ? imageBase64.split(",").pop() ?? "" : imageBase64;
  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length === 0) throw httpError(400, "Image is empty or invalid.");
  return buffer;
}

function writeInboxMessage(pid, message) {
  const inboxDir = join(inboxBaseDir, String(pid));
  ensureDir(inboxDir);
  assertWithinBase(inboxBaseDir, inboxDir);
  const filename = `${Date.now()}-${randomUUID().slice(0, 8)}.json`;
  writeFileSync(join(inboxDir, filename), JSON.stringify(message, null, 2));
}

function persistSubmittedImage(request, body) {
  const imageData = safeBase64ToBuffer(body.imageBase64);
  if (imageData.length > MAX_JSON_BYTES) throw httpError(413, "Image upload is too large.");
  const ext = mimeToExt(body.mimeType);
  const dir = join(mediaBaseDir, String(request.pid));
  ensureDir(dir);
  assertWithinBase(mediaBaseDir, dir);
  const imagePath = join(dir, `${Date.now()}-${request.id}.${ext}`);
  writeFileSync(imagePath, imageData, { mode: 0o600 });
  return { imagePath, bytes: imageData.length };
}

function cleanupExpiredRequests(requests) {
  const now = Date.now();
  for (const [id, request] of requests) {
    if (request.status !== "pending" && request.status !== "claimed") continue;
    if (now - request.createdAt > REQUEST_TTL_MS) requests.delete(id);
  }
}

export function renderAppHtml(token) {
  const tokenJson = JSON.stringify(token);
  const pollMsJson = JSON.stringify(POLL_MS);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="Pi Canvas" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <title>pi canvas</title>
  <script>(function(){try{var t=localStorage.getItem('piCanvasTheme');var prefersLight=window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches;if(t==='light'||(!t&&prefersLight))document.documentElement.setAttribute('data-theme','light');}catch(e){}})();</script>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="preconnect" href="https://esm.sh" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="https://esm.sh/tldraw@3.15.6/tldraw.css" />
  <style>
    @font-face { font-family: "Reader"; src: local("Reader Regular"), local("Reader"), url("/__pi-canvas/fonts/Reader-Regular.ttf") format("truetype"); font-weight: 400; font-style: normal; font-display: swap; }
    @font-face { font-family: "Reader"; src: local("Reader Italic"), url("/__pi-canvas/fonts/Reader-Italic.ttf") format("truetype"); font-weight: 400; font-style: italic; font-display: swap; }
    @font-face { font-family: "Reader"; src: local("Reader Medium"), url("/__pi-canvas/fonts/Reader-Medium.ttf") format("truetype"); font-weight: 500; font-style: normal; font-display: swap; }
    @font-face { font-family: "Reader"; src: local("Reader Bold"), url("/__pi-canvas/fonts/Reader-Bold.ttf") format("truetype"); font-weight: 700; font-style: normal; font-display: swap; }
    @font-face { font-family: "Google Sans Code"; src: local("Google Sans Code Regular"), local("GoogleSansCode-Regular"), url("/__pi-canvas/fonts/GoogleSansCode-Regular.ttf") format("truetype"); font-weight: 400; font-style: normal; font-display: swap; }
    @font-face { font-family: "Google Sans Code"; src: local("Google Sans Code Medium"), local("GoogleSansCode-Medium"), url("/__pi-canvas/fonts/GoogleSansCode-Medium.ttf") format("truetype"); font-weight: 500; font-style: normal; font-display: swap; }

    :root {
      color-scheme: dark;
      --bg: #121110;
      --bg-secondary: #1e1c19;
      --surface: #171512;
      --canvas-bg: #171512;
      --border: #3a3630;
      --rule: #e8e3d8;
      --text: #d8d3ca;
      --text-bright: #ecebe5;
      --text-muted: #9d988e;
      --text-dimmed: #706a60;
      --accent: #e4916a;
      --accent-strong: #f0a77f;
      --green: #75c596;
      --red: #ef7568;
      --shadow: rgba(0, 0, 0, 0.34);
      --image-outline: rgba(255, 255, 255, 0.1);
      --font-serif: "Reader", "Iowan Old Style", ui-serif, Georgia, serif;
      --font-code: "Google Sans Code", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    [data-theme="light"] {
      color-scheme: light;
      --bg: #ffffff;
      --bg-secondary: #f7f7f5;
      --surface: #ffffff;
      --canvas-bg: #f7f7f5;
      --border: #deded8;
      --rule: #1a1a1a;
      --text: #2a2a2a;
      --text-bright: #111111;
      --text-muted: #68645d;
      --text-dimmed: #a09b92;
      --accent: #b43a1a;
      --accent-strong: #8f2d14;
      --green: #317456;
      --red: #b43a1a;
      --shadow: rgba(17, 17, 17, 0.08);
      --image-outline: rgba(0, 0, 0, 0.08);
    }
    *, *::before, *::after { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body { margin:0; height:100%; background:var(--bg); color:var(--text); font-family: var(--font-serif); font-size: 15px; line-height: 1.5; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; transition: background 0.2s ease, color 0.2s ease; }
    body {
      padding: max(12px, env(safe-area-inset-top)) 14px max(12px, env(safe-area-inset-bottom));
      display:flex;
      flex-direction:column;
      background:
        radial-gradient(circle at 14% 8%, color-mix(in srgb, var(--accent) 6%, transparent), transparent 24rem),
        var(--bg);
    }
    body.editing { padding: max(6px, env(safe-area-inset-top)) 8px max(6px, env(safe-area-inset-bottom)); background: var(--surface); }
    body.editing #appTop, body.editing #appFooter { display:none; }
    button, input, textarea { font: inherit; }
    .app { max-width: 760px; width:100%; margin:0 auto; flex:1; display:flex; flex-direction:column; gap:16px; min-height:0; }
    .top {
      display:flex;
      align-items:center;
      justify-content:space-between;
      gap:12px;
      padding: 12px 0 10px;
      border-top: 3px solid var(--rule);
      border-bottom: 1px solid color-mix(in srgb, var(--rule) 70%, transparent);
    }
    h1 { margin:0; font-size:24px; line-height:1; font-weight:700; font-style:italic; color:var(--text-bright); letter-spacing: -0.01em; text-wrap: balance; }
    .pill { display:inline-flex; align-items:center; gap:7px; color:var(--text-muted); font-size:12px; font-family: var(--font-code); font-variant-numeric: tabular-nums; }
    .dot { width:7px; height:7px; background:var(--green); border-radius:999px; box-shadow:0 0 0 3px color-mix(in srgb, var(--green) 16%, transparent); }
    .themeToggle { width:34px; height:34px; display:inline-flex; align-items:center; justify-content:center; background:var(--surface); border:1px solid var(--border); border-radius:999px; color:var(--text-muted); font-size:16px; cursor:pointer; padding:0; transition: color 0.18s ease, border-color 0.18s ease, transform 0.18s ease, background 0.18s ease; box-shadow: 0 8px 24px var(--shadow); }
    .themeToggle:hover { color:var(--accent); border-color:var(--accent); }
    .themeToggle:active { transform: scale(0.96); }
    .card { border:1px solid var(--border); background:color-mix(in srgb, var(--surface) 84%, transparent); border-radius:12px; padding:16px 18px; box-shadow:0 12px 32px var(--shadow); }
    .empty { min-height:34vh; display:flex; flex-direction:column; justify-content:center; align-items:center; text-align:center; color:var(--text-muted); gap:8px; }
    .empty strong { color:var(--text-bright); font-size:20px; line-height:1.1; font-weight:600; }
    .empty code { font-family: var(--font-code); color:var(--accent); background:var(--bg-secondary); padding:2px 7px; border-radius:4px; font-size:13px; }
    .requests { display:flex; flex-direction:column; gap:0; border-top:1px solid var(--rule); }
    .requests .card { border-radius:0; border-left:0; border-right:0; border-top:0; padding:18px 2px; background:transparent; box-shadow:none; }
    .requests .card:first-child { border-top:0; }
    .request { display:flex; gap:18px; align-items:flex-start; justify-content:space-between; }
    .reqMain { min-width:0; flex:1; }
    .reqMain strong { font-size:17px; line-height:1.2; font-weight:600; color:var(--text-bright); display:block; }
    .meta { color:var(--text-muted); font-size:12px; line-height:1.5; margin-top:5px; font-family: var(--font-code); font-variant-numeric: tabular-nums; }
    .prompt { margin-top:8px; color:var(--text-muted); font-size:14px; line-height:1.45; text-wrap: pretty; }
    .btn { appearance:none; border:1px solid var(--border); border-radius:999px; padding:8px 14px; color:var(--text-bright); background:var(--surface); font-weight:500; cursor:pointer; min-height:40px; font-size:13px; font-family: var(--font-code); transition: color 0.16s ease, background 0.16s ease, border-color 0.16s ease, transform 0.16s ease; box-shadow:0 8px 24px var(--shadow); }
    .btn:hover { color:var(--accent); border-color:var(--accent); }
    .btn:active { transform: scale(0.96); }
    .btn.secondary { background:transparent; }
    .btn.danger { color:var(--red); border-color:var(--red); }
    .btn.danger:hover { background:var(--red); color:var(--bg); }
    .btn.ok { background:var(--accent); border-color:var(--accent); color:var(--bg); font-weight:600; }
    .btn.ok:hover { background:transparent; color:var(--accent); }
    .btn.small { min-height:34px; padding:6px 13px; font-size:12px; border-radius:999px; }
    .btn:disabled { opacity:.45; cursor:not-allowed; }
    .editor { display:flex; flex-direction:column; gap:8px; flex:1; min-height:0; }
    .bar { display:flex; align-items:center; gap:7px; padding:6px; background:color-mix(in srgb, var(--surface) 90%, transparent); border:1px solid var(--border); border-radius:14px; min-height:46px; box-shadow:0 10px 28px var(--shadow); }
    .iconBtn { appearance:none; border:0; background:transparent; color:var(--text); width:34px; height:34px; border-radius:10px; line-height:1; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; padding:0; transition: color 0.16s ease, background 0.16s ease, transform 0.16s ease; }
    .iconBtn:hover, .iconBtn[aria-pressed="true"] { color:var(--accent); background:var(--bg-secondary); }
    .iconBtn:active { transform: scale(0.96); }
    .iconBtn svg { width:15px; height:15px; stroke:currentColor; stroke-width:1.9; fill:none; stroke-linecap:round; stroke-linejoin:round; }
    .seg { display:inline-flex; background:var(--bg-secondary); border:1px solid var(--border); border-radius:10px; padding:2px; gap:2px; overflow:hidden; }
    .segBtn { appearance:none; border:0; background:transparent; color:var(--text-muted); padding:5px 9px; border-radius:8px; font-size:11px; font-weight:500; cursor:pointer; min-height:28px; font-family: var(--font-code); transition: color 0.15s ease, background 0.15s ease, transform 0.15s ease; }
    .segBtn:hover { color:var(--text-bright); }
    .segBtn:active { transform: scale(0.96); }
    .segBtn.active { background:var(--surface); color:var(--accent); box-shadow:0 4px 14px var(--shadow); }
    .barPrompt { flex:1; min-width:0; color:var(--text-muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:0 4px; font-family: var(--font-code); }
    .surface { position:relative; flex:1; min-height:50vh; border-radius:14px; overflow:hidden; border:1px solid var(--border); background:var(--canvas-bg); box-shadow:0 12px 34px var(--shadow), inset 0 0 0 1px var(--image-outline); }
    .tldraw-root { position:absolute; inset:0; }
    .status { position:absolute; left:50%; bottom:12px; transform:translateX(-50%); background:color-mix(in srgb, var(--surface) 92%, transparent); border:1px solid var(--border); color:var(--text-bright); padding:7px 12px; border-radius:999px; font-size:12px; pointer-events:none; opacity:0; transition:opacity .2s ease; z-index:20; max-width:84%; text-align:center; font-family: var(--font-code); box-shadow:0 12px 30px var(--shadow); }
    .status.show { opacity:1; }
    .photoWrap { display:flex; flex-direction:column; gap:10px; padding:12px; background:color-mix(in srgb, var(--surface) 82%, transparent); border:1px solid var(--border); border-radius:14px; flex:1; min-height:0; box-shadow:0 16px 42px var(--shadow); }
    .bigPick { display:flex; align-items:center; justify-content:center; padding:18px; background:var(--bg-secondary); border:1px dashed color-mix(in srgb, var(--rule) 50%, transparent); border-radius:10px; color:var(--text-muted); font-size:14px; cursor:pointer; min-height:56px; transition: color 0.15s ease, border-color 0.15s ease, transform 0.15s ease; }
    .bigPick:hover { color:var(--accent); border-color:var(--accent); }
    .bigPick:active { transform: scale(0.96); }
    .photoPreview { background:var(--bg-secondary); border-radius:10px; flex:1; min-height:30vh; display:flex; align-items:center; justify-content:center; overflow:hidden; box-shadow: inset 0 0 0 1px var(--image-outline); }
    .photoPreview img { max-width:100%; max-height:100%; display:block; outline:1px solid var(--image-outline); }
    .notePanel { padding:0; }
    .notePanel textarea { width:100%; resize:none; height:42px; border-radius:12px; padding:10px 12px; color:var(--text); background:var(--surface); border:1px solid var(--border); font-size:14px; font-family: var(--font-serif); box-shadow:0 8px 24px var(--shadow); }
    .notePanel textarea:focus { outline:none; border-color:var(--accent); }
    .footer { color:var(--text-dimmed); font-size:12px; text-align:center; padding-top:8px; font-family: var(--font-code); }
    .footer code { color:var(--accent); font-family: var(--font-code); }
    .hidden { display:none !important; }
    @media (max-width: 640px) {
      .request { flex-direction:column; align-items:stretch; gap:10px; }
      .request .btn { width:100%; }
      body { padding-left: 12px; padding-right: 12px; }
      h1 { font-size:22px; }
    }
  </style>
</head>
<body>
  <div class="app">
    <div class="top" id="appTop">
      <h1>pi canvas</h1>
      <div style="display:flex; align-items:center; gap:10px;">
        <div class="pill"><span class="dot"></span><span id="conn">connected</span></div>
        <button class="themeToggle" id="themeToggle" aria-label="toggle theme">☾</button>
      </div>
    </div>

    <section id="list" class="requests"></section>

    <section id="editorView" class="editor hidden">
      <div class="bar">
        <button class="iconBtn" id="backBtn" aria-label="Back" title="Back">
          <svg viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <div class="seg hidden" id="modeChooser" role="tablist">
          <button class="segBtn" data-mode="draw">draw</button>
          <button class="segBtn" data-mode="photo">photo</button>
          <button class="segBtn" data-mode="annotate">annot</button>
        </div>
        <label class="iconBtn hidden" id="photoBtn" for="photoInput" aria-label="Pick photo" title="Pick photo">
          <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="11" r="1.5"/><polyline points="21 17 16 12 5 19"/></svg>
        </label>
        <div class="barPrompt" id="editorMeta"></div>
        <button class="iconBtn" id="noteBtn" aria-label="Add note" aria-pressed="false" title="Note">
          <svg viewBox="0 0 24 24"><path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        </button>
        <button class="btn ok small" id="submitBtn">send</button>
      </div>

      <div id="surface" class="surface hidden">
        <div id="tldrawRoot" class="tldraw-root"></div>
        <div id="status" class="status"></div>
      </div>

      <div id="photoWrap" class="photoWrap hidden">
        <label for="photoInput" class="bigPick">tap to pick a photo</label>
        <div class="photoPreview" id="photoPreview"></div>
      </div>

      <div id="notePanel" class="notePanel hidden">
        <textarea id="note" placeholder="optional note for pi..."></textarea>
      </div>

      <input id="photoInput" type="file" accept="image/*" hidden />
    </section>

    <div class="footer" id="appFooter">add to home screen on iphone/ipad. run <code>/canvas</code> in pi.</div>
  </div>

<script type="importmap">
{
  "imports": {
    "react": "https://esm.sh/react@18.3.1",
    "react/jsx-runtime": "https://esm.sh/react@18.3.1/jsx-runtime",
    "react/jsx-dev-runtime": "https://esm.sh/react@18.3.1/jsx-dev-runtime",
    "react-dom": "https://esm.sh/react-dom@18.3.1",
    "react-dom/client": "https://esm.sh/react-dom@18.3.1/client"
  }
}
</script>
<script>
  const api = window.__pi = window.__pi || {};
  let tldrawEditor = null;
  let reactRoot = null;
  let depsPromise = null;

  async function loadTldrawDeps() {
    if (depsPromise) return depsPromise;
    depsPromise = Promise.all([
      import('https://esm.sh/react@18.3.1'),
      import('https://esm.sh/react-dom@18.3.1/client'),
      import('https://esm.sh/tldraw@3.15.6?external=react,react-dom'),
    ]).then(([React, ReactDOMClient, TL]) => ({
      createElement: React.createElement,
      createRoot: ReactDOMClient.createRoot,
      Tldraw: TL.Tldraw,
      AssetRecordType: TL.AssetRecordType,
      getHashForString: TL.getHashForString,
    }));
    return depsPromise;
  }

  async function mount() {
    if (reactRoot) return;
    api.loadError = '';
    try {
      const { createElement, createRoot, Tldraw } = await loadTldrawDeps();
      if (reactRoot) return;
      reactRoot = createRoot(document.getElementById('tldrawRoot'));
      reactRoot.render(createElement(Tldraw, {
        onMount: (ed) => {
          tldrawEditor = ed;
          api.editor = ed;
          try { ed.setCurrentTool('draw'); } catch {}
          try {
            const isLight = document.documentElement.getAttribute('data-theme') === 'light';
            ed.user.updateUserPreferences({ colorScheme: isLight ? 'light' : 'dark' });
          } catch {}
        },
      }));
    } catch (e) {
      api.loadError = e && e.message ? e.message : String(e);
      throw e;
    }
  }

  function setTldrawTheme(scheme) {
    try { tldrawEditor && tldrawEditor.user.updateUserPreferences({ colorScheme: scheme }); } catch {}
  }
  api.setTldrawTheme = setTldrawTheme;

  function clear() {
    if (!tldrawEditor) return;
    const ids = Array.from(tldrawEditor.getCurrentPageShapeIds());
    if (ids.length) tldrawEditor.deleteShapes(ids);
  }

  async function loadImage(file) {
    if (!tldrawEditor) throw new Error('Editor not ready.');
    const { AssetRecordType, getHashForString } = await loadTldrawDeps();
    // tldraw validates asset.props.src and rejects blob: URLs, so embed the image
    // as a data: URL instead of URL.createObjectURL(file).
    const dataUrl = await new Promise((res, rej) => {
      const reader = new FileReader();
      reader.onload = () => res(String(reader.result));
      reader.onerror = rej;
      reader.readAsDataURL(file);
    });
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
    const assetId = AssetRecordType.createId(getHashForString((file.name || 'photo') + ':' + (file.size || 0) + ':' + Date.now()));
    tldrawEditor.createAssets([{
      id: assetId,
      type: 'image',
      typeName: 'asset',
      meta: {},
      props: {
        name: file.name || 'photo',
        src: dataUrl,
        w: img.width,
        h: img.height,
        mimeType: file.type || 'image/jpeg',
        isAnimated: false,
      },
    }]);
    tldrawEditor.createShape({
      type: 'image',
      x: 0,
      y: 0,
      props: { assetId, w: img.width, h: img.height },
    });
    tldrawEditor.selectAll();
    tldrawEditor.zoomToFit({ animation: { duration: 200 } });
    tldrawEditor.selectNone();
  }

  async function exportPng() {
    // If the user taps send while the tools are still loading, wait for the
    // editor (bounded) instead of failing the submit outright.
    const start = Date.now();
    while (!tldrawEditor) {
      if (api.loadError) throw new Error('Drawing tools failed: ' + api.loadError);
      if (Date.now() - start > 15000) throw new Error('Editor not ready yet — give the drawing tools a moment.');
      await new Promise((r) => setTimeout(r, 60));
    }
    const ids = Array.from(tldrawEditor.getCurrentPageShapeIds());
    if (!ids.length) throw new Error('Draw something first.');
    const result = await tldrawEditor.toImage(ids, { format: 'png', background: true, scale: 2, padding: 16 });
    if (!result || !result.blob) throw new Error('Export failed.');
    return result.blob;
  }

  api.mountTldraw = () => { void mount(); };
  api.clearTldraw = clear;
  api.loadImageIntoTldraw = loadImage;
  api.exportTldrawPng = exportPng;
  api.ready = true;

  // Warm the drawing-tools bundle as soon as the page loads so opening a
  // request doesn't pay the full cold-load cost (tldraw + react from the CDN).
  void loadTldrawDeps().catch(() => {});
</script>
<script>
const SERVER_TOKEN = ${tokenJson};
const POLL_MS = ${pollMsJson};
const state = { token: SERVER_TOKEN, requests: [], active: null, mode: 'draw', photoBlob: null };
try {
  const urlToken = new URL(location.href).searchParams.get('token');
  if (urlToken) localStorage.setItem('piCanvasToken', urlToken);
  if (!SERVER_TOKEN) localStorage.removeItem('piCanvasToken');
} catch {}
state.token = SERVER_TOKEN || localStorage.getItem('piCanvasToken') || '';

const listEl = document.getElementById('list');
const editorView = document.getElementById('editorView');
const editorMeta = document.getElementById('editorMeta');
const conn = document.getElementById('conn');
const statusEl = document.getElementById('status');
const modeChooser = document.getElementById('modeChooser');
const surfaceEl = document.getElementById('surface');
const photoWrap = document.getElementById('photoWrap');
const photoInput = document.getElementById('photoInput');
const photoPreview = document.getElementById('photoPreview');
const photoBtn = document.getElementById('photoBtn');
const noteBtn = document.getElementById('noteBtn');
const notePanel = document.getElementById('notePanel');

let statusTimer = null;
function withToken(p) { return state.token ? p + (p.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.token) : p; }
function setStatus(t, opts) {
  statusEl.textContent = t || '';
  statusEl.classList.toggle('show', !!t);
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  const ttl = opts && opts.ttl !== undefined ? opts.ttl : (t ? 2400 : 0);
  if (ttl > 0) statusTimer = setTimeout(() => { statusEl.classList.remove('show'); }, ttl);
}
function rel(ts) { const s = Math.max(0, Math.round((Date.now()-ts)/1000)); return s < 60 ? s + 's ago' : Math.round(s/60) + 'm ago'; }

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    if (k === 'class') node.className = attrs[k];
    else if (k === 'text') node.textContent = attrs[k];
    else if (k === 'style') node.setAttribute('style', attrs[k]);
    else if (k.indexOf('data-') === 0) node.setAttribute(k, attrs[k]);
    else node.setAttribute(k, attrs[k]);
  }
  if (children) for (const c of children) if (c) node.appendChild(c);
  return node;
}
function clearChildren(node) { while (node.firstChild) node.removeChild(node.firstChild); }

async function refresh() {
  try {
    const res = await fetch(withToken('/api/requests'), { cache:'no-store' });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    state.requests = data.requests || [];
    conn.textContent = state.requests.length ? state.requests.length + ' pending' : 'connected';
    if (!state.active) renderList();
  } catch (e) {
    conn.textContent = 'offline';
  }
}

function renderList() {
  editorView.classList.add('hidden');
  listEl.classList.remove('hidden');
  clearChildren(listEl);
  if (!state.requests.length) {
    const card = el('div', { class: 'card empty' });
    card.appendChild(el('strong', { text: 'no pending requests' }));
    const hint = el('div');
    hint.appendChild(document.createTextNode('run '));
    hint.appendChild(el('code', { text: '/canvas' }));
    hint.appendChild(document.createTextNode(' in pi, then open this page.'));
    card.appendChild(hint);
    listEl.appendChild(card);
    return;
  }
  for (const r of state.requests) {
    const card = el('div', { class: 'card request' });
    const main = el('div', { class: 'reqMain' });
    main.appendChild(el('strong', { text: (r.project || 'pi') + ' \u00b7 ' + r.mode }));
    main.appendChild(el('div', { class: 'meta', text: '#' + String(r.id).slice(0,8) + ' \u00b7 ' + rel(r.createdAt) }));
    if (r.prompt) main.appendChild(el('div', { class: 'prompt', text: r.prompt }));
    const btn = el('button', { class: 'btn', 'data-open': r.id, text: 'open' });
    btn.addEventListener('click', () => openRequest(r.id));
    card.appendChild(main);
    card.appendChild(btn);
    listEl.appendChild(card);
  }
}

async function ensureTldrawReady() {
  const start = Date.now();
  setStatus('loading drawing tools...', { ttl: 0 });
  while (!window.__pi || !window.__pi.mountTldraw) {
    if (Date.now() - start > 10000) throw new Error('Drawing tools failed to load.');
    await new Promise(r => setTimeout(r, 60));
  }
  window.__pi.mountTldraw();
  while (!window.__pi.editor) {
    if (window.__pi.loadError) throw new Error('Drawing tools failed: ' + window.__pi.loadError);
    if (Date.now() - start > 15000) throw new Error('Editor not ready. Check Safari internet/CDN access, or switch to photo mode.');
    await new Promise(r => setTimeout(r, 60));
  }
  window.__pi.clearTldraw();
  setStatus('');
}

function setMode(mode) {
  const isAuto = mode === 'auto';
  state.mode = isAuto ? 'draw' : mode;
  modeChooser.classList.toggle('hidden', !isAuto);
  modeChooser.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === state.mode));
  const useTldraw = state.mode === 'draw' || state.mode === 'annotate';
  const usePhotoPanel = state.mode === 'photo';
  surfaceEl.classList.toggle('hidden', !useTldraw);
  photoWrap.classList.toggle('hidden', !usePhotoPanel);
  photoBtn.classList.toggle('hidden', state.mode === 'draw');
  state.photoBlob = null;
  clearChildren(photoPreview);
  if (useTldraw) ensureTldrawReady().catch(e => setStatus(e.message || 'tldraw error', { ttl: 4000 }));
  if (state.mode === 'photo') setStatus('pick a photo, then send.');
  else if (state.mode === 'annotate') setStatus('pick a photo to drop in, then sketch on it.');
  else setStatus('');
}

async function loadInitialAnnotationImage(req) {
  if (!req.initialImagePath || state.mode !== 'annotate') return;
  try {
    setStatus('loading annotation target...', { ttl: 0 });
    await ensureTldrawReady();
    const res = await fetch(withToken('/api/requests/' + encodeURIComponent(req.id) + '/initial-image'), { cache: 'no-store' });
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const file = new File([blob], req.initialImageName || 'annotation-target.png', { type: req.initialImageMimeType || blob.type || 'image/png' });
    await window.__pi.loadImageIntoTldraw(file);
    setStatus('target loaded. annotate and send.');
  } catch (e) {
    setStatus('could not load annotation target: ' + (e && e.message ? e.message : e), { ttl: 5000 });
  }
}

function openRequest(id) {
  const req = state.requests.find(r => r.id === id);
  if (!req) return;
  state.active = req;
  listEl.classList.add('hidden');
  editorView.classList.remove('hidden');
  document.body.classList.add('editing');
  editorMeta.textContent = req.prompt || '';
  setMode(req.mode);
  if (req.initialImagePath) void loadInitialAnnotationImage(req);
}

function closeEditor() {
  state.active = null;
  document.body.classList.remove('editing');
  notePanel.classList.add('hidden');
  noteBtn.setAttribute('aria-pressed', 'false');
  setStatus('');
  renderList();
}

photoInput.addEventListener('change', async () => {
  const file = photoInput.files && photoInput.files[0];
  if (!file) return;
  state.photoBlob = file;
  const url = URL.createObjectURL(file);
  clearChildren(photoPreview);
  const img = el('img', { alt: 'preview' });
  img.src = url;
  photoPreview.appendChild(img);
  if (state.mode === 'annotate') {
    try {
      await ensureTldrawReady();
      await window.__pi.loadImageIntoTldraw(file);
      setStatus('photo dropped in. sketch and send.');
    } catch (e) {
      setStatus('could not load photo: ' + (e && e.message ? e.message : e), { ttl: 4000 });
    }
  } else {
    setStatus('photo ready. tap send.');
  }
  photoInput.value = '';
});

document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
document.getElementById('backBtn').addEventListener('click', closeEditor);
noteBtn.addEventListener('click', () => {
  const open = notePanel.classList.toggle('hidden') === false;
  noteBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
  if (open) document.getElementById('note').focus();
});

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => { const url = String(r.result); res(url.split(',')[1] || ''); };
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

document.getElementById('submitBtn').addEventListener('click', async () => {
  if (!state.active) return;
  setStatus('Submitting...');
  try {
    let blob, mimeType;
    if (state.mode === 'photo') {
      if (!state.photoBlob) throw new Error('Pick a photo first.');
      blob = state.photoBlob;
      mimeType = blob.type || 'image/jpeg';
    } else {
      blob = await window.__pi.exportTldrawPng();
      mimeType = 'image/png';
    }
    const imageBase64 = await blobToBase64(blob);
    const note = document.getElementById('note').value.trim();
    const res = await fetch(withToken('/api/requests/' + encodeURIComponent(state.active.id) + '/submit'), {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ imageBase64, mimeType, note, deviceName: navigator.userAgent }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || res.statusText || 'Submit failed');
    setStatus('sent \u2713');
    document.getElementById('note').value = '';
    await refresh();
    closeEditor();
  } catch (e) { setStatus('send failed: ' + (e && e.message ? e.message : e), { ttl: 4000 }); }
});

const themeToggle = document.getElementById('themeToggle');
function applyTheme(theme) {
  if (theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  if (themeToggle) themeToggle.textContent = theme === 'light' ? '☀' : '☾';
  if (window.__pi && window.__pi.setTldrawTheme) window.__pi.setTldrawTheme(theme === 'light' ? 'light' : 'dark');
}
function initialTheme() {
  const saved = localStorage.getItem('piCanvasTheme');
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
applyTheme(initialTheme());
themeToggle && themeToggle.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  localStorage.setItem('piCanvasTheme', next);
  applyTheme(next);
});

refresh();
setInterval(refresh, POLL_MS);
</script>
</body>
</html>`;
}

export function renderUnauthorizedHtml() {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pi Canvas</title><style>body{font-family:system-ui;background:#0d0f14;color:#f5f7fb;padding:24px;line-height:1.5}code{background:#202431;padding:2px 5px;border-radius:6px}</style></head><body><h1>Pi Canvas</h1><p>Missing or invalid token.</p><p>This broker was started with <code>PI_CANVAS_TOKEN</code>. Run <code>/canvas status</code> in Pi and open the URL it prints.</p></body></html>`;
}

function startDaemon() {
  const port = envPort();
  const bindHost = envBind();
const token = getConfiguredToken();
const requests = new Map();

const server = createServer((req, res) => {
  void handle(req, res).catch((error) => {
    const statusCode = getHttpStatus(error);
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) writeJson(res, statusCode, { ok: false, error: message });
    else res.end();
  });
});

async function handle(req, res) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  const fontMatch = url.pathname.match(/^\/__pi-canvas\/fonts\/([^/]+)$/);
  if (req.method === "GET" && fontMatch && serveCanvasFont(decodeURIComponent(fontMatch[1]), res)) return;

  if (req.method === "GET" && url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  // /health is intentionally before the auth gate so clients can probe the daemon.
  if (req.method === "GET" && url.pathname === "/health") {
    writeJson(res, 200, {
      ok: true,
      name: "pi-canvas-daemon",
      pid: process.pid,
      port,
      features: ["initial-image"],
      pending: [...requests.values()].filter((r) => r.status === "pending" || r.status === "claimed").length,
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/device")) {
    if (!isAuthorized(req, token, url)) {
      writeHtml(res, renderUnauthorizedHtml());
      return;
    }
    writeHtml(res, renderAppHtml(token));
    return;
  }

  if (!isAuthorized(req, token, url)) {
    writeJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/requests") {
    cleanupExpiredRequests(requests);
    const pending = [...requests.values()]
      .filter((r) => r.status === "pending" || r.status === "claimed")
      .sort((a, b) => a.createdAt - b.createdAt);
    writeJson(res, 200, { ok: true, requests: pending });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/requests") {
    // Only local Pi processes create requests; remote devices only list and
    // submit. Restricting this to loopback prevents a network peer from
    // injecting an arbitrary file path or pid into a request.
    if (!isLoopbackRequest(req)) throw httpError(403, "Canvas requests can only be created locally.");
    const body = await readJson(req, 128 * 1024);
    const pid = Number(body.pid);
    if (!Number.isInteger(pid) || pid <= 0) throw httpError(400, "Invalid pid.");
    const mode = normalizeMode(body.mode) ?? "auto";
    const cwd = typeof body.cwd === "string" ? body.cwd : "";

    // Initial annotation images must already live inside the server-managed
    // media dir (the local client copies/renders them there).
    let initialImagePath;
    if (body.initialImagePath) {
      initialImagePath = assertWithinBase(mediaBaseDir, String(body.initialImagePath));
    }

    const now = Date.now();
    const request = {
      id: randomUUID(),
      pid,
      cwd,
      project: body.project || projectNameForCwd(cwd),
      mode,
      prompt: body.prompt?.trim() || undefined,
      initialImagePath,
      initialImageName: typeof body.initialImageName === "string" ? body.initialImageName : undefined,
      createdAt: now,
      updatedAt: now,
      status: "pending",
    };
    requests.set(request.id, request);
    cleanupExpiredRequests(requests);
    writeJson(res, 200, { ok: true, request });
    return;
  }

  const initialImageMatch = url.pathname.match(/^\/api\/requests\/([^/]+)\/initial-image$/);
  if (req.method === "GET" && initialImageMatch) {
    const id = decodeURIComponent(initialImageMatch[1]);
    const request = requests.get(id);
    if (!request?.initialImagePath) throw httpError(404, "Initial annotation image not found.");
    // Re-verify containment at read time and serve a safe, extension-derived
    // Content-Type so this endpoint can never read or mislabel arbitrary files.
    const safePath = assertWithinBase(mediaBaseDir, request.initialImagePath);
    res.writeHead(200, {
      "Content-Type": mimeFromExtPath(safePath),
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    });
    res.end(readFileSync(safePath));
    return;
  }

  const submitMatch = url.pathname.match(/^\/api\/requests\/([^/]+)\/submit$/);
  if (req.method === "POST" && submitMatch) {
    const id = decodeURIComponent(submitMatch[1]);
    const request = requests.get(id);
    if (!request || (request.status !== "pending" && request.status !== "claimed")) {
      throw httpError(404, "Canvas request not found or already completed.");
    }

    const body = await readJson(req, MAX_JSON_BYTES + 1024 * 1024);
    const { imagePath, bytes } = persistSubmittedImage(request, body);
    request.status = "submitted";
    request.updatedAt = Date.now();

    writeInboxMessage(request.pid, {
      type: "canvas_result",
      requestId: request.id,
      imagePath,
      mimeType: body.mimeType || "image/png",
      note: body.note?.trim() || undefined,
      prompt: request.prompt,
      mode: request.mode,
      project: request.project,
      from: body.deviceName,
      timestamp: new Date().toISOString(),
    });

    writeJson(res, 200, { ok: true, imagePath, bytes });
    setTimeout(() => requests.delete(request.id), 30_000).unref?.();
    return;
  }

  writeJson(res, 404, { ok: false, error: "Not found" });
}

function cleanupAndExit(code = 0) {
  try { unlinkSync(PID_PATH); } catch {}
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 500).unref?.();
}

process.on("SIGTERM", () => cleanupAndExit(0));
process.on("SIGINT", () => cleanupAndExit(0));
process.on("exit", () => { try { unlinkSync(PID_PATH); } catch {} });

ensureDir(stateDir);
ensureDir(mediaBaseDir);
ensureDir(inboxBaseDir);
server.on("error", (error) => {
  // Most likely another daemon won the race for the port. Exit quietly so the
  // client that spawned us falls back to the already-running daemon.
  console.error(`pi-canvas-daemon: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
server.listen(port, bindHost, () => {
  writeFileSync(PID_PATH, String(process.pid));
  console.log(`pi-canvas-daemon listening on ${bindHost}:${port} (pid ${process.pid})`);
});
}

// Only start the HTTP server when this file is run directly (node pi-canvas-server.mjs),
// not when imported (e.g. by preview.mjs to reuse renderAppHtml).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startDaemon();
}
