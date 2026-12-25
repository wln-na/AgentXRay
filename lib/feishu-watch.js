const { createHash } = require('node:crypto');
const { stat } = require('node:fs/promises');
const path = require('node:path');
const { PLATFORMS } = require('./platforms');
const { isSubstantiveAssistantText, textFromContentBlocks } = require('./platforms/shared');

const { getStoredSessionLifecycle, lifecycleFor } = require('./session-lifecycle');
const { isDesktop, cleanPrompt, mainSession } = require('./desktop-session');
const QUIET_MS = 10_000;
const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Use the same title as the session list, even outside the recent /adopt
// candidates. The title is transient and must never enter the polling cursor.
async function baselineTitle(platform, file, session) {
  if (platform === 'dsh' || platform === 'doubao') return session.title;
  if (platform === 'workbuddy') {
    const meta = await require('./platforms/workbuddy').parseWorkbuddySessionMetadata(file, path.basename(file));
    return meta.id === session.id ? meta.title : null;
  }
  const parse =
    platform === 'codex'
      ? require('./platforms/codex').parseCodexSessionMetadata
      : require('./platforms/claude').parseClaudeCodeSessionMetadata;
  const meta = await parse(file, path.basename(file));
  return meta?.id === session.id ? meta.title || meta.bestTitle : null;
}

function noticeFor(message) {
  if (message?.role === 'error') return { status: 'failed', text: '本轮执行失败或中断，请在本机查看详情。' };
  if (message?.role !== 'assistant' || message.compacted) return null;
  if (message.content.some((part) => part.type === 'toolCall' || part.type === 'tool_use')) return null;
  if (message.phase && message.phase !== 'final_answer') return null;
  if (message.channel && message.channel !== 'final') return null;
  const text = textFromContentBlocks(message.content).trim();
  if (!isSubstantiveAssistantText(text)) return null;
  const waiting = /[?？]$|请(?:你)?(?:确认|选择|批准)|等待(?:你|用户)确认|please confirm/i.test(text);
  return { status: waiting ? 'waiting' : 'completed', text };
}

