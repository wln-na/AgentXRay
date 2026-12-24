import type { Platform, SessionDetail, SessionMessage, SessionTaskRecord } from '@/api/types';
import { parseToolArguments } from '@/lib/pure';
import { messageAnchorId } from './lib';
import { buildReaderTurns, readerAnchorId } from './readerTurns';
import type { ReaderTurn } from './readerTypes';

export type SessionTaskStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'unknown';
export type SessionTaskSource = 'explicit' | 'inferred' | 'llm';
export interface SessionTask {
  key: string;
  title: string;
  status: SessionTaskStatus;
  source: SessionTaskSource;
  reason: string;
  evidence: { id: string; label: string }[];
  failures: string[];
  activeAt: Set<string>;
}

export function taskAnchorAt(
  detail: Pick<SessionDetail, 'messages' | 'messagePage'>,
  index: number,
  expectedId: string | null
): string | null {
  const page = detail.messagePage;
  if (!Number.isSafeInteger(index) || index < 0 || (page && page.end - page.start !== detail.messages.length))
    return null;
  const message = detail.messages[index - (page?.start || 0)];
  if (!expectedId || message?.id !== expectedId) return null;
  const turn = buildReaderTurns(detail.messages).find((item) => item.messages.includes(message));
  return turn ? readerAnchorId(turn, message) : null;
}

