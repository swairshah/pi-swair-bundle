import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
// Markdown → HTML lives in the shared renderer, kept in lockstep with
// agent-magazine's render.go so Pi, Claude, and exe.dev all produce the same page.
import { renderMagazineHtml as renderShared } from "./render.mjs";

// agent-magazine's CLI handles remote publishing (POST Markdown to exe.dev + auth).
const AGENT_MAGAZINE_CLI = join(homedir(), "work", "projects", "agent-magazine", "magazine-cli");

const MAGAZINE_DIR = ".pi-magazines";
const DEFAULT_MAGAZINE_PORT = 18121;
const DEFAULT_MAGAZINE_BIND = "0.0.0.0";

type MagazineRecord = {
  id: string;
  title: string;
  filePath: string;
  filename: string;
  cwd: string;
  createdAt: number;
};



type MagazineParams = {
  title: string;
  markdown: string;
  deck?: string;
  kicker?: string;
  by?: string;
  filename?: string;
  open?: boolean;
  remote?: boolean;
};

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "magazine";
}

function timestampForFilename(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function safeFilename(title: string, requested?: string): string {
  const base = requested?.trim()
    ? requested.trim().replace(/[/\\:]/g, "-").replace(/\.html?$/i, "")
    : `${timestampForFilename()}-${slugify(title)}`;
  return `${base || "magazine"}.html`;
}

function envMagazinePort(): number {
  const raw = process.env.PI_MAGAZINE_PORT;
  if (!raw) return DEFAULT_MAGAZINE_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_MAGAZINE_PORT;
}

function getMagazineToken(): string {
  return process.env.PI_MAGAZINE_TOKEN?.trim() || "";
}

function withOptionalToken(url: string, token: string): string {
  if (!token) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function findTailscaleIp(): string | undefined {
  try {
    const out = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 700 }).trim();
    const first = out.split(/\s+/).find(Boolean);
    if (first) return first;
  } catch {
    // Tailscale may not be installed or running.
  }

  for (const values of Object.values(networkInterfaces())) {
    for (const item of values ?? []) {
      if (item.family !== "IPv4" || item.internal) continue;
      if (item.address.startsWith("100.")) return item.address;
    }
  }
  return undefined;
}

function getMagazineBaseUrl(port: number): string {
  if (process.env.PI_MAGAZINE_PUBLIC_URL?.trim()) {
    return process.env.PI_MAGAZINE_PUBLIC_URL.trim().replace(/\/$/, "");
  }

  const tailscaleIp = findTailscaleIp();
  const host = tailscaleIp || hostname();
  return `http://${host}:${port}`;
}

function getMagazineStateDir(): string {
  return join(homedir(), ".pi", "agent", "pi-magazine");
}

function getMagazineRegistryPath(): string {
  return process.env.PI_MAGAZINE_REGISTRY_PATH || join(getMagazineStateDir(), "registry.json");
}

function getMagazineServerPath(): string {
  const override = process.env.PI_MAGAZINE_SERVER_PATH?.trim();
  if (override) return override;
  // Prefer the daemon shipped alongside this extension (./magazine-server.mjs),
  // then fall back to the legacy location for older installs.
  const candidates = [
    fileURLToPath(new URL("./magazine-server.mjs", import.meta.url)),
    join(homedir(), ".pi", "agent", "extensions", "pi-magazine-server.mjs"),
  ];
  for (const candidate of candidates) {
    try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
  }
  return candidates[0];
}

function getMagazinePidPath(): string {
  return process.env.PI_MAGAZINE_PID_PATH || join(getMagazineStateDir(), "server.pid");
}

function readRegistry(): { records: MagazineRecord[] } {
  try {
    const parsed = JSON.parse(readFileSync(getMagazineRegistryPath(), "utf8"));
    const records = Array.isArray(parsed.records) ? parsed.records : [];
    return { records: records.filter((record: any) => record && typeof record.id === "string" && typeof record.filePath === "string") };
  } catch {
    return { records: [] };
  }
}

