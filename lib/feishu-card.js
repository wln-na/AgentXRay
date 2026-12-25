// Treat session output as text, never as a caller-supplied card or callback.
// Only allow ordinary web links. Feishu also supports active tags such as <at>.
function inline(text) {
  return text
    .replace(/<(?=\/?[a-z!])/gi, '＜')
    .replace(/!?(\[[^\]\n]*\])\s*\(([^)\n]*)\)/g, (match, label, url) => {
      if (match.startsWith('!')) return label;
      if (!/^https?:\/\/[^\s<>\\]+$/i.test(url) || !URL.canParse(url)) return label;
      const link = new URL(url);
      return link.username || link.password ? label : match;
    })
    .replace(/!\[/g, '！[');
}

function cells(line) {
  if (!line?.includes('|')) return [];
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((s) => s.trim().replaceAll('\\|', '|'));
}

function tableAt(lines, start) {
  const separator = cells(lines[start + 1]);
  if (separator.length < 2 || separator.length > 10 || !separator.every((cell) => /^:?-{3,}:?$/.test(cell))) return;
  const header = cells(lines[start]);
  if (header.length !== separator.length) return;
  const columns = header.map((cell, i) => ({
    name: `c${i}`,
    display_name: inline(cell) || ' ',
    data_type: 'lark_md',
    width: 'auto',
  }));
  const rows = [];
  for (let i = start + 2; i < lines.length; i++) {
    const values = cells(lines[i]);
    if (values.length !== header.length) break;
    rows.push(Object.fromEntries(columns.map(({ name }, index) => [name, inline(values[index])])));
  }
  if (!rows.length || rows.length > 50) return;
  return {
    tag: 'table',
    page_size: Math.min(10, rows.length),
    row_height: 'auto',
    row_max_height: '300px',
    header_style: { background_style: 'grey', bold: true, lines: 2 },
    columns,
    rows,
  };
}

/** Build Feishu Card 2.0 elements from an already redacted, bounded message. */
function replyCard(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const elements = [];
  const paragraph = [];
  const flush = () => {
    const content = paragraph
      .splice(0)
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
    if (content.trim()) elements.push({ tag: 'markdown', content });
  };
  let tables = 0;
  let headings = 0;
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence || marker) {
      paragraph.push(line);
      if (!fence) fence = marker[1];
      else if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const content = inline(heading[2]);
      if (heading[1].length <= 2 && headings < 6) {
        flush();
        elements.push({ tag: 'markdown', text_size: 'heading-2', content });
        headings++;
      } else paragraph.push(`**${content}**`);
      continue;
    }
    const table = tables < 5 && line.includes('|') && tableAt(lines, i);
    if (table) {
      flush();
      elements.push(table);
      tables++;
      i += table.rows.length + 1;
    } else paragraph.push(inline(line));
  }
  if (fence) paragraph.push(fence);
  flush();
  return {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true, enable_forward: false },
    body: { direction: 'vertical', elements },
  };
}

module.exports = { replyCard };
