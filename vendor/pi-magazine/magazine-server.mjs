#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";

const DEFAULT_PORT = 18121;
const DEFAULT_BIND = "0.0.0.0";
const STATE_DIR = join(homedir(), ".pi", "agent", "pi-magazine");
const REGISTRY_PATH = process.env.PI_MAGAZINE_REGISTRY_PATH || join(STATE_DIR, "registry.json");
const PID_PATH = process.env.PI_MAGAZINE_PID_PATH || join(STATE_DIR, "server.pid");
const ARCHIVE_AFTER_MS = Number(process.env.PI_MAGAZINE_ARCHIVE_AFTER_HOURS || 24) * 60 * 60 * 1000;
const INDEX_LIMIT = Number(process.env.PI_MAGAZINE_INDEX_LIMIT || 50);
const ARCHIVE_LIMIT = Number(process.env.PI_MAGAZINE_ARCHIVE_LIMIT || 300);

function envPort() {
  const raw = process.env.PI_MAGAZINE_PORT;
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT;
}

function envBind() {
  return process.env.PI_MAGAZINE_BIND || DEFAULT_BIND;
}

function token() {
  return process.env.PI_MAGAZINE_TOKEN?.trim() || "";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function withOptionalToken(url, t) {
  if (!t) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(t)}`;
}

function isAuthorized(req, t, url) {
  if (!t) return true;
  if (url.searchParams.get("token") === t) return true;
  return req.headers.authorization === `Bearer ${t}`;
}

function findTailscaleIp() {
  try {
    const out = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 700 }).trim();
    const first = out.split(/\s+/).find(Boolean);
    if (first) return first;
  } catch {}

  for (const values of Object.values(networkInterfaces())) {
    for (const item of values ?? []) {
      if (item.family !== "IPv4" || item.internal) continue;
      if (item.address.startsWith("100.")) return item.address;
    }
  }
  return undefined;
}

function baseUrl(port) {
  if (process.env.PI_MAGAZINE_PUBLIC_URL?.trim()) return process.env.PI_MAGAZINE_PUBLIC_URL.trim().replace(/\/$/, "");
  return `http://${findTailscaleIp() || hostname()}:${port}`;
}

function write(res, statusCode, contentType, body) {
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Cache-Control": "no-cache, no-store, must-revalidate",
  });
  res.end(body);
}

function readRegistry() {
  try {
    const parsed = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
    const records = Array.isArray(parsed.records) ? parsed.records : [];
    return records.filter((r) => r && typeof r.id === "string" && typeof r.filePath === "string");
  } catch {
    return [];
  }
}

function getVisibleRecords() {
  const now = Date.now();
  const records = readRegistry()
    .filter((record) => existsSync(record.filePath))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const recent = records.filter((record) => now - Number(record.createdAt || 0) <= ARCHIVE_AFTER_MS).slice(0, INDEX_LIMIT);
  const archive = records.filter((record) => now - Number(record.createdAt || 0) > ARCHIVE_AFTER_MS).slice(0, ARCHIVE_LIMIT);
  return { recent, archive, total: records.length };
}

function renderRecordList(records, t, emptyText) {
  if (!records.length) return `<li><span>${emptyText}</span></li>`;
  return records.map((record) => {
    const filename = record.filename || record.filePath.split(/[\\/]/).pop() || "magazine.html";
    const href = withOptionalToken(`/m/${encodeURIComponent(record.id)}/${encodeURIComponent(filename)}`, t);
    const age = record.createdAt ? new Date(Number(record.createdAt)).toLocaleString() : "unknown date";
    return `<li><a href="${href}">${escapeHtml(record.title || filename)}</a><small>${escapeHtml(age)} · ${escapeHtml(filename)} · ${escapeHtml(record.cwd || "")}</small></li>`;
  }).join("\n");
}