/** The cursor contains no paths or message bodies. Only the latest reply per poll is eligible. */
async function scanSession({ platform, sessionId }, previous, now = Date.now()) {
  if (
    (!isDesktop(platform) && !['codex', 'claude-code', 'dsh'].includes(platform)) ||
    typeof sessionId !== 'string' ||
    !/^[\w-]+$/.test(sessionId)
  ) {
    throw new Error('Invalid Feishu watch target');
  }
  const stored = await getStoredSessionLifecycle({ platform, sessionId });
  if (lifecycleFor(null, stored) !== 'active') throw new Error('Inactive Feishu watch target');
  const adapter = PLATFORMS[platform];
  const dir = adapter.defaultDir();
  const key = digest([platform, sessionId]);
  let version;
  let file;
  let payload;
  let displaySession;
  let watchSource = 'native';
  if (platform === 'doubao') {
    // The merged IndexedDB view is appropriate for reading, but its message
    // count can move when the cache catches up. Watch the append-only
    // trajectory whenever it exists so a new reply gets a stable cursor.
    const merged = await adapter.getSession(dir, sessionId);
    if (!merged) throw Error('Watched session not found');
    displaySession = merged.session;
    const trajectoryPath = merged.session.trajectoryPath || (await adapter.find(dir, sessionId));
    if (trajectoryPath) {
      file = trajectoryPath;
      payload = await adapter.parse(file);
      const sidecar = merged.messages.filter((message) => message.details?.dataSource === 'sidecar');
      if (sidecar.length) payload = { ...payload, messages: [...payload.messages, ...sidecar] };
      watchSource = 'doubao-trajectory-v3';
    } else {
      payload = merged;
      watchSource = 'doubao-index-v2';
    }
    if (file) {
      const { size, mtimeMs, ctimeMs, ino } = await stat(file);
      version = digest([watchSource, size, mtimeMs, ctimeMs, ino, payload.messages.length]);
    } else {
      version = digest([watchSource, payload.messages.map((m) => [m.id, m.role, m.content, m.isError])]);
    }
  } else {
    file = await adapter.find(dir, sessionId);
    if (!file) throw new Error('Watched session not found');
    const { size, mtimeMs, ctimeMs, ino } = await stat(file);
    version = digest([size, mtimeMs, ctimeMs, ino]);
  }
  const baseline = previous?.key !== key || previous?.source !== watchSource;
  if (!baseline && previous.version === version && (!previous.due || previous.due > now)) return { cursor: previous };
  payload ??= await adapter.parse(file);
  const { messages, session, records, ends } = payload;
  if (isDesktop(platform) && !(await mainSession(adapter, dir, payload))) throw Error('Invalid desktop target');
  // Some adapters support suffix lookup. Never notify for a partial or mismatched id.
  if (
    session?.id !== sessionId ||
    session.parentSession ||
    session.origin === 'subagent' ||
    lifecycleFor(session, stored) !== 'active'
  )
    throw new Error('Watched session ID mismatch');
  const count = messages.length;
  const message = messages.at(-1);
  const cursor = { key, source: watchSource, version, count };
  const last = messages.findLast((m) => m.timestamp && ['user', 'assistant', 'error'].includes(m.role));
  const activity = Date.parse(
    last?.timestamp || displaySession?.lastActivity || session.lastActivity || session.timestamp
  );
  if (Number.isFinite(activity)) cursor.activity = new Date(activity).toISOString();
  if (baseline) {
    let title = await baselineTitle(platform, file, displaySession || session).catch(() => null);
    if (!title && platform === 'doubao') {
      const first = messages.find((m) => m.role === 'user');
      if (first) title = cleanPrompt(platform, textFromContentBlocks(first.content)).slice(0, 120);
    }
    return { cursor, title };
  }
  if (count < previous.count || (count === previous.count && !previous.pending)) return { cursor };
  const position = messages.findLastIndex((m) => m.role === 'user' && !m.compacted);
  const raw = position >= 0 ? textFromContentBlocks(messages[position].content).trim() : '';
  const prompt = isDesktop(platform) ? cleanPrompt(platform, raw) : raw;
  const evidence = prompt
    ? { position: position + 1, digest: createHash('sha256').update(prompt).digest('hex') }
    : undefined;
  if (platform === 'workbuddy') {
    const end = ends?.at(-1);
    if (!end || end.position !== count) return { evidence, cursor: { ...cursor, pending: version } };
    if (end.reason !== 'end_turn') return { evidence, cursor, notice: noticeFor({ role: 'error' }) };
    return { evidence, cursor, notice: noticeFor(message) };
  }
  const notice = noticeFor(
    platform === 'doubao' && message?.isError && message.role === 'assistant' ? { role: 'error' } : message
  );
  if (!notice) return { evidence, cursor };

  // DSH's successful turn/end is not itself a normalized message. Keep the
  // candidate until that marker arrives; a subsequent tool cancels it.
  const pending = digest([count, message.timestamp, message.id, notice.text]);
  if (notice.status !== 'failed' && platform === 'dsh') {
    const last = records.findLast((row) => ['turn/start', 'turn/end', 'assistant/message'].includes(row.type));
    if (last?.type !== 'turn/end' || last.data?.reason?.kind !== 'completed')
      return { evidence, cursor: { ...cursor, pending } };
  } else if (notice.status !== 'failed' && !message.phase && !message.channel) {
    // Claude's normalized messages and older Codex records lack explicit finality.
    // Only settle after a quiet interval, re-reading once instead of persisting text.
    const due = previous.pending === pending && previous.version === version ? previous.due : now + QUIET_MS;
    if (now < due) return { evidence, cursor: { ...cursor, pending, due } };
  }
  return { evidence, cursor, notice };
}

module.exports = { scanSession };
