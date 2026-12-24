// Only remove mentions of this app. Keep whitespace and code in the prompt.
async function inboundText(message, botIdentity) {
  let value;
  try {
    value = typeof message.content === 'string' ? JSON.parse(message.content) : message.content;
  } catch {
    return '';
  }
  let text;
  if (message.message_type === 'text') text = value?.text;
  else if (message.message_type === 'post') {
    const post = value?.content ? value : (value?.zh_cn ?? value?.en_us);
    if (!Array.isArray(post?.content)) return '';
    const rows = [];
    if (post.title) rows.push(post.title);
    for (const row of post.content) {
      if (!Array.isArray(row)) return '';
      let line = '';
      for (const part of row) {
        if (part?.tag === 'text' && typeof part.text === 'string') line += part.text;
        else if (part?.tag === 'at' && part.user_id) line += `<at user_id="${part.user_id}"></at>`;
        else return '';
      }
      rows.push(line);
    }
    text = rows.join('\n');
  }
  if (typeof text !== 'string') return '';
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  if (mentions.length || /<at\b|@_user_\d+/.test(text)) {
    const self = await botIdentity();
    if (!self) return '';
    for (const mention of mentions) {
      if (mention?.id?.open_id !== self || !/^@_user_\d+$/.test(mention.key)) return '';
      text = text
        .replaceAll(`user_id="${mention.key}"`, `user_id="${self}"`)
        .replace(new RegExp(`${mention.key}(?![0-9])`, 'g'), '');
    }
    text = text.replace(/<at\s+user_id=["']([^"']+)["'][^>]*>[^<]*<\/at>/gi, (tag, id) => (id === self ? '' : tag));
    if (/<at\b|@_user_\d+/.test(text)) return '';
  }
  if (/@_all\b/.test(text)) return '';
  return text.trim();
}

function uniqueTarget(targets, handle) {
  const matches = targets.filter(
    (t) =>
      t.id === handle ||
      t.sessionId === handle ||
      `${t.platform}:${t.sessionId}` === handle ||
      (handle.length === 8 && (t.id.startsWith(handle) || t.sessionId.endsWith(handle)))
  );
  return matches.length === 1 ? matches[0] : null;
}

// An unknown or retired topic must never inherit another session's permissions.
function resolveCommand({ targets, links, clock, message, text, groupTarget, cockpit }) {
  const command = text.match(/^\/send\s+((?:[\w-]+:)?[\w-]{1,180})\s+([\s\S]+)$/i);
  if (text.startsWith('/') && !command) return {};
  const explicit = command ? uniqueTarget(targets, command[1]) : null;
  if (command && !explicit) return {};
  const root = message.root_id || message.parent_id;
  const thread = message.thread_id;
  let target = groupTarget;
  if (cockpit) {
    const matches = targets.filter(
      (t) =>
        t.cockpitTopic?.chatId === message.chat_id &&
        ((root && t.cockpitTopic.rootMessageId === root) || (thread && t.cockpitTopic.threadId === thread))
    );
    if (matches.length > 1) return {};
    target = matches[0];
    if (target) {
      if (message.root_id && message.root_id !== target.cockpitTopic.rootMessageId) return {};
      if (thread && target.cockpitTopic.threadId && thread !== target.cockpitTopic.threadId) return {};
    } else if (root || (thread && !explicit)) return {};
    else target = explicit;
  } else if (!groupTarget) {
    if (root || thread) {
      const link = links.find((l) => l.id === root && l.expires > clock());
      target = targets.find((t) => t.id === link?.target);
    } else {
      const writable = targets.filter((t) => t.reply);
      target = explicit || (writable.length === 1 ? writable[0] : null);
    }
  }
  if (!target || (explicit && target !== explicit)) return {};
  return { target, prompt: command ? command[2].trim() : text };
}

module.exports = { inboundText, resolveCommand };