function renderPage({ publicUrl, t, mode }) {
  const { recent, archive, total } = getVisibleRecords();
  const showingArchive = mode === "archive";
  const records = showingArchive ? archive : recent;
  const archiveHref = withOptionalToken("/archive", t);
  const homeHref = withOptionalToken("/", t);
  const links = renderRecordList(
    records,
    t,
    showingArchive ? "No archived magazines yet." : "No recent magazines. Run <code>/magazine ...</code> first.",
  );
  const subtitle = showingArchive
    ? `Older than ${Math.round(ARCHIVE_AFTER_MS / 36e5)} hours · ${archive.length} archived`
    : `Recent issues · archived after ${Math.round(ARCHIVE_AFTER_MS / 36e5)} hours`;
  const nav = showingArchive
    ? `<a class="nav" href="${homeHref}">← Recent</a>`
    : `<a class="nav" href="${archiveHref}">Archive (${archive.length}) →</a>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${showingArchive ? "Pi Magazine Archive" : "Pi Magazines"}</title><style>
    body{margin:0;background:#f6f1e7;color:#121212;font:18px/1.55 ui-serif,Georgia,serif;padding:40px 22px}main{max-width:760px;margin:auto}header{display:flex;align-items:end;justify-content:space-between;gap:16px;border-bottom:2px solid #222;padding-bottom:18px}h1{font-size:42px;line-height:1;margin:0 0 8px}p{color:#555;margin:0}.nav{font-size:16px;white-space:nowrap}ul{list-style:none;padding:0;margin:28px 0;border-top:1px solid #222}li{padding:16px 0;border-bottom:1px solid #d2c8b8}a{font-size:22px;color:#121212;text-decoration-thickness:1px;text-underline-offset:.18em}small{display:block;color:#777;margin-top:4px;font-size:13px;word-break:break-all}code{background:#efe7d6;padding:1px 5px;border-radius:3px}.meta{margin-top:12px;font-size:14px;color:#777}@media(max-width:640px){header{display:block}.nav{display:inline-block;margin-top:12px}}@media(prefers-color-scheme:dark){body{background:#121110;color:#ecebe5}p,small,.meta{color:#9d988e}li,ul,header{border-color:#3a3630}a{color:#ecebe5}code{background:#1e1c19}}
  </style></head><body><main><header><div><h1>${showingArchive ? "Archive" : "Pi Magazines"}</h1><p>${escapeHtml(subtitle)}</p></div>${nav}</header><p class="meta">Phone URL: <code>${escapeHtml(publicUrl)}</code> · ${total} total indexed</p><ul>${links}</ul></main></body></html>`;
}

function serveFont(name, res) {
  const allowed = /^(Reader-(Regular|Italic|Medium|Bold)|GoogleSansCode-(Regular|Medium|SemiBold))\.ttf$/.test(name);
  if (!allowed) return false;
  const fontPath = join(homedir(), "Library", "Fonts", name);
  if (!existsSync(fontPath)) return false;
  write(res, 200, "font/ttf", readFileSync(fontPath));
  return true;
}

mkdirSync(STATE_DIR, { recursive: true });
const port = envPort();
const t = token();
const publicUrl = withOptionalToken(baseUrl(port), t);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (!isAuthorized(req, t, url)) {
    write(res, 403, "text/plain; charset=utf-8", "Forbidden");
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    const { recent, archive, total } = getVisibleRecords();
    write(res, 200, "application/json; charset=utf-8", JSON.stringify({
      ok: true,
      name: "pi-magazine-daemon",
      pid: process.pid,
      port,
      registryPath: REGISTRY_PATH,
      pidPath: PID_PATH,
      archiveAfterHours: Math.round(ARCHIVE_AFTER_MS / 36e5),
      count: total,
      recent: recent.length,
      archived: archive.length,
    }));
    return;
  }

  const fontMatch = url.pathname.match(/^\/__pi-magazine\/fonts\/([^/]+)$/);
  if (req.method === "GET" && fontMatch && serveFont(decodeURIComponent(fontMatch[1]), res)) return;

  const fontMatch2 = url.pathname.match(/^\/fonts\/([^/]+)$/);
  if (req.method === "GET" && fontMatch2 && serveFont(decodeURIComponent(fontMatch2[1]), res)) return;

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/magazines")) {
    write(res, 200, "text/html; charset=utf-8", renderPage({ publicUrl, t, mode: "recent" }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/archive") {
    write(res, 200, "text/html; charset=utf-8", renderPage({ publicUrl, t, mode: "archive" }));
    return;
  }

  const issueMatch = url.pathname.match(/^\/m\/([^/]+)(?:\/.*)?$/);
  if (req.method === "GET" && issueMatch) {
    const id = decodeURIComponent(issueMatch[1]);
    const record = readRegistry().find((item) => item.id === id);
    if (record && existsSync(record.filePath)) {
      write(res, 200, "text/html; charset=utf-8", readFileSync(record.filePath));
      return;
    }
  }

  write(res, 404, "text/plain; charset=utf-8", "Not found");
});

function cleanupAndExit(code = 0) {
  try { unlinkSync(PID_PATH); } catch {}
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 500).unref?.();
}

process.on("SIGTERM", () => cleanupAndExit(0));
process.on("SIGINT", () => cleanupAndExit(0));
process.on("exit", () => { try { unlinkSync(PID_PATH); } catch {} });

server.listen(port, envBind(), () => {
  writeFileSync(PID_PATH, String(process.pid));
  console.log(`pi-magazine-daemon listening on ${envBind()}:${port}`);
});
