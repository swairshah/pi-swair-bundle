import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { networkInterfaces, homedir, hostname } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lookup as dnsLookup } from "node:dns/promises";

const DEFAULT_PORT = 18120;
const MAX_IMAGE_INLINE_BYTES = 8 * 1024 * 1024;

type CanvasMode = "auto" | "draw" | "photo" | "annotate";
type CanvasRequestStatus = "pending" | "claimed" | "submitted" | "cancelled";

type CanvasRequest = {
  id: string;
  pid: number;
  cwd: string;
  project: string;
  mode: CanvasMode;
  prompt?: string;
  initialImagePath?: string;
  initialImageMimeType?: string;
  initialImageName?: string;
  createdAt: number;
  updatedAt: number;
  status: CanvasRequestStatus;
  claimedBy?: string;
};

type CreateRequestBody = {
  pid: number;
  cwd: string;
  project: string;
  mode: CanvasMode;
  prompt?: string;
  initialImagePath?: string;
  initialImageMimeType?: string;
  initialImageName?: string;
};

type InboxMessage = {
  type: "canvas_result";
  requestId: string;
  imagePath: string;
  mimeType: string;
  note?: string;
  prompt?: string;
  mode: CanvasMode;
  project?: string;
  from?: string;
  timestamp: string;
};

type DaemonInfo = {
  baseUrl: string;
  token: string;
  features: string[];
  pid?: number;
};

const stateDir = join(homedir(), ".pi", "agent", "pi-canvas");
const inboxBaseDir = join(homedir(), ".pi", "agent", "pi-canvas-inbox");
const mediaBaseDir = join(homedir(), ".pi", "agent", "pi-canvas-media");

function envPort(): number {
  const raw = process.env.PI_CANVAS_PORT;
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT;
}

function ensureDir(path: string) {
  mkdirSync(path, { recursive: true });
}

function getConfiguredToken(): string {
  // No token by default. Tailscale is the intended access boundary for the MVP.
  // Set PI_CANVAS_TOKEN only if you explicitly want URL/bearer-token auth.
  return process.env.PI_CANVAS_TOKEN?.trim() || "";
}

function projectNameForCwd(cwd: string): string {
  return basename(cwd) || "pi";
}

function normalizeMode(value: string | undefined): CanvasMode | undefined {
  const mode = value?.trim().toLowerCase();
  if (mode === "draw" || mode === "photo" || mode === "annotate" || mode === "auto") return mode;
  return undefined;
}

function parseCanvasArgs(args: string | undefined): { mode: CanvasMode; prompt?: string; special?: "status" | "open" } {
  const trimmed = args?.trim() ?? "";
  if (!trimmed) return { mode: "auto" };

  const [first, ...rest] = trimmed.split(/\s+/);
  if (first === "status") return { mode: "auto", special: "status" };
  if (first === "open") return { mode: "auto", special: "open" };

  const mode = normalizeMode(first);
  if (mode) {
    const prompt = rest.join(" ").trim();
    return { mode, prompt: prompt || undefined };
  }

  return { mode: "auto", prompt: trimmed };
}

function imageMimeForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return undefined;
}

function splitWords(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (const char of input) {
    if (escaping) { current += char; escaping = false; continue; }
    if (char === "\\") { escaping = true; continue; }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/\s/.test(char)) {
      if (current) { words.push(current); current = ""; }
      continue;
    }
    current += char;
  }
  if (current) words.push(current);
  return words;
}

function resolveInputPath(rawPath: string, cwd: string): string {
  let value = rawPath.trim();
  if (value === "~") value = homedir();
  else if (value.startsWith("~/")) value = join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(cwd, value);
}