/** Server evidence uses raw IDs; loaded tasks use exact reader anchors, not tool-call aliases. */
export function verifiedTaskAnchor(snapshot: ReaderTurn[], current: ReaderTurn[], id: string): string | null {
  const target = snapshot.flatMap((turn) => turn.messages.filter((message) => readerAnchorId(turn, message) === id))[0];
  const matches: string[] = [];
  for (const turn of current) {
    for (const message of turn.messages) {
      const anchor = readerAnchorId(turn, message);
      if (!anchor) continue;
      if (
        target
          ? anchor === id &&
            message.id === target.id &&
            message.role === target.role &&
            message.timestamp === target.timestamp &&
            (target.id || message === target)
          : message.id === id
      )
        matches.push(anchor);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function normalizeStatus(value: unknown): SessionTaskStatus {
  const status = String(value).toLowerCase().replace(/[- ]/g, '_');
  if (['pending', 'not_started', 'todo'].includes(status)) return 'pending';
  if (['in_progress', 'started', 'doing', 'active'].includes(status)) return 'in_progress';
  if (['completed', 'complete', 'done'].includes(status)) return 'completed';
  if (['blocked', 'failed'].includes(status)) return 'blocked';
  return 'unknown';
}

function snapshot(message: SessionMessage) {
  const calls =
    message.role === 'toolCall'
      ? [{ name: message.toolName, arguments: message.details }]
      : (message.content || [])
          .filter((part) => part.type === 'toolCall')
          .map((part) => ({ name: part.name, arguments: part.arguments ?? part.input }));
  for (const call of calls) {
    if (call.name !== 'TodoWrite' && call.name !== 'update_plan') continue;
    const args = parseToolArguments(call.arguments).object;
    const entries = args?.todos ?? args?.plan ?? args?.steps;
    if (!Array.isArray(entries)) continue;
    const occurrences = new Map<string, number>();
    return entries.flatMap((entry) => {
      const title = entry?.content ?? entry?.step;
      if (typeof title !== 'string' || !title.trim()) return [];
      const count = occurrences.get(title) || 0;
      occurrences.set(title, count + 1);
      return [
        { key: JSON.stringify([entry.id ?? title, count]), title: title.trim(), status: normalizeStatus(entry.status) },
      ];
    });
  }
  return null;
}

function makeTask(key: string, title: string, source: SessionTaskSource, reason: string): SessionTask {
  return { key, title, source, reason, status: 'unknown', evidence: [], failures: [], activeAt: new Set() };
}

function addRecord(task: SessionTask, message: SessionMessage, anchor: string) {
  task.activeAt.add(anchor);
  if (message.isError || message.role === 'error' || message.content?.some((part) => part.is_error)) {
    task.failures.push(anchor);
  }
}

/** A snapshot changes the current owner only when exactly one task is active. Do not
 * attach a parallel action to every step or use a title as a navigation address. */
function nativeTasks(turn: ReaderTurn): SessionTask[] {
  const tasks = new Map<string, SessionTask>();
  let owner: SessionTask | undefined;
  let lastCompleted: SessionTask | undefined;
  for (const message of turn.messages) {
    const anchor = readerAnchorId(turn, message);
    if (!anchor) continue;
    const entries = snapshot(message);
    if (entries) {
      const active: SessionTask[] = [];
      const completed: SessionTask[] = [];
      for (const entry of entries) {
        const task =
          tasks.get(entry.key) ??
          makeTask(`${turn.key}:${entry.key}`, entry.title, 'explicit', '来自工具记录中的计划及状态变更');
        if (!tasks.has(entry.key) || entry.status !== task.status) {
          task.evidence.push({ id: anchor, label: '计划变更' });
          if (entry.status === 'completed') completed.push(task);
        }
        task.status = entry.status;
        if (task.status === 'in_progress') active.push(task);
        tasks.set(entry.key, task);
      }
      owner = active.length === 1 ? active[0] : undefined;
      lastCompleted = !active.length && completed.length === 1 ? completed[0] : undefined;
      (owner ?? lastCompleted)?.activeAt.add(anchor);
      continue;
    }
    const current = owner ?? lastCompleted;
    if (!current) continue;
    addRecord(current, message, anchor);
    const call = message.role === 'toolCall' || message.content?.some((part) => part.type === 'toolCall');
    if (call && current.evidence.at(-1)?.label !== '执行阶段') current.evidence.push({ id: anchor, label: '执行阶段' });
  }
  return [...tasks.values()];
}

/** Match server groups to loaded records by evidence, not by title or array position. */
export function extractTaskTimeline(
  messages: SessionMessage[],
  _platform: Platform,
  records: SessionTaskRecord[] = [],
  turns = buildReaderTurns(messages)
): SessionTask[] {
  const result: SessionTask[] = [];
  const byId = new Map<string, SessionTask>();
  const byTurn = new Map<string, SessionTask>();
  const serverTasks = records.map((record) => {
    const source = record.source === 'llm' ? 'llm' : record.source === 'explicit' ? 'explicit' : 'inferred';
    const task = makeTask(record.key, record.title, source, record.reason || '根据请求主题和时间间隔分组');
    // Neither an assistant reply nor the absence of a reply proves the goal was achieved or is still running.
    if (source === 'explicit') task.status = normalizeStatus(record.status);
    const ids = record.evidenceMessageIds || [];
    for (const id of ids) byId.set(id, task);
    if (record.statusMessageId) byId.set(record.statusMessageId, task);
    for (const id of record.unitIds || []) byTurn.set(id, task);
    const first = ids[0] || record.statusMessageId;
    if (first) task.evidence.push({ id: first, label: '起点' });
    if (record.statusMessageId && record.statusMessageId !== first)
      task.evidence.push({ id: record.statusMessageId, label: '末条记录' });
    return task;
  });
  const replaced = new Set<SessionTask>();
  const handled = new Set<SessionTask>();
  for (const turn of turns) {
    const matched = turn.messages
      .map((m) => byId.get(m.id) || (m.turnId ? byTurn.get(`turn-${m.turnId}`) : undefined))
      .find(Boolean);
    const native = nativeTasks(turn);
    if (native.length) {
      if (matched) replaced.add(matched);
      result.push(...native);
      continue;
    }
    if (!turn.question && !matched) continue;
    const task = matched || makeTask(turn.key, turn.title || '用户请求', 'inferred', '按已加载的用户请求列出');
    if (!handled.has(task)) result.push(task);
    handled.add(task);
    const first = turn.question || turn.messages[0];
    const id = readerAnchorId(turn, first);
    if (id) {
      const existing = task.evidence.find((item) => item.id === messageAnchorId(first));
      if (existing) existing.id = id;
      else task.evidence.push({ id, label: '请求' });
    }
    let needsStage = true;
    for (const message of turn.messages) {
      const anchor = readerAnchorId(turn, message);
      if (!anchor) continue;
      addRecord(task, message, anchor);
      const call = message.role === 'toolCall' || message.content?.some((part) => part.type === 'toolCall');
      if (call && needsStage) task.evidence.push({ id: anchor, label: '执行阶段' });
      if (call) needsStage = false;
      else if (message.role === 'assistant') needsStage = true;
    }
  }
  return [
    ...serverTasks.filter((task) => !handled.has(task) && !replaced.has(task) && task.evidence.length),
    ...result,
  ];
}
