// The React reader and Node tests share the same parser. Raw HTML stays disabled,
// including inside quotes, tables, and Markdown embedded in agent replies.
import MarkdownIt from 'markdown-it';

export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const markdown = new MarkdownIt({ html: false, linkify: true }).disable(['html_block', 'html_inline']);
const normalize = markdown.normalizeLink.bind(markdown);
markdown.normalizeLink = (url: string): string => {
  const link = normalize(url);
  return /^(?:https?:|mailto:|\/(?![/\\])|#)/i.test(link) && markdown.validateLink(link) ? link : '#';
};

markdown.renderer.rules.s_open = () => '<del>';
markdown.renderer.rules.s_close = () => '</del>';

// Only insert constant, disabled controls at the start of a list item. The
// remaining user text goes through the normal escaping renderer.
markdown.core.ruler.after('inline', 'task-lists', (state) => {
  for (const [index, token] of state.tokens.entries()) {
    if (token.type !== 'inline' || state.tokens[index - 2]?.type !== 'list_item_open') continue;
    const first = token.children?.[0];
    if (first?.type !== 'text' || !/^\[[ xX]\]\s/.test(first.content)) continue;
    const checkbox = new state.Token('task_checkbox', 'input', 0);
    checkbox.content = first.content[1];
    first.content = first.content.slice(3);
    token.children?.unshift(checkbox);
  }
});
markdown.renderer.rules.task_checkbox = (tokens, index) =>
  tokens[index].content === ' '
    ? '<input type="checkbox" disabled="">'
    : '<input type="checkbox" disabled="" checked="">';

export function renderMarkdownHtml(text: string): string {
  return markdown.render(String(text));
}

/** Legacy-shaped block: renderMarkdownHtml wrapped in `<div class="markdown">`. */
export function renderMarkdown(text: string): string {
  return `<div class="markdown">${renderMarkdownHtml(text)}</div>`;
}