function findChromeExecutable(): string | undefined {
  const candidates = [
    process.env.PI_CANVAS_CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean) as string[];
  return candidates.find((candidate) => existsSync(candidate));
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

// Screenshot a page (a file:// URL for a local HTML file, or an http(s) URL for a
// running dev server) into the server-managed media dir.
function renderPageToImage(url: string, pid: number, name: string): { imagePath: string; mimeType: string; name: string } {
  const chrome = findChromeExecutable();
  if (!chrome) throw new Error("Cannot render page: Chrome/Chromium was not found for screenshot rendering.");
  const dir = join(mediaBaseDir, String(pid));
  ensureDir(dir);
  const imagePath = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-page.png`);
  const result = spawnSync(chrome, [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--window-size=1280,1600",
    `--screenshot=${imagePath}`,
    url,
  ], { encoding: "utf8", timeout: 20_000 });
  if (result.error) throw result.error;
  if (result.status !== 0 || !existsSync(imagePath)) {
    throw new Error(`Cannot render page: screenshot failed (${result.stderr || result.stdout || result.status}).`);
  }
  return { imagePath, mimeType: "image/png", name: `${name}.png` };
}

// Given a resolved annotation target (local file path or http(s) URL), produce the
// preloaded canvas image. Returns undefined if the target isn't annotatable.
function buildInitialAnnotation(target: string, promptText: string | undefined, pid: number):
  { prompt?: string; initialImagePath?: string; initialImageMimeType?: string; initialImageName?: string } | undefined {
  if (isHttpUrl(target)) {
    const rendered = renderPageToImage(target.trim(), pid, basename(new URL(target).pathname) || "page");
    return { prompt: promptText || `Annotate ${target}`, initialImagePath: rendered.imagePath, initialImageMimeType: rendered.mimeType, initialImageName: rendered.name };
  }
  if (!existsSync(target)) return undefined;
  const imageMime = imageMimeForPath(target);
  if (imageMime) {
    // Copy into the server-managed media dir so the daemon can safely serve it
    // (it only reads initial images that resolve inside mediaBaseDir).
    const dir = join(mediaBaseDir, String(pid));
    ensureDir(dir);
    const managed = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-target${extname(target).toLowerCase()}`);
    copyFileSync(target, managed);
    return { prompt: promptText || `Annotate ${basename(target)}`, initialImagePath: managed, initialImageMimeType: imageMime, initialImageName: basename(target) };
  }
  const ext = extname(target).toLowerCase();
  if (ext === ".html" || ext === ".htm") {
    const rendered = renderPageToImage(pathToFileURL(target).toString(), pid, basename(target));
    return { prompt: promptText || `Annotate ${basename(target)}`, initialImagePath: rendered.imagePath, initialImageMimeType: rendered.mimeType, initialImageName: rendered.name };
  }
  return undefined;
}

// Block cloud-metadata / link-local and unspecified addresses — never legitimate
// annotation targets. Loopback and RFC1918 private ranges are intentionally
// allowed: the use case is screenshotting local and dev-server pages.
function isBlockedRenderAddress(ip: string): boolean {
  if (ip === "0.0.0.0" || ip === "::") return true;
  const v4 = ip.toLowerCase().startsWith("::ffff:") ? ip.slice(ip.lastIndexOf(":") + 1) : ip;
  if (/^169\.254\./.test(v4)) return true; // IPv4 link-local incl. 169.254.169.254 metadata
  if (/^fe[89ab]/i.test(ip)) return true;  // IPv6 link-local fe80::/10
  return false;
}

// Validate a URL before handing it to headless Chrome: http(s) only, no embedded
// credentials, and not resolving to a link-local/metadata address (checked across
// every resolved IP to defend against DNS rebinding). Returns a sanitized URL.
async function assertRenderableUrl(rawUrl: string): Promise<string> {
  let u: URL;
  try { u = new URL(rawUrl.trim()); } catch { throw new Error(`Invalid URL: ${rawUrl}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Only http(s) pages can be rendered (got ${u.protocol}).`);
  }
  if (u.username || u.password) throw new Error("URLs with embedded credentials are not allowed.");
  let addrs: Array<{ address: string }>;
  try { addrs = await dnsLookup(u.hostname, { all: true }); } catch { throw new Error(`Cannot resolve host: ${u.hostname}`); }
  for (const a of addrs) {
    if (isBlockedRenderAddress(a.address)) {
      throw new Error(`Refusing to render ${u.hostname}: resolves to blocked address ${a.address}.`);
    }
  }
  u.username = "";
  u.password = "";
  return u.toString();
}

async function postJson<T>(url: string, token: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof payload?.error === "string" ? payload.error : response.statusText;
    throw new Error(message);
  }
  return payload as T;
}

