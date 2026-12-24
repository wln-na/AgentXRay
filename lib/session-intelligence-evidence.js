const { redactSecrets } = require('./session-memory');

// Only send allowlisted projections. Commands, arguments, tool output, identities,
// injected context and private reasoning never become raw evidence fields.
function scrub(text) {
  if (typeof text !== 'string') return '';
  const clean = text
    .slice(0, 16_384)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[密钥]')
    .replace(/```[\s\S]*?(?:```|$)/g, '[代码]')
    .replace(
      /<(think|thinking|reasoning|system-reminder|environment_context|user_instructions|botmux_\w+|image)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
      ' '
    )
    .replace(/(?:https?|file|ssh):\/\/[^\s<>]+/gi, '[链接]')
    .replace(/(?:~?\/(?:Users|home|root|private|var|tmp)\/|~\/|[a-z]:[\\/])[^\s"'`]+/gi, '[路径]')
    .replace(/[\w.+-]+@[\w.-]+\.[\w-]+/g, '[邮箱]')
    .replace(/\b(?:ou|oc|om|cli|on|omt|ouid)_[\w-]+\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '[标识]')
    .replace(/\b(?:authorization|cookie|set-cookie)\s*["']?\s*[:=][^\n]*/gi, '[凭据]')
    // A credential hint followed by natural language ("my password is demoPass")
    // must not leak: drop the whole sentence around the hint instead of trusting
    // the token-shaped matcher below.
    .replace(
      /[^.。！!？?\n]*(?:api[_-]?key|password|passwd|token|secret|密钥|密码)\b[^.。！!？?\n]*[.。！!？?]?/gi,
      '[凭据]'
    )
    .replace(/\b(?:sk-|gh[pousr]_|xox[baprs]-)[\w-]+|\b[A-Za-z0-9_+/-]{32,}={0,2}/g, '[密钥]');
  return redactSecrets(clean).replace(/\s+/g, ' ').trim();
}

function toolSummary(name, input) {
  const label = /^[\w.-]{1,64}$/.test(name || '') ? scrub(name) : '工具';
  const command = typeof input?.command === 'string' ? input.command.trim() : '';
  if (/^(?:bash|shell)$/i.test(name) && /^botmux\s+send(?:\s|$)/.test(command)) {
    // Deliberately accept only a literal body and an optional response kind.
    // Do not attribute output from compound commands or dry runs to a delivery.
    const literal =
      /^botmux[ \t]+send[ \t]+(?:--response-kind[ \t]+(?:final|progress|auxiliary)[ \t]+)?(?:"[^"$`\\\r\n]+"|'[^'\r\n]+'|[\p{L}\p{N}_.,!]+)$/u;
    return literal.test(command) ? '尝试向飞书发送消息，未确认送达' : 'Botmux 命令，无法确认是否实际发送';
  }
  return [label, scrub(input?.description).slice(0, 120)].filter(Boolean).join('：');
}

function resultSummary(message, call, parts, ambiguous) {
  if (call?.send) {
    if (ambiguous || parts.length > 1) return '飞书发送状态未知';
    const text = parts.find((part) => part?.type === 'text')?.text;
    if (typeof text === 'string' && text.length < 4096) {
      try {
        const result = JSON.parse(text);
        const states = [result?.deliveryStatus, result?.delivery_status, result?.status];
        const failed =
          message.isError ||
          result?.success === false ||
          states.some((s) => ['failed', 'error', 'rejected'].includes(s));
        const delivered = result?.delivered === true || states.includes('delivered');
        if (failed && (delivered || result?.success === true)) return '飞书发送状态未知';
        if (failed) return '飞书发送失败';
        if (delivered && result?.delivered === false) return '飞书发送状态未知';
        if (delivered) return '飞书回执确认已送达';
        if (result?.success === true) return '飞书已提交，送达未知';
      } catch {
        // Arbitrary tool output is not a delivery receipt.
      }
    }
    return '飞书发送状态未知';
  }
  if (message.isError) return '工具返回错误';
  const code = message.details?.exitCode ?? message.details?.exit_code;
  return Number.isInteger(code) ? `工具退出码 ${code}` : '收到工具返回，未核验结果';
}

function collect(messages, start) {
  const calls = new Map();
  const resultCounts = new Map();
  for (const { role, toolCallId } of messages) {
    if (role === 'toolResult' && toolCallId) resultCounts.set(toolCallId, (resultCounts.get(toolCallId) ?? 0) + 1);
  }
  const records = [];
  let partial = false;
  messages.forEach((message, ref) => {
    const { role, content, details } = message;
    const phase = message.phase || message.channel || details?.phase || details?.channel;
    const privateAssistant = role === 'assistant' && ['commentary', 'analysis', 'reasoning'].includes(phase);
    if (role === 'system' && ['start', 'complete'].includes(message.compactionPhase)) {
      if (ref >= start)
        records.push({ ref, role, text: message.compactionPhase === 'start' ? '上下文压缩开始' : '上下文压缩完成' });
      return;
    }
    if (
      message.injected ||
      details?.sourceKind ||
      privateAssistant ||
      !['user', 'assistant', 'toolCall', 'toolResult'].includes(role)
    ) {
      if (ref >= start) partial = true;
      return;
    }
    const parts = Array.isArray(content) ? content : [];
    const lines = [];
    const entry = { ref, role };
    function addTool(id, name, args) {
      const summary = toolSummary(name, args);
      if (id) calls.set(id, calls.has(id) ? null : { ref, send: summary.startsWith('尝试向飞书') });
      lines.push(summary);
    }
    if (role === 'toolCall') addTool(message.toolCallId || message.id, message.toolName, details);
    if (role === 'assistant') {
      for (const part of parts) {
        if (part?.type === 'toolCall') addTool(part.id, part.name, part.arguments ?? part.input);
      }
    }
    if (ref < start) return;
    if (role === 'toolResult') {
      const call = calls.get(message.toolCallId);
      if (call) entry.call = call.ref;
      lines.push(resultSummary(message, call, parts, resultCounts.get(message.toolCallId) !== 1));
    } else if (role === 'user' || role === 'assistant') {
      const text = parts
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const body = text.match(/<user_message\b[^>]*>([\s\S]*?)<\/user_message>/i)?.[1] ?? text;
      if (!/^\s*(?:# AGENTS\.md|<INSTRUCTIONS>)/i.test(body)) lines.push(scrub(body));
    }
    const description = lines.filter(Boolean).join('；');
    if (!description || description.length > 300 || parts.some((part) => !['toolCall', 'text'].includes(part?.type))) {
      partial = true;
    }
    if (description) records.push({ ...entry, text: description.slice(0, 300) });
  });
  return { records, partial };
}

// Match English tokens and Chinese bigrams locally, before forming any remote prompt.
function relevant(records, question) {
  const terms = new Set(question.toLowerCase().match(/[a-z0-9_.-]{2,}/g));
  for (const match of question.matchAll(/(?=([\u4e00-\u9fff]{2}))/g)) terms.add(match[1]);
  if (/送达|收到|转发|回执|通知|回复|飞书/.test(question)) terms.add('飞书');
  if (/失败|报错|异常|错误/.test(question)) terms.add('错误');
  if (/卡住|压缩|超时/.test(question)) terms.add('压缩');
  const keywords = [...terms].slice(-80);
  const scores = records.map(({ text }) => {
    const lower = text.toLowerCase();
    return keywords.reduce((sum, term) => sum + Number(lower.includes(term)), 0);
  });
  const ranked = records
    .map(({ ref }, index) => ({ ref, score: scores[index] }))
    .filter(({ score }) => score)
    .sort((a, b) => b.score - a.score || b.ref - a.ref);
  const refs = new Set(ranked.slice(0, 12).map(({ ref }) => ref));
  if (!refs.size && /当前|最近|最后|进展|总结|做了什么|卡住/.test(question)) {
    for (const record of records.slice(-6)) refs.add(record.ref);
  }
  for (const { ref, call } of records) {
    if (call !== undefined && (refs.has(ref) || refs.has(call))) {
      refs.add(ref);
      refs.add(call);
    }
  }
  return records.filter(({ ref }) => refs.has(ref)).slice(-24);
}

function selectEvidence(messages, start, question) {
  const { records, partial } = collect(messages, start);
  const selected = question ? relevant(records, question) : records;
  // Keep the initial objective and the newest activity within a fixed prompt budget.
  const evidence = selected.length > 80 ? [...selected.slice(0, 8), ...selected.slice(-72)] : selected;
  return { evidence, partial: partial || evidence.length < records.length };
}

module.exports = { scrub, selectEvidence };
