const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { textFromContentBlocks } = require('./platforms/shared');
const { stripDoubaoNoise } = require('./platforms/doubao');
const { stripWorkbuddySystemReminders } = require('./platforms/workbuddy');
const { HOME, doubaoDirectory } = require('./config');
const { doubao, validId } = require('./doubao-session');
const { workbuddy } = require('./workbuddy-session');

const clients = { doubao, workbuddy };
const isDesktop = (id) => Object.hasOwn(clients, id);
const cleanPrompt = (id, text) => (id === 'workbuddy' ? stripWorkbuddySystemReminders(text) : stripDoubaoNoise(text));
const digest = (text) => createHash('sha256').update(text).digest('hex');
async function mainSession(platform, dir, payload) {
  const { session, mixed } = payload;
  if (!session || mixed || session.parentSession || session.origin === 'subagent') return false;
  const { indexedDbSourceFor, trajectoryRootFor } = require('./platforms/doubao-store');
  const canonical = async (value) =>
    fs
      .realpath(value)
      .catch(() => (platform.id === 'doubao' ? fs.realpath(indexedDbSourceFor(value)).catch(() => null) : null));
  const root = await canonical(platform.defaultDir());
  if (!root || root !== (await canonical(dir))) return false;
  if (platform.id === 'doubao') {
    if (!validId(session.id) || (!process.env.DOUBAO_DIR && doubaoDirectory(HOME) !== platform.defaultDir()))
      return false;
    const file = session.trajectoryPath || (await platform.find(dir, session.id));
    if (!file) return session.dataSource === 'indexeddb';
    const trajectoryRoot = trajectoryRootFor(dir);
    const relative = path.relative(await fs.realpath(trajectoryRoot), await fs.realpath(file)).split(path.sep);
    return (
      relative.length === 5 &&
      relative[0] === session.id &&
      relative[1] === 'agents' &&
      relative[3] === 'system' &&
      relative[4] === 'trajectory.jsonl'
    );
  }
  if (!session.sourcePath || !/^[a-f0-9]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session.id)) return false;
  const file = await fs.realpath(session.sourcePath);
  return path.dirname(path.dirname(file)) === root && path.basename(file) === `${session.id}.jsonl`;
}

function desktopTurn(id, { messages, ends = [] }) {
  const completedPrompts = new Map();
  let prompt;
  let busy = false;
  const terminal = new Map(ends.map((end) => [end.position, end.reason]));
  for (const [index, m] of messages.entries()) {
    const position = index + 1;
    if (m.role === 'user') {
      prompt = { position, hash: digest(cleanPrompt(id, textFromContentBlocks(m.content))) };
      busy = true;
    }
    if (
      id === 'workbuddy'
        ? terminal.has(position)
        : m.role === 'error' || (m.role === 'assistant' && !m.content.some((p) => p.type === 'toolCall'))
    ) {
      busy = false;
      if (prompt) completedPrompts.set(prompt.hash, prompt.position);
      prompt = null;
    }
  }
  const last = messages.at(-1);
  if (
    id === 'doubao' &&
    (last?.role === 'toolResult' ||
      last?.role === 'tool' ||
      last?.content?.some((part) => part.type === 'toolCall' || part.type === 'tool_use'))
  )
    busy = true;
  return { busy, position: messages.length, completedPrompts };
}

// The remote call alone is not a receipt. Require a new matching user turn
// in the selected conversation, even for a successful host response.
async function dispatchDesktop(target, client, payload, baseline, { retries = 20 } = {}) {
  const result = await client.send({ ...payload, baseline });
  if (!result?.ok) return result;
  const { platform, dir, sessionId } = target;
  for (let i = 0; i <= retries; i++) {
    if (i) await delay(250);
    const current = await platform.getSession(dir, sessionId);
    if (current?.session?.id !== sessionId || !(await mainSession(platform, dir, current))) break;
    const user = current.messages.slice(baseline).find((m) => m.role === 'user');
    if (!user) continue;
    if (cleanPrompt(platform.id, textFromContentBlocks(user.content)) !== payload.prompt.trim()) break;
    return { ok: true, accepted: true, receipt_id: `agentxray-${platform.id}-${randomUUID()}` };
  }
  return { code: 'delivery_unknown' };
}
module.exports = { isDesktop, clients, cleanPrompt, mainSession, desktopTurn, dispatchDesktop };