function withOptionalToken(url: string, token: string): string {
  if (!token) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function getTailnetOrLocalUrl(port: number, token: string): string {
  if (process.env.PI_CANVAS_PUBLIC_URL?.trim()) {
    const publicUrl = process.env.PI_CANVAS_PUBLIC_URL.trim().replace(/\/$/, "");
    return withOptionalToken(`${publicUrl}/`, token);
  }

  const tailscaleIp = findTailscaleIp();
  if (tailscaleIp) return withOptionalToken(`http://${tailscaleIp}:${port}/`, token);

  return withOptionalToken(`http://${hostname()}:${port}/`, token);
}

function findTailscaleIp(): string | undefined {
  try {
    const out = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 700 }).trim();
    const first = out.split(/\s+/).find(Boolean);
    if (first) return first;
  } catch {
    // Tailscale CLI may not be installed or on PATH.
  }

  const nets = networkInterfaces();
  for (const values of Object.values(nets)) {
    for (const item of values ?? []) {
      if (item.family !== "IPv4" || item.internal) continue;
      if (item.address.startsWith("100.")) return item.address;
    }
  }
  return undefined;
}

function openBrowser(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

// --- Standalone Canvas daemon: spawn, probe, stop, restart ---------------------
//
// The Canvas HTTP server runs as its own process (pi-canvas-server.mjs) so it is
// not owned by any Pi session. Every Pi process here is purely a client of it.

function getDaemonServerPath(): string {
  const override = process.env.PI_CANVAS_SERVER_PATH?.trim();
  if (override) return override;
  const candidates = [
    fileURLToPath(new URL("./pi-canvas-server.mjs", import.meta.url)),
    join(homedir(), ".pi", "agent", "extensions", "pi-canvas-server.mjs"),
  ];
  for (const candidate of candidates) {
    try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
  }
  return candidates[0];
}

function getDaemonPidPath(): string {
  return process.env.PI_CANVAS_PID_PATH || join(stateDir, "server.pid");
}

async function fetchDaemonHealth(port: number, token: string): Promise<any | undefined> {
  const url = withOptionalToken(`http://127.0.0.1:${port}/health`, token);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(700) });
    if (!response.ok) return undefined;
    return await response.json().catch(() => undefined);
  } catch {
    return undefined;
  }
}

async function getDaemonPid(): Promise<number | undefined> {
  const health = await fetchDaemonHealth(envPort(), getConfiguredToken());
  if (Number.isInteger(health?.pid) && health.pid > 0) return health.pid;
  try {
    const pid = Number(readFileSync(getDaemonPidPath(), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) return pid;
  } catch {
    // No pidfile.
  }
  return undefined;
}

async function ensureCanvasServer(): Promise<DaemonInfo> {
  const token = getConfiguredToken();
  const port = envPort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const existing = await fetchDaemonHealth(port, token);
  if (existing?.name === "pi-canvas-daemon") {
    return { baseUrl, token, features: Array.isArray(existing.features) ? existing.features : ["initial-image"], pid: existing.pid };
  }
  if (existing?.name) {
    throw new Error(`Port ${port} is owned by ${existing.name}, not the standalone pi-canvas-daemon. Stop that process or set PI_CANVAS_PORT.`);
  }

  const serverPath = getDaemonServerPath();
  if (!existsSync(serverPath)) {
    throw new Error(`Pi Canvas server not found: ${serverPath}. Set PI_CANVAS_SERVER_PATH to its location.`);
  }

  ensureDir(stateDir);
  const child = spawn(process.execPath, [serverPath], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_CANVAS_PORT: String(port) },
  });
  child.unref();

  const startedAt = Date.now();
  while (Date.now() - startedAt < 3000) {
    const health = await fetchDaemonHealth(port, token);
    if (health?.name === "pi-canvas-daemon") {
      return { baseUrl, token, features: Array.isArray(health.features) ? health.features : ["initial-image"], pid: health.pid };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`pi-canvas-daemon did not start on port ${port}.`);
}

