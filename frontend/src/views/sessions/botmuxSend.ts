// Parse only a literal invocation. Never evaluate a shell expression, open a
// referenced file, or treat the output of an arbitrary pipeline as a receipt.
export interface BotmuxSend {
  body: string;
  kind: '进度' | '最终回复' | '辅助消息';
  target: string;
  media: string;
}

const flags = new Set([
  '--no-mention',
  '--mention-back',
  '--no-auto-mention',
  '--no-quote',
  '--top-level',
  '--attention',
  '--anyway',
  '--urgent',
  '--follow-thread-at',
  '--no-follow-thread',
  '--schedule-remove-self',
]);
const options = new Set([
  '--mention',
  '--quote',
  '--layout',
  '--response-kind',
  '--into',
  '--chat-id',
  '--reply-to',
  '--images',
  '--files',
  '--videos',
  '--video-covers',
  '--image-mode',
  '--diff',
  '--content-file',
  '--card-json',
  '--card-file',
  '--voice',
  '--as',
  '--expected-link',
  '--completion-proposal-file',
  '--plugin-card-action',
]);

function literalWords(source: string): string[] | null {
  const words: string[] = [];
  let quote = '';
  let word: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (!quote && /[ \t]/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    word ??= '';
    if (!quote && (char === '"' || char === "'")) quote = char;
    else if (char === quote) quote = '';
    else if (quote !== "'" && char === '\\') {
      const next = source[++i];
      if (!next) return null;
      if (next !== '\n') word += quote && !'"\\$`'.includes(next) ? `\\${next}` : next;
    } else if (quote !== "'" && (char === '$' || char === '`')) return null;
    else if (!quote && /[\n\r;&|<>()*?#{}[\]~]/.test(char)) return null;
    else word += char;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

export function parseBotmuxSend(command: string): BotmuxSend | null {
  const source = command.trim();
  if (!/^(?:\/[^\s;&|]+\/)?botmux[ \t]+send(?:\s|$)/.test(source)) return null;
  const [first, ...lines] = source.split('\n');
  const heredoc = first.match(/\s+<<\s*(['"])(\w+)\1\s*$/);
  if (heredoc && (lines.pop() !== heredoc[2] || lines.includes(heredoc[2]))) return null;
  const words = literalWords(heredoc ? first.slice(0, heredoc.index) : source);
  if (words?.[1] !== 'send') return null;
  const params = new Map<string, string>();
  let body = heredoc ? lines.join('\n') : undefined;
  for (let i = 2; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith('-')) {
      if (body !== undefined) return null;
      body = word;
      continue;
    }
    const [key] = word.split('=', 1);
    if (flags.has(key)) params.set(key, 'true');
    else if (options.has(key)) {
      const value = word.includes('=') ? word.slice(key.length + 1) : words[++i];
      if (!value || value.startsWith('--')) return null;
      params.set(key, value);
    } else return null; // Includes --dry-run and --help.
  }
  const kind = params.get('--response-kind');
  const media = [
    (params.has('--card-file') || params.has('--card-json')) && '卡片',
    params.has('--files') && '附件',
    params.has('--images') && '图片',
    params.has('--videos') && '视频',
    params.has('--diff') && '变更预览',
    params.has('--voice') && '语音',
    params.has('--content-file') && '文件正文',
  ]
    .filter(Boolean)
    .join('、');
  const target = [
    params.has('--chat-id') && '指定群',
    params.has('--into') && '指定话题',
    params.has('--reply-to') && '指定回复位置',
    params.has('--top-level') && '群顶层',
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    body: body || '',
    media,
    target: target || '当前会话',
    kind: kind === 'final' ? '最终回复' : kind === 'auxiliary' ? '辅助消息' : '进度',
  };
}
