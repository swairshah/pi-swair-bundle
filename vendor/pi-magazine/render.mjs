// render.mjs — Markdown → editorial-magazine HTML.
//
// A faithful JS port of agent-magazine's render.go (which is itself a Go port of
// the Pi /magazine renderer). Keeping this in lockstep with render.go is the
// whole point: a magazine published locally and one published to exe.dev render
// through the same logic, so they look identical. Web fonts (EB Garamond +
// Google Sans Code) so it renders on any device.

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/`/g, "&#96;");
}

const reCodeSpan = /`([^`]+)`/g;
const reLink = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const reBoldStar = /\*\*([^*]+)\*\*/g;
const reBoldUnderscore = /__([^_]+)__/g;
const reEmStar = /(^|[^*])\*([^*]+)\*/g;
const reEmUnderscore = /(^|[^_])_([^_]+)_/g;
const reTableSeparator = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const reHorizontalRule = /^\s*[-*_]{3,}\s*$/;
const reHeading = /^(#{1,4})\s+(.+)$/;
const reTrailingHashes = /#+\s*$/;
const reBlockquote = /^>\s?/;
const reUnorderedItem = /^\s*[-*+]\s+(.+)$/;
const reOrderedItem = /^\s*\d+[.)]\s+(.+)$/;

// renderInline applies code spans (extracted first so their contents are never
// reformatted), links, bold and italic, in the same escaping order as render.go.
function renderInline(text) {
  const codeSpans = [];
  let protectedText = text.replace(reCodeSpan, (_m, code) => {
    const token = `MAGCODETOKEN${codeSpans.length}ENDTOKEN`;
    codeSpans.push(code);
    return token;
  });

  protectedText = escapeHtml(protectedText);

  protectedText = protectedText.replace(reLink, (_m, label, url) =>
    `<a href="${escapeAttr(url)}" target="_blank" rel="noreferrer">${label}</a>`);
  protectedText = protectedText.replace(reBoldStar, "<strong>$1</strong>");
  protectedText = protectedText.replace(reBoldUnderscore, "<strong>$1</strong>");
  protectedText = protectedText.replace(reEmStar, "$1<em>$2</em>");
  protectedText = protectedText.replace(reEmUnderscore, "$1<em>$2</em>");

  for (let i = 0; i < codeSpans.length; i++) {
    protectedText = protectedText.replace(`MAGCODETOKEN${i}ENDTOKEN`, () => `<code>${escapeHtml(codeSpans[i])}</code>`);
  }
  return protectedText;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((c) => c.trim());
}

function renderTable(lines) {
  const header = splitTableRow(lines[0]);
  const headHtml = header.map((cell) => `<th>${renderInline(cell)}</th>`).join("");
  const bodyRows = [];
  for (const l of lines.slice(2)) {
    const row = splitTableRow(l);
    if (!row.some((c) => c !== "")) continue;
    const tds = row.map((cell) => `<td>${renderInline(cell)}</td>`).join("");
    bodyRows.push(`<tr>${tds}</tr>`);
  }
  return `<div class="tbl-wrap"><table class="data"><thead><tr>${headHtml}</tr></thead><tbody>${bodyRows.join("\n")}</tbody></table></div>`;
}

// markdownToHtml is a line-based block parser emitting numbered <section>s, a
// lede paragraph (drop cap), pull quotes, code blocks, lists and tables. It
// mirrors render.go's state machine line for line.
function markdownToHtml(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  let listType = ""; // "ul" | "ol" | ""
  let sectionOpen = false;
  let sectionCount = 0;
  let ledeDone = false;

  const closeList = () => {
    if (listType !== "") {
      html.push(`</${listType}>`);
      listType = "";
    }
  };
  const ensureSection = () => {
    if (!sectionOpen) {
      html.push("<section>");
      sectionOpen = true;
    }
  };
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    closeList();
    ensureSection();
    const text = paragraph.join(" ").trim();
    if (text !== "") {
      const cls = ledeDone ? "" : ` class="lede"`;
      html.push(`<p${cls}>${renderInline(text)}</p>`);
      ledeDone = true;
    }
    paragraph = [];
  };
  const closeSection = () => {
    closeList();
    flushParagraph();
    if (sectionOpen) {
      html.push("</section>");
      sectionOpen = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/[ \t\f\v\r\n]+$/, "");
    const lineTrim = line.trim();

    if (lineTrim.startsWith("```")) {
      flushParagraph();
      closeList();
      const language = lineTrim.slice(3).trim();
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i++;
      }
      ensureSection();
      html.push(`<pre data-language="${escapeAttr(language)}"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (lineTrim === "") {
      flushParagraph();
      closeList();
      continue;
    }

    if (reHorizontalRule.test(line)) {
      flushParagraph();
      closeList();
      ensureSection();
      html.push(`<div class="section-rule" aria-hidden="true"></div>`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && reTableSeparator.test(lines[i + 1])) {
      flushParagraph();
      closeList();
      const tableLines = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        tableLines.push(lines[i]);
        i++;
      }
      i--;
      ensureSection();
      html.push(renderTable(tableLines));
      continue;
    }

    const heading = reHeading.exec(line);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      const text = renderInline(heading[2].replace(reTrailingHashes, "").trim());
      if (level === 1) {
        closeSection();
        html.push("<section>");
        sectionOpen = true;
        html.push(`<h2 class="section">${text}</h2><div class="section-rule" aria-hidden="true"></div>`);
      } else if (level === 2) {
        closeSection();
        sectionCount++;
        html.push("<section>");
        sectionOpen = true;
        const num = String(sectionCount).padStart(2, "0");
        html.push(`<h2 class="section"><span class="num">${num}</span>${text}</h2><div class="section-rule" aria-hidden="true"></div>`);
      } else {
        ensureSection();
        const tag = `h${level + 1}`;
        html.push(`<${tag}>${text}</${tag}>`);
      }
      continue;
    }

    if (reBlockquote.test(line)) {
      flushParagraph();
      closeList();
      const quoteLines = [line.replace(reBlockquote, "")];
      while (i + 1 < lines.length && reBlockquote.test(lines[i + 1])) {
        i++;
        quoteLines.push(lines[i].replace(reBlockquote, ""));
      }
      ensureSection();
      html.push(`<aside class="pullquote">${renderInline(quoteLines.join(" ").trim())}</aside>`);
      continue;
    }

    const unordered = reUnorderedItem.exec(line);
    const ordered = reOrderedItem.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      ensureSection();
      const desired = unordered ? "ul" : "ol";
      if (listType !== desired) {
        closeList();
        listType = desired;
        html.push(`<${listType}>`);
      }
      const item = unordered ? unordered[1] : ordered[1];
      html.push(`<li>${renderInline(item.trim())}</li>`);
      continue;
    }

    paragraph.push(line.trim());
  }

  flushParagraph();
  closeList();
  if (sectionOpen) html.push("</section>");
  return html.join("\n");
}

function formatDateLine(now) {
  return now.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

function formatNow(now) {
  return now.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
}

// renderMagazineHtml produces the full self-contained HTML document. The shell
// below is copied from render.go's template verbatim (web fonts, CSS, theme
// toggle) so local output matches the exe.dev-served output.
export function renderMagazineHtml({ title, deck, kicker, by, markdown }) {
  const now = new Date();
  const t = escapeHtml((title || "").trim() || "Untitled Issue");
  const d = escapeHtml((deck || "").trim() || "A readable magazine edition published by an agent.");
  const k = escapeHtml((kicker || "").trim() || "Pamphlets");
  const b = escapeHtml((by || "").trim() || "Agent");
  const dateLine = escapeHtml(formatDateLine(now));
  const nowStr = escapeHtml(formatNow(now));
  const articleHtml = markdownToHtml(markdown || "");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${t} — Pamphlets</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=EB+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400;1,600&family=Google+Sans+Code:wght@400;500&display=swap" />
<script>
  (function () {
    try {
      var saved = localStorage.getItem('agentMagazineTheme');
      var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.dataset.theme = saved || (prefersDark ? 'dark' : 'light');
    } catch (_) { document.documentElement.dataset.theme = 'light'; }
  })();
</script>
<style>
  @font-face { font-family: "Reader"; src: local("Reader Regular"), local("Reader"), url("/fonts/Reader-Regular.ttf") format("truetype"); font-weight: 400; font-style: normal; font-display: swap; }
  @font-face { font-family: "Reader"; src: local("Reader Italic"), url("/fonts/Reader-Italic.ttf") format("truetype"); font-weight: 400; font-style: italic; font-display: swap; }
  @font-face { font-family: "Reader"; src: local("Reader Medium"), url("/fonts/Reader-Medium.ttf") format("truetype"); font-weight: 500; font-style: normal; font-display: swap; }
  @font-face { font-family: "Reader"; src: local("Reader Bold"), url("/fonts/Reader-Bold.ttf") format("truetype"); font-weight: 700; font-style: normal; font-display: swap; }

  :root,
  :root[data-theme="light"] {
    color-scheme: light;
    --ink:        #121212;
    --ink-soft:   #2a2a2a;
    --muted:      #6b6b6b;
    --paper:      #f6f1e7;
    --paper-2:    #efe7d6;
    --rule:       #1a1a1a;
    --accent:     #b43a1a;
    --accent-soft:#e9c6b6;
    --dash:       #c8bfae;
    --shadow:     rgba(42, 29, 17, 0.12);
    --measure:    66ch;
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --ink:        #ecebe5;
    --ink-soft:   #c9c6bd;
    --muted:      #85817a;
    --paper:      #121110;
    --paper-2:    #1e1c19;
    --rule:       #e8e3d8;
    --accent:     #e4916a;
    --accent-soft:#3a2218;
    --dash:       #3a3630;
    --shadow:     rgba(0, 0, 0, 0.35);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background:
      radial-gradient(circle at 12% 8%, color-mix(in srgb, var(--accent-soft) 42%, transparent), transparent 28rem),
      var(--paper);
    color: var(--ink);
    font-family: "Reader", "EB Garamond", ui-serif, Georgia, serif;
    font-size: 23.5px;
    line-height: 1.62;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    transition: background 180ms ease, color 180ms ease;
  }
  .theme-toggle {
    position: fixed;
    z-index: 10;
    top: 18px;
    right: 18px;
    border: 1px solid color-mix(in srgb, var(--rule) 38%, transparent);
    background: color-mix(in srgb, var(--paper) 86%, transparent);
    color: var(--ink);
    border-radius: 999px;
    width: 34px;
    height: 34px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font: 500 17px/1 "Reader", "EB Garamond", ui-serif, serif;
    letter-spacing: 0;
    box-shadow: 0 10px 30px var(--shadow);
    cursor: pointer;
    backdrop-filter: blur(12px);
  }
  .theme-toggle:hover { color: var(--accent); border-color: var(--accent); }
  .back {
    position: fixed; z-index: 10; top: 18px; left: 18px;
    display: inline-flex; align-items: center; height: 34px; padding: 0 15px;
    border: 1px solid color-mix(in srgb, var(--rule) 38%, transparent);
    background: color-mix(in srgb, var(--paper) 86%, transparent);
    color: var(--ink); border-radius: 999px; text-decoration: none;
    font: 500 13px/1 "Reader", "EB Garamond", ui-serif, serif; letter-spacing: 0.04em;
    box-shadow: 0 10px 30px var(--shadow); backdrop-filter: blur(12px);
  }
  .back:hover { color: var(--accent); border-color: var(--accent); }
  .page { max-width: 980px; margin: 0 auto; padding: 56px 42px 104px; }
  @media (max-width: 720px) {
    body { font-size: 22px; }
    .page { padding: 38px 20px 78px; }
    .theme-toggle { top: 10px; right: 10px; }
    .back { top: 10px; left: 10px; }
  }
  .masthead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
    border-top: 4px solid var(--rule);
    border-bottom: 1px solid var(--rule);
    padding: 14px 0;
    font-size: 11px;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    font-weight: 700;
  }
  .masthead .vol { color: var(--muted); }
  .masthead .logo {
    font-weight: 700;
    font-style: italic;
    font-size: 28px;
    letter-spacing: 0;
    text-transform: none;
    white-space: nowrap;
  }
  .kicker { margin-top: 44px; font-size: 12px; letter-spacing: 0.28em; text-transform: uppercase; color: var(--accent); font-weight: 700; }
  h1.display {
    font-weight: 600;
    font-size: clamp(38px, 5.2vw, 64px);
    line-height: 1.04;
    letter-spacing: -0.015em;
    margin: 12px 0 18px;
    color: var(--ink);
    max-width: 14ch;
  }
  .deck {
    font-style: italic;
    font-size: clamp(20px, 2vw, 25px);
    line-height: 1.42;
    color: var(--ink-soft);
    max-width: 56ch;
    margin: 0 0 28px;
  }
  .byline {
    display: flex;
    gap: 32px;
    flex-wrap: wrap;
    border-top: 1px solid var(--rule);
    border-bottom: 1px solid var(--rule);
    padding: 14px 0;
    font-size: 12px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--muted);
    font-weight: 500;
  }
  .byline b { color: var(--ink); font-weight: 700; }
  article { margin-top: 4px; }
  section { margin-top: 56px; }
  h2.section {
    font-weight: 600;
    font-size: clamp(28px, 3.2vw, 42px);
    line-height: 1.12;
    letter-spacing: -0.01em;
    margin: 0 0 4px;
  }
  h2.section .num { font-style: italic; font-weight: 400; color: var(--accent); margin-right: 14px; }
  .section-rule { height: 1px; background: var(--rule); margin: 18px 0 32px; }
  h4, h5 { max-width: var(--measure); color: var(--ink); margin: 28px 0 10px; }
  h4 { font-size: 24px; line-height: 1.22; }
  h5 { font-size: 17px; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); }
  p.lede { max-width: var(--measure); font-size: 24.5px; }
  p.lede:first-of-type::first-letter {
    font-weight: 700;
    float: left;
    font-size: 3.35em;
    line-height: 0.86;
    padding: 5px 9px 0 0;
    color: var(--ink);
  }
  p { max-width: var(--measure); margin: 0 0 18px; }
  a { color: var(--accent); text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
  ul, ol { max-width: var(--measure); padding-left: 1.2em; margin: 0 0 20px; }
  li { margin-bottom: 7px; padding-left: 0.15em; }
  strong { font-weight: 700; }
  em { font-style: italic; }
  code {
    font-family: "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.94em;
    background: var(--paper-2);
    padding: 1px 5px;
    border-radius: 2px;
  }
  pre {
    max-width: min(100%, 88ch);
    overflow-x: auto;
    background: var(--paper-2);
    border: 1px solid color-mix(in srgb, var(--rule) 22%, transparent);
    border-radius: 8px;
    padding: 18px 20px;
    margin: 24px 0;
  }
  pre code { padding: 0; background: transparent; font-size: 16px; line-height: 1.55; }
  .pullquote {
    max-width: var(--measure);
    margin: 30px 0;
    padding: 18px 22px;
    border-top: 2px solid var(--rule);
    border-bottom: 2px solid var(--rule);
    color: var(--accent);
    font-size: clamp(22px, 2.4vw, 31px);
    line-height: 1.22;
    font-style: italic;
  }
  .tbl-wrap { overflow-x: auto; margin: 0 0 22px; max-width: 100%; }
  table.data { width: 100%; border-collapse: collapse; font-size: 16px; font-variant-numeric: tabular-nums lining-nums; }
  table.data th, table.data td { padding: 11px 12px; text-align: left; vertical-align: top; }
  table.data thead th { border-top: 2px solid var(--rule); border-bottom: 1px solid var(--rule); font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; font-weight: 700; }
  table.data tbody tr + tr td { border-top: 1px dashed var(--dash); }
  .footer {
    margin-top: 88px;
    padding-top: 18px;
    border-top: 1px solid var(--rule);
    color: var(--muted);
    font-size: 12px;
    letter-spacing: .12em;
    text-transform: uppercase;
  }
  @media print {
    .theme-toggle, .back { display: none; }
    body { background: white; }
    .page { padding: 36px; }
  }
</style>
</head>
<body>
<a class="back" href="/" aria-label="All posts">← Posts</a>
<button class="theme-toggle" id="themeToggle" type="button" aria-label="Toggle theme">☾</button>
<main class="page">
  <header class="masthead">
    <span class="vol">${dateLine}</span>
    <span class="logo">Pamphlets</span>
    <span class="vol">Web edition</span>
  </header>

  <div class="kicker">${k}</div>
  <h1 class="display">${t}</h1>
  <p class="deck">${d}</p>

  <article>
${articleHtml}
  </article>

  <footer class="footer">Published with Pamphlets · ${nowStr}</footer>
</main>
<script>
  (function () {
    var button = document.getElementById('themeToggle');
    function label() {
      var theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      button.textContent = theme === 'dark' ? '☀' : '☾';
      button.setAttribute('aria-label', 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme');
      button.title = 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme';
    }
    button.addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('agentMagazineTheme', next); } catch (_) {}
      label();
    });
    label();
  })();
</script>
</body>
</html>`;
}

export { markdownToHtml };