async function stopCanvasServer(): Promise<{ stopped: boolean; message: string }> {
  const pid = await getDaemonPid();
  if (!pid) return { stopped: false, message: "No Pi Canvas server is running." };

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    return { stopped: false, message: `Could not stop Pi Canvas server (pid ${pid}): ${error instanceof Error ? error.message : String(error)}` };
  }

  const until = Date.now() + 2500;
  while (Date.now() < until) {
    if (!(await fetchDaemonHealth(envPort(), getConfiguredToken()))) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { stopped: true, message: `Stopped Pi Canvas server (pid ${pid}).` };
}

async function restartCanvasServer(): Promise<{ message: string; daemon: DaemonInfo; url: string }> {
  const stopped = await stopCanvasServer();
  const daemon = await ensureCanvasServer();
  const url = getTailnetOrLocalUrl(envPort(), daemon.token);
  return { message: stopped.message, daemon, url };
}

function buildCanvasMessage(msg: InboxMessage): string {
  const lines = [
    "Canvas input received. Please inspect and use this image in your answer.",
    `Image path: ${msg.imagePath}`,
    `Mode: ${msg.mode}`,
  ];
  if (msg.prompt) lines.push(`Original prompt: ${msg.prompt}`);
  if (msg.note) lines.push(`User note: ${msg.note}`);
  return lines.join("\n");
}

type CanvasUserContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function readImageContent(msg: InboxMessage): CanvasUserContent[] {
  const text = buildCanvasMessage(msg);
  try {
    const stat = statSync(msg.imagePath);
    if (stat.size > MAX_IMAGE_INLINE_BYTES) return [{ type: "text", text }];
    const data = readFileSync(msg.imagePath).toString("base64");
    return [
      { type: "text", text },
      { type: "image", data, mimeType: msg.mimeType || "image/png" },
    ];
  } catch {
    return [{ type: "text", text }];
  }
}