function writeRegistry(registry: { records: MagazineRecord[] }) {
  const stateDir = getMagazineStateDir();
  mkdirSync(stateDir, { recursive: true });
  const registryPath = getMagazineRegistryPath();
  const tmpPath = `${registryPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ records: registry.records }, null, 2));
  try {
    renameSync(tmpPath, registryPath);
  } catch {
    writeFileSync(registryPath, JSON.stringify({ records: registry.records }, null, 2));
  }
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

async function ensureMagazineServer(): Promise<{ baseUrl: string; publicUrl: string; port: number; token: string }> {
  const port = envMagazinePort();
  const token = getMagazineToken();
  const baseUrl = getMagazineBaseUrl(port);
  const publicUrl = withOptionalToken(baseUrl, token);

  const existing = await fetchDaemonHealth(port, token);
  if (existing?.name === "pi-magazine-daemon") return { baseUrl, publicUrl, port, token };
  if (existing?.name) {
    throw new Error(`Port ${port} is owned by ${existing.name}, not the standalone pi-magazine-daemon. Stop that older Pi process or set PI_MAGAZINE_PORT.`);
  }

  const serverPath = getMagazineServerPath();
  if (!existsSync(serverPath)) throw new Error(`Magazine server not found: ${serverPath}`);

  mkdirSync(getMagazineStateDir(), { recursive: true });
  const child = spawn(process.execPath, [serverPath], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      PI_MAGAZINE_PORT: String(port),
      PI_MAGAZINE_REGISTRY_PATH: getMagazineRegistryPath(),
    },
  });
  child.unref();

  const startedAt = Date.now();
  while (Date.now() - startedAt < 2500) {
    const health = await fetchDaemonHealth(port, token);
    if (health?.name === "pi-magazine-daemon") return { baseUrl, publicUrl, port, token };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`pi-magazine-daemon did not start on port ${port}`);
}

async function registerServedMagazine(filePath: string, title: string, cwd: string): Promise<string> {
  const broker = await ensureMagazineServer();
  const id = randomUUID();
  const filename = basename(filePath);
  const record: MagazineRecord = { id, title, filePath, filename, cwd, createdAt: Date.now() };
  const registry = readRegistry();
  registry.records = [record, ...registry.records.filter((item) => item.filePath !== filePath)].slice(0, 300);
  writeRegistry(registry);
  return withOptionalToken(`${broker.baseUrl}/m/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`, broker.token);
}

function splitCommandWords(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const char of input) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === "\\") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (escaping) current += "\\";
  if (current) words.push(current);
  return words;
}

function resolveInputPath(rawPath: string, cwd: string): string {
  let expanded = rawPath.trim();
  if (expanded.startsWith("file://")) expanded = fileURLToPath(expanded);
  if (expanded === "~") expanded = homedir();
  else if (expanded.startsWith("~/")) expanded = join(homedir(), expanded.slice(2));
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function inferMagazineTitle(filePath: string): string {
  try {
    const html = readFileSync(filePath, "utf8").slice(0, 256_000);
    const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = match?.[1]
      ?.replace(/<[^>]+>/g, "")
      .replace(/&mdash;|&#8212;/g, "—")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (title) return title.replace(/\s+—\s+Pi Magazine$/i, "");
  } catch {
    // Fall back to filename below.
  }

  return basename(filePath)
    .replace(/\.html?$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

async function addExistingMagazine(args: string, cwd: string): Promise<{ filePath: string; title: string; phoneUrl: string }> {
  const words = splitCommandWords(args);
  if (words[0] === "add") words.shift();
  if (words.length === 0) throw new Error("Usage: /magazine add <file.html> [title]");

  const filePath = resolveInputPath(words[0], cwd);
  if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  if (!/\.html?$/i.test(filePath)) throw new Error(`Not an HTML file: ${filePath}`);

  const explicitTitle = words.slice(1).join(" ").trim();
  const title = explicitTitle || inferMagazineTitle(filePath);
  const phoneUrl = await registerServedMagazine(filePath, title, cwd);
  return { filePath, title, phoneUrl };
}

function resolveMagazineCli(): string | undefined {
  const override = process.env.MAGAZINE_CLI?.trim();
  if (override && existsSync(override)) return override;
  if (existsSync(AGENT_MAGAZINE_CLI)) return AGENT_MAGAZINE_CLI;
  return undefined; // may still be on PATH as `magazine-cli`
}

// remotePublishMarkdown writes the Markdown next to the HTML and ships it to
// agent-magazine (exe.dev) via its CLI, which handles auth and returns a public
// URL. Best-effort: the local Tailscale copy is the fallback when unreachable.
function remotePublishMarkdown(outDir: string, htmlFilename: string, params: MagazineParams): { ok: boolean; publicUrl?: string; error?: string } {
  try {
    const mdPath = join(outDir, htmlFilename.replace(/\.html?$/i, ".md"));
    writeFileSync(mdPath, params.markdown ?? "", "utf8");
    const cli = resolveMagazineCli();
    const bin = cli || "magazine-cli";
    const args = ["publish", "--title", params.title || "Untitled", "--file", mdPath];
    if (params.deck) args.push("--deck", params.deck);
    if (params.kicker) args.push("--kicker", params.kicker);
    if (params.by) args.push("--by", params.by);
    const res = spawnSync(bin, args, { encoding: "utf8", timeout: 60_000 });
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { ok: false, error: `magazine-cli not found (looked at ${cli ?? "PATH"}). Set MAGAZINE_CLI.` };
      return { ok: false, error: res.error.message };
    }
    if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || `magazine-cli exited ${res.status}`).trim() };
    let publicUrl: string | undefined;
    try {
      // magazine-cli prints a pretty (multi-line) JSON object with public_url.
      const out = res.stdout;
      const parsed = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
      publicUrl = parsed.public_url || parsed.url;
    } catch {
      const m = (res.stdout + "\n" + res.stderr).match(/https?:\/\/[^\s"'<>]+\/m\/[^\s"'<>]+/);
      if (m) publicUrl = m[0];
    }
    return { ok: true, publicUrl };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function openBrowser(path: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function buildMagazinePrompt(args: string, remote = false): string {
  const userRequest = args.trim();
  const remoteLine = remote
    ? "\n- Set remote: true so it is also published to exe.dev (a public URL you can open anywhere)."
    : "";

  return `The user invoked /magazine with this request:\n\n${userRequest}\n\nDo the requested work, but deliver it as a readable web-magazine issue. Use the existing conversation context normally; do not ask the user to re-paste content that is already in the session. Use any normal tools you need for the substance of the request. When you have the final content, call the write_magazine tool exactly once.\n\nFor write_magazine:\n- Provide a concise title.\n- Provide a short italic-style deck/subtitle.\n- Provide polished Markdown for the article body.\n- Structure the Markdown with sections, short paragraphs, bullets or tables where useful.\n- If the request refers to a previous explanation/answer, use the conversation context to transform it instead of asking a follow-up.${remoteLine}\n\nAfter the tool succeeds, reply briefly with the saved path${remote ? " and the remote URL" : ""}. Do not paste the full article into chat unless the tool fails.`;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "write_magazine",
    label: "Write Magazine",
    description: "Render Markdown into a web-magazine HTML file in the workspace's .pi-magazines directory, serve it over Tailscale, optionally open it locally, and optionally publish it to exe.dev (remote).",
    promptSnippet: "Create polished /magazine issues from Markdown; open locally and optionally publish to exe.dev",
    promptGuidelines: [
      "Use write_magazine exactly once when a /magazine command asks for a readable web-magazine version of the answer.",
      "Pass polished Markdown for the body (the shared renderer turns it into the page); do not pass raw HTML.",
      "Set remote: true only when the user asked to publish remotely / to exe.dev / to share a public link.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["title", "markdown"],
      properties: {
        title: { type: "string", description: "Concise magazine issue title." },
        deck: { type: "string", description: "Short subtitle/deck shown under the headline." },
        kicker: { type: "string", description: "Tiny all-caps label above the title." },
        by: { type: "string", description: "Byline/author label. Defaults to Agent." },
        markdown: { type: "string", description: "Magazine article body in Markdown." },
        filename: { type: "string", description: "Optional HTML filename. .html is added if omitted." },
        open: { type: "boolean", description: "Open in browser after writing. Defaults to true." },
        remote: { type: "boolean", description: "Also publish to exe.dev (public URL via magazine-cli). Defaults to false." },
      },
    } as any,
    async execute(_toolCallId, params: MagazineParams, _signal, onUpdate, ctx) {
      const cwd = ctx?.cwd || process.cwd();
      const outDir = join(cwd, MAGAZINE_DIR);
      mkdirSync(outDir, { recursive: true });

      const filename = safeFilename(params.title, params.filename);
      const outPath = join(outDir, filename);
      const html = renderShared({
        title: params.title,
        deck: params.deck,
        kicker: params.kicker,
        by: params.by,
        markdown: params.markdown,
      });
      writeFileSync(outPath, html, "utf8");

      let phoneUrl: string | undefined;
      let phoneServerError: string | undefined;
      try {
        phoneUrl = await registerServedMagazine(outPath, params.title, cwd);
      } catch (error) {
        phoneUrl = undefined;
        phoneServerError = error instanceof Error ? error.message : String(error);
      }

      onUpdate?.({ content: [{ type: "text", text: phoneUrl ? `Wrote ${outPath}\nPhone URL: ${phoneUrl}` : `Wrote ${outPath}` }] });

      let opened = false;
      if (params.open !== false) {
        try {
          await openBrowser(outPath);
          opened = true;
        } catch {
          opened = false;
        }
      }

      let remoteUrl: string | undefined;
      let remoteError: string | undefined;
      if (params.remote) {
        const r = remotePublishMarkdown(outDir, filename, params);
        if (r.ok) remoteUrl = r.publicUrl;
        else remoteError = r.error;
      }

      return {
        content: [
          {
            type: "text",
            text: [
              opened ? `Magazine created and opened: ${outPath}` : `Magazine created: ${outPath}`,
              phoneUrl ? `Phone URL: ${phoneUrl}` : undefined,
              phoneServerError ? `Phone server unavailable: ${phoneServerError}` : undefined,
              remoteUrl ? `Remote URL: ${remoteUrl}` : undefined,
              remoteError ? `Remote publish failed (kept local copy): ${remoteError}` : undefined,
            ].filter(Boolean).join("\n"),
          },
        ],
        details: { path: outPath, opened, phoneUrl, phoneServerError, remoteUrl, remoteError },
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const broker = await ensureMagazineServer();
      ctx.ui.setStatus("magazine", "magazine: ready");
      void broker;
    } catch {
      ctx.ui.setStatus("magazine", "magazine: off");
    }
  });

  pi.registerCommand("magazine", {
    description: "Publish a request as a web magazine in ./.pi-magazines (prefix 'remote' to also publish to exe.dev)",
    handler: async (args, ctx) => {
      const trimmed = (args || "").trim();

      if (trimmed.startsWith("add ")) {
        try {
          const result = await addExistingMagazine(trimmed, ctx.cwd || process.cwd());
          ctx.ui.notify([
            `Added magazine: ${result.title}`,
            `File: ${result.filePath}`,
            `Phone URL: ${result.phoneUrl}`,
          ].join("\n"), "info");
        } catch (error) {
          ctx.ui.notify(`Could not add magazine: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (trimmed === "status" || trimmed === "open" || trimmed === "archive" || trimmed.startsWith("server ")) {
        try {
          const port = envMagazinePort();
          const token = getMagazineToken();
          const serverAction = trimmed.startsWith("server ") ? trimmed.slice("server ".length).trim() : "";

          if (serverAction === "stop" || serverAction === "restart") {
            const health = await fetchDaemonHealth(port, token);
            const pid = Number(health?.pid || readFileSync(getMagazinePidPath(), "utf8"));
            if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGTERM");
            await new Promise((resolve) => setTimeout(resolve, 350));
            if (serverAction === "stop") {
              ctx.ui.notify("Pi Magazine server stopped.", "info");
              return;
            }
          }

          const broker = await ensureMagazineServer();
          const health = await fetchDaemonHealth(broker.port, broker.token);
          if (trimmed === "open") await openBrowser(broker.publicUrl);
          if (trimmed === "archive") await openBrowser(`${broker.publicUrl.replace(/\?.*$/, "")}/archive${broker.token ? `?token=${encodeURIComponent(broker.token)}` : ""}`);
          ctx.ui.notify([
            `Pi Magazine server: ${broker.publicUrl}`,
            `PID: ${health?.pid ?? "unknown"}`,
            `Port: ${broker.port}`,
            `Recent: ${health?.recent ?? "?"} · Archived: ${health?.archived ?? "?"}`,
            `Registry: ${getMagazineRegistryPath()}`,
            `Directory per workspace: ${MAGAZINE_DIR}`,
            "Usage: /magazine <what to turn into a web magazine>",
            "Add existing: /magazine add <file.html> [title]",
            "Archive: /magazine archive",
            "Server: /magazine server start|stop|restart",
          ].join("\n"), "info");
        } catch (error) {
          ctx.ui.notify(`Pi Magazine server error: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }

      if (!trimmed) {
        ctx.ui.notify("Usage: /magazine [remote] <what to turn into a web magazine>, /magazine add <file.html>, or /magazine status", "info");
        return;
      }

      // Leading "remote" → also publish to exe.dev.
      let remote = false;
      let subject = trimmed;
      const remoteMatch = subject.match(/^remote\b\s*/i);
      if (remoteMatch) {
        remote = true;
        subject = subject.slice(remoteMatch[0].length).trim();
      }
      if (remote && !subject) {
        ctx.ui.notify("Usage: /magazine remote <what to turn into a web magazine>", "info");
        return;
      }

      const prompt = buildMagazinePrompt(subject, remote);
      ctx.ui.notify(`Magazine mode${remote ? " (local + remote exe.dev)" : ""}: saving output under ${join(ctx.cwd || process.cwd(), MAGAZINE_DIR)}`, "info");

      try {
        if (ctx.isIdle?.()) {
          pi.sendUserMessage(prompt);
        } else {
          pi.sendUserMessage(prompt, { deliverAs: "followUp" });
        }
      } catch (error) {
        ctx.ui.notify(`Could not start magazine request: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
