// Browser version of the speech-content policy.
// Keep this dependency-free implementation aligned with lib/voice-content.js;
// the server copy is CommonJS and cannot be executed directly in the browser.

export const MIN_SPEECH_CHARS = 180;
export const MAX_SPEECH_CHARS = 280;

function textOf(message: unknown): string {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const value = message as { text?: unknown; content?: unknown };
  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string') return value.content;
  if (!Array.isArray(value.content)) return '';
  return value.content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const type = typeof part.type === 'string' ? part.type : '';
      if (type && type !== 'text' && type !== 'output_text') return '';
      return typeof part.text === 'string' ? part.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

// Stable voice-only identity for normalized messages whose adapter supplies no ID.
// Two independent 32-bit hashes plus input length bound accidental collisions;
// this is an identity fingerprint, not a security primitive.
export function speechMessageId(
  message: { id?: string | null; timestamp?: string | null; role?: string } | null
): string {
  if (typeof message?.id === 'string' && message.id.trim() && message.id.length <= 512) return message.id;
  const source = JSON.stringify([message?.timestamp ?? null, message?.role ?? null, textOf(message)]);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `anonymous:${source.length}:${first.toString(16)}:${second.toString(16)}`;
}

export function cleanSpeechText(raw: unknown, separator = ' '): string {
  if (typeof raw !== 'string') return '';
  const lines = raw.replace(/\r/g, '').split('\n');
  const kept: string[] = [];
  let inCode = false;
  for (const line of lines) {
    if (line.includes('```')) {
      const beforeFence = line.split('```', 1)[0];
      if (!inCode && beforeFence.trim()) {
        const normalized = beforeFence.replace(/\s+/g, ' ').trim();
        if (normalized) kept.push(normalized);
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (
      /^\s*(?:[$>]\s|at\s+[^\s(]+\s*\(|(?:debug|trace|info|warn)[:\s]|\[\d{2}:\d{2}:\d{2}\]|\d{4}-\d{2}-\d{2}T)/i.test(
        line
      )
    ) {
      continue;
    }
    const normalized = line
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s{0,3}[-*+]\s+/, '')
      .replace(/^\s{0,3}\d{1,2}[.、)]\s*/, '')
      .replace(/[*_~>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (normalized) kept.push(normalized);
  }
  return kept
    .join(separator)
    .replace(/[ \t]+/g, ' ')
    .replace(/。{2,}/g, '。')
    .trim();
}

function isProgressText(text: string): boolean {
  if (!text) return true;
  // Explicit progress framing wins even when the sentence mentions a future
  // result (for example, "我会先完成…" or "正在检查…风险").
  if (
    /^(?:正在|我会|我将|接下来|下一步|已开始|处理中|执行中|运行中|读取中|搜索中|分析中|检查中|验证中|等待中|调用中|准备中|进度|先检查一下|先确认|目前正在|当前正在|i will\b|i'll\b)/i.test(
      text
    )
  ) {
    return true;
  }
  // A result sentence can start with the same verb as a progress sentence
  // (for example, "检查完成，发现…" or "运行结果：…"). Keep it so a
  // useful outcome is not lost merely because the first word names the work.
  if (
    /(?:完成|通过|失败|出错|发现|结果|结论|已修复|修复|成功|建议|可以|需要|支持|保持|稳定|原因|风险|限制)/.test(text)
  ) {
    return false;
  }
  if (text.length > 140) return false;
  if (/[。！？.!?]$/.test(text)) return false;
  return false;
}

function splitSpeechText(text: string): string[] {
  return text
    .split(/\n+|(?<=[。！？!?；;])\s*|(?<=[.])\s+/)
    .map((fragment) => fragment.trim())
    .filter(Boolean);
}

function mergeFragments(texts: string[]): string {
  const merged: string[] = [];
  for (const text of texts) {
    const previous = merged.at(-1);
    if (!previous) merged.push(text);
    else if (text.startsWith(previous)) merged[merged.length - 1] = text;
    else if (!previous.startsWith(text)) merged.push(text);
  }
  return merged.reduce((result, text) => {
    if (!result) return text;
    if (/[。！？.!?；;：:]$/.test(result)) {
      text = text.replace(/^[。！？.!?；;：:]+/, '');
    }
    if (/[.!?;:]$/.test(result)) return `${result} ${text}`;
    if (/[。！？；：]$/.test(result) || /^[，。！？.!?；;：:]/.test(text)) {
      return `${result}${text}`;
    }
    return `${result}。${text}`;
  }, '');
}

export function clipSpeechText(raw: unknown, maxChars = MAX_SPEECH_CHARS): string {
  const text = cleanSpeechText(raw);
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : MAX_SPEECH_CHARS;
  const characters = [...text];
  if (!text || characters.length <= limit) return text;
  if (limit === 0) return '';
  const slice = characters.slice(0, limit).join('');
  const boundaries = [...slice].reduce<number[]>((result, char, index) => {
    if ('。！？.!?；;\n'.includes(char) || char === '、' || char === '：') result.push(index + 1);
    return result;
  }, []);
  const cut = boundaries.at(-1) || limit;
  const clipped = [...text].slice(0, cut).join('').trim();
  if (cut >= limit || /[。！？.!?]$/.test(clipped)) return clipped;
  return `${clipped}。`;
}

function isResultText(text: string): boolean {
  return /(?:完成|通过|失败|出错|发现|结果|结论|已修复|修复|成功|建议|可以|需要|支持|保持|稳定|原因|风险|限制|done|passed|failed|error|result|conclusion|fixed|success)/i.test(
    text
  );
}

function clipWithResultTail(fragments: string[], maxChars: number): string {
  const merged = mergeFragments(fragments);
  if ([...merged].length <= maxChars) return merged;
  let tailIndex = fragments.length - 1;
  while (tailIndex >= 0 && !isResultText(fragments[tailIndex])) tailIndex -= 1;
  if (tailIndex < 0) return clipSpeechText(merged, maxChars);
  const tail = mergeFragments(fragments.slice(tailIndex));
  const tailChars = [...tail];
  if (tailChars.length >= maxChars) return clipSpeechText(tail, maxChars);
  const prefixBudget = maxChars - tailChars.length - 1;
  if (prefixBudget <= 0) return tail;
  const prefix = clipSpeechText(mergeFragments(fragments.slice(0, tailIndex)), prefixBudget);
  if (!prefix) return tail;
  return `${[...prefix].slice(0, prefixBudget).join('')}…${tail}`;
}

export function selectSpeechContent(messages: unknown, options: { maxChars?: number } = {}): string {
  const list = Array.isArray(messages) ? messages : [messages];
  const cleaned = list
    .filter(
      (message) =>
        !message ||
        typeof message !== 'object' ||
        !('role' in message) ||
        message.role === undefined ||
        message.role === 'assistant'
    )
    .map(textOf)
    .map((text) => cleanSpeechText(text, '\n'))
    .flatMap(splitSpeechText)
    .filter(Boolean);
  if (cleaned.length === 0) return '';
  const substantive = cleaned.filter((text) => !isProgressText(text));
  if (substantive.length === 0) return '';
  const selected = substantive;
  return clipWithResultTail(selected, options.maxChars ?? MAX_SPEECH_CHARS);
}