export default function (pi: ExtensionAPI) {
  let lastCtx: ExtensionContext | undefined;
  let inboxWatcher: FSWatcher | undefined;
  let inboxTimer: ReturnType<typeof setTimeout> | undefined;
  const myPid = process.pid;
  const myInboxDir = join(inboxBaseDir, String(myPid));

  function deliverCanvasResult(msg: InboxMessage) {
    const content = readImageContent(msg);
    try {
      if (lastCtx?.isIdle?.()) {
        pi.sendUserMessage(content);
      } else {
        pi.sendUserMessage(content, { deliverAs: "followUp" });
      }
    } catch {
      pi.sendMessage({ customType: "pi-canvas", content: buildCanvasMessage(msg), display: true }, { triggerTurn: true, deliverAs: "followUp" });
    }
  }

  function processInbox() {
    ensureDir(myInboxDir);
    let files: string[] = [];
    try {
      files = readdirSync(myInboxDir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return;
    }

    for (const file of files) {
      const filePath = join(myInboxDir, file);
      try {
        const msg = JSON.parse(readFileSync(filePath, "utf8")) as InboxMessage;
        if (msg.type === "canvas_result" && msg.imagePath) deliverCanvasResult(msg);
      } catch {
        // Ignore bad inbox files.
      } finally {
        try { unlinkSync(filePath); } catch {}
      }
    }
  }

  function startInboxWatcher() {
    ensureDir(myInboxDir);
    processInbox();
    if (inboxWatcher) return;
    try {
      inboxWatcher = watch(myInboxDir, () => {
        if (inboxTimer) clearTimeout(inboxTimer);
        inboxTimer = setTimeout(() => {
          inboxTimer = undefined;
          processInbox();
        }, 75);
      });
    } catch {
      // fs.watch can fail on some filesystems; /canvas submission still writes files.
    }
  }

  async function createCanvasRequest(mode: CanvasMode, prompt: string | undefined, ctx: ExtensionContext, target?: string) {
    const daemon = await ensureCanvasServer();
    const port = envPort();
    const deviceUrl = getTailnetOrLocalUrl(port, daemon.token);
    const cwd = ctx.cwd || process.cwd();

    // Resolve the annotation target: the explicit `file`, else the first token of
    // the prompt (the `/canvas annotate <file|url> ...` form).
    let targetArg = target;
    let promptText = prompt;
    if (mode === "annotate" && !targetArg && prompt) {
      const words = splitWords(prompt.trim());
      const first = words[0];
      if (first && (isHttpUrl(first) || existsSync(resolveInputPath(first, cwd)))) {
        targetArg = first;
        promptText = words.slice(1).join(" ").trim() || undefined;
      }
    }

    let initial: { prompt?: string; initialImagePath?: string; initialImageMimeType?: string; initialImageName?: string };
    if (mode === "annotate" && targetArg) {
      // URLs are validated (and sanitized) before they ever reach headless Chrome.
      const resolvedTarget = isHttpUrl(targetArg) ? await assertRenderableUrl(targetArg) : resolveInputPath(targetArg, cwd);
      const built = buildInitialAnnotation(resolvedTarget, promptText, myPid);
      if (!built) throw new Error(`Cannot annotate "${targetArg}": expected an image, an HTML file, or an http(s) URL.`);
      initial = built;
    } else {
      initial = { prompt };
    }

    if (initial.initialImagePath && !daemon.features?.includes("initial-image")) {
      throw new Error("The running Pi Canvas server cannot preload annotation targets. Run /canvas server restart, then retry.");
    }

    const payload: CreateRequestBody = {
      pid: myPid,
      cwd,
      project: projectNameForCwd(cwd),
      mode,
      prompt: initial.prompt,
      initialImagePath: initial.initialImagePath,
      initialImageMimeType: initial.initialImageMimeType,
      initialImageName: initial.initialImageName,
    };
    const result = await postJson<{ ok: true; request: CanvasRequest }>(`${daemon.baseUrl}/api/requests`, daemon.token, payload);
    ctx.ui.setStatus("canvas", "canvas: pending");
    ctx.ui.notify([
      `Canvas request ready (${result.request.mode}).`,
      "Open Pi Canvas on any Tailscale device:",
      deviceUrl,
    ].join("\n"), "info");
    return { request: result.request, deviceUrl, daemon };
  }

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    startInboxWatcher();
    try {
      const daemon = await ensureCanvasServer();
      const url = getTailnetOrLocalUrl(envPort(), daemon.token);
      ctx.ui.setStatus("canvas", "canvas: ready");
      // Keep startup quiet; /canvas status shows URL.
      void url;
    } catch {
      ctx.ui.setStatus("canvas", "canvas: off");
    }
  });

  pi.on("session_shutdown", async () => {
    if (inboxTimer) clearTimeout(inboxTimer);
    inboxWatcher?.close();
    inboxWatcher = undefined;
    try { rmSync(myInboxDir, { recursive: true, force: true }); } catch {}
    // Never stop the shared Canvas daemon here: it is a standalone process that
    // must outlive this Pi session so other sessions and devices keep working.
  });

  pi.registerTool({
    name: "request_canvas",
    label: "Request Canvas",
    description: "Request drawing, photo, or photo-annotation input from the user's phone/iPad/browser via Pi Canvas.",
    promptSnippet: "Request visual input from the user via Pi Canvas: draw, photo, or annotate a photo",
    promptGuidelines: [
      "Use request_canvas when the user asks to draw something, show something on canvas, use canvas, take or upload a photo, or annotate an image/photo/page.",
      "When the user wants to annotate or mark up a specific page or file (e.g. 'give me the page to annotate', 'let me annotate index.html', 'mark up this screenshot'), call request_canvas with the `file` parameter set to that page. `file` accepts a local image path, a local HTML file path, or an http(s) URL (e.g. a running dev server). Pi Canvas renders it and preloads it on the canvas. Resolve a vague reference like 'the page' to the actual file you have been working on, using the conversation/cwd context; do not ask for the path if you can infer it.",
      "Put the user-facing instruction (what to annotate / what you want back) in `prompt`; put the page/file in `file`. Do not pack the path into `prompt`.",
      "Do not claim you cannot receive drawings or photos; request_canvas can ask the user's phone/iPad/browser for visual input.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: {
          type: "string",
          enum: ["auto", "draw", "photo", "annotate"],
          description: "Input mode to request. Use annotate for drawing over a preloaded page/image. Ignored (forced to annotate) when `file` is set.",
          default: "auto",
        },
        prompt: {
          type: "string",
          description: "Short instruction shown to the user on the Canvas page (what to annotate, what you want back).",
        },
        file: {
          type: "string",
          description: "Page to preload on the canvas for annotation: a local image path, a local HTML file path, or an http(s) URL (e.g. http://localhost:3000). Setting this implies annotate mode.",
        },
      },
    } as any,
    async execute(_toolCallId, params: { mode?: CanvasMode; prompt?: string; file?: string }, _signal, _onUpdate, toolCtx) {
      lastCtx = toolCtx as ExtensionContext;
      startInboxWatcher();
      const file = typeof params.file === "string" && params.file.trim() ? params.file.trim() : undefined;
      const mode = file ? "annotate" : (normalizeMode(params.mode) ?? "auto");
      const prompt = typeof params.prompt === "string" && params.prompt.trim() ? params.prompt.trim() : undefined;
      try {
        const { request, deviceUrl } = await createCanvasRequest(mode, prompt, toolCtx as ExtensionContext, file);
        return {
          content: [{ type: "text", text: `Canvas request ready (${request.mode}). Open: ${deviceUrl}` }],
          details: { request, deviceUrl },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Pi Canvas error: ${error instanceof Error ? error.message : String(error)}` }],
          details: { error: true },
        };
      }
    },
  });

  pi.registerCommand("canvas", {
    description: "Request drawing/photo input from any Tailscale-connected phone, iPad, or browser",
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: "status", label: "status" },
        { value: "open", label: "open" },
        { value: "draw", label: "draw" },
        { value: "photo", label: "photo" },
        { value: "annotate", label: "annotate" },
        { value: "server status", label: "server status" },
        { value: "server start", label: "server start" },
        { value: "server stop", label: "server stop" },
        { value: "server restart", label: "server restart" },
      ];
      const normalized = prefix.trimStart().toLowerCase();
      const filtered = items.filter((item) => item.value.startsWith(normalized));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      lastCtx = ctx;
      startInboxWatcher();
      const trimmed = (args || "").trim();

      try {
        if (trimmed === "server restart") {
          const result = await restartCanvasServer();
          ctx.ui.setStatus("canvas", "canvas: ready");
          ctx.ui.notify([
            result.message,
            `Pi Canvas server (pid ${result.daemon.pid ?? "?"}) ready.`,
            `Home Screen URL: ${result.url}`,
            "Reload the page on your phone to pick up new CSS/JS.",
          ].join("\n"), "info");
          return;
        }

        if (trimmed === "server stop") {
          const result = await stopCanvasServer();
          if (result.stopped) ctx.ui.setStatus("canvas", "canvas: off");
          ctx.ui.notify(result.message, result.stopped ? "info" : "error");
          return;
        }

        if (trimmed === "server start") {
          const daemon = await ensureCanvasServer();
          const url = getTailnetOrLocalUrl(envPort(), daemon.token);
          ctx.ui.setStatus("canvas", "canvas: ready");
          ctx.ui.notify([
            `Pi Canvas server (pid ${daemon.pid ?? "?"}) ready.`,
            `Home Screen URL: ${url}`,
          ].join("\n"), "info");
          return;
        }

        const parsed = parseCanvasArgs(args);

        if (parsed.special === "status" || trimmed === "server status") {
          const daemon = await ensureCanvasServer();
          const url = getTailnetOrLocalUrl(envPort(), daemon.token);
          ctx.ui.notify([
            "Pi Canvas: standalone daemon",
            `Daemon PID: ${daemon.pid ?? "unknown"}`,
            `Port: ${envPort()}`,
            `Home Screen URL: ${url}`,
            `Inbox: ${myInboxDir}`,
            "Usage: /canvas [draw|photo|annotate] [optional prompt]",
            "Server: /canvas server start|stop|restart",
          ].join("\n"), "info");
          return;
        }

        if (parsed.special === "open") {
          const daemon = await ensureCanvasServer();
          const url = getTailnetOrLocalUrl(envPort(), daemon.token);
          await openBrowser(url);
          ctx.ui.notify("Pi Canvas opened locally. Use the same URL from your phone/iPad Home Screen.", "info");
          return;
        }

        await createCanvasRequest(parsed.mode, parsed.prompt, ctx);
      } catch (error) {
        ctx.ui.setStatus("canvas", "canvas: error");
        ctx.ui.notify(`Pi Canvas error: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
