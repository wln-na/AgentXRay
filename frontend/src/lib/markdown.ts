// Pure (no-DOM) markdown pipeline shared by the React UI (<Markdown/>) and,
// via the generated public/js/pure.js bundle, the frozen legacy UI.
//
// Escape-then-transform semantics: the whole input is HTML-escaped first, so
// raw HTML in assistant messages can never become markup. `marked` then parses
// the escaped text (GFM: tables, task lists, strikethrough, autolinks). Two
// escape interactions are handled explicitly:
//   - blockquotes: restore line-leading `>` so marked sees real quote markers;
//   - links: marked emits raw hrefs, so a sanitizer rejects javascript:, data:
//     and vbscript: URLs after parsing (marked itself does not filter them).

import { marked } from 'marked';

export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_URL = /^(?:https?:|mailto:|\/|#)/i;

function sanitizeHtml(html: string): string {
  return html.replace(/\b(?:href|src)\s*=\s*"([^"]*)"/g, (match, url: string) => {
    const decoded = url.replace(/&amp;/g, '&');
    return SAFE_URL.test(decoded) ? match : (match as string).replace(url, '#');
  });
}

/**
 * Full pre-escaping double-escapes characters inside fenced code blocks
 * (marked escapes code content itself). Splitting on fences lets prose get
 * the defensive escape while code blocks are handed to marked untouched —
 * marked still escapes `<`, `&` etc. inside `<code>` output, so raw HTML in
 * code never becomes markup.
 */
function splitFences(text: string): { code: string | null; segment: string }[] {
  const parts = text.split('```');
  return parts.map((segment, index) => ({ code: index % 2 === 1 ? segment : null, segment }));
}

function renderFence(block: string): string {
  const lines = block.split('\n');
  const maybeLang = lines[0].trim();
  const info = /^(?:[\w+#.-]*)$/.test(maybeLang) ? maybeLang : '';
  const code = info ? lines.slice(1).join('\n') : block;
  const lang = info ? ` class="language-${escapeHtml(info)}"` : '';
  return `<pre><code${lang}>${escapeHtml(code)}</code></pre>`;
}

/** Restore line-leading `>` after escaping so marked parses blockquotes. */
function restoreQuoteMarkers(escaped: string): string {
  return escaped.replace(/^(\s*)&gt;/gm, '$1>');
}

/** Inner HTML of the markdown container (no wrapper element). */
export function renderMarkdownHtml(text: string): string {
  const segments = splitFences(String(text));
  const html = segments
    .map(({ code, segment }) => {
      if (code !== null) return renderFence(code);
      const escaped = restoreQuoteMarkers(escapeHtml(segment));
      return marked.parse(escaped, { async: false }) as string;
    })
    .join('');
  return sanitizeHtml(html);
}

/** Legacy-shaped block: renderMarkdownHtml wrapped in `<div class="markdown">`. */
export function renderMarkdown(text: string): string {
  return `<div class="markdown">${renderMarkdownHtml(text)}</div>`;
}
