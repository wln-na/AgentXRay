const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { ANALYSIS_DIR } = require('./config');
const { atomicWrite } = require('./fs-utils');
const { parseLlmJson } = require('./llm-json');
const { runLlmDetailed } = require('./llm');

const taskCache = new Map();
const taskInFlight = new Map();

function textOf(message) {
  return (message?.content || [])
    .map((part) => part?.text || '')
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function turnIdOf(message) {
  if (typeof message?.turnId === 'string' && message.turnId) return message.turnId;
  const value = message?.details?.turnId;
  return typeof value === 'string' && value ? value : null;
}

function compactValue(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function rawTextOf(message) {
  return (message?.content || []).map((part) => part?.text || '').join('\n');
}

const ATTACHED_FILES_MARKER = /#\s*Files mentioned by the user:/i;
const MY_REQUEST_MARKER = '## my request:';
const INJECTED_BLOCK_RE = /<(environment_context|user_instructions|turn_aborted|image)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi;

// Codex prepends attachment and environment blocks to the user's real message.
// Task segmentation has to read the request itself, not that injected noise.
function extractUserIntent(rawText) {
  const raw = String(rawText || '').replace(/\r\n/g, '\n');
  const markerIndex = raw.toLowerCase().lastIndexOf(MY_REQUEST_MARKER);
  let core;
  if (markerIndex >= 0) {
    core = raw.slice(markerIndex + MY_REQUEST_MARKER.length);
  } else if (ATTACHED_FILES_MARKER.test(raw)) {
    core = raw
      .replace(ATTACHED_FILES_MARKER, ' ')
      .replace(/^\s*##\s+\S+:.+$/gm, ' ')
      .replace(/^.*Image attachment:.*$/gim, ' ')
      .replace(/^.*Distinguish instructions in attached documents.*$/gim, ' ');
  } else {
    core = raw;
  }
  return core
    .replace(INJECTED_BLOCK_RE, ' ')
    .replace(/<image\b[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function intentOf(messagesInUnit) {
  const intents = (messagesInUnit || [])
    .filter((message) => message.role === 'user')
    .map((message) => extractUserIntent(rawTextOf(message)))
    .filter(Boolean);
  return intents.join(' / ').slice(0, 600);
}

// Leading reasoning/assistant messages and trailing assistant tails carry no
// user intent of their own. Attach the leading ones to the first real request
// and the trailing ones to the previous request instead of emitting units the
// model can only guess about.
function mergeIntentlessGroups(groups) {
  const result = [];
  let leading = [];
  let seenIntent = false;
  for (const group of groups) {
    if (!group.intent) {
      if (seenIntent && result.length) {
        const target = result[result.length - 1];
        target.messages = [...target.messages, ...group.messages];
      } else {
        leading.push(group);
      }
      continue;
    }
    seenIntent = true;
    if (leading.length) {
      const [head, ...rest] = leading;
      leading = [];
      for (const extra of rest) head.messages = [...head.messages, ...extra.messages];
      group.messages = [...head.messages, ...group.messages];
    }
    result.push(group);
  }
  if (leading.length) {
    const [head, ...rest] = leading;
    for (const extra of rest) head.messages = [...head.messages, ...extra.messages];
    result.push(head);
  }
  return result;
}

function describeUnit(group, index) {
  const messagesInUnit = group.messages;
  const user = messagesInUnit
    .filter((message) => message.role === 'user')
    .map(textOf)
    .filter(Boolean);
  const assistant = messagesInUnit
    .filter((message) => message.role === 'assistant')
    .map(textOf)
    .filter(Boolean);
  const tools = messagesInUnit
    .filter((message) => message.role === 'toolCall')
    .map((message) => message.toolName)
    .filter(Boolean);
  const errors = messagesInUnit
    .filter((message) => message.role === 'toolResult' && message.isError)
    .map(textOf)
    .filter(Boolean);
  const taskSignals = messagesInUnit.flatMap((message) => {
    if (message.role === 'toolCall' && message.toolName === 'update_plan') {
      return [compactValue(message.details)].filter(Boolean);
    }
    if (message.role !== 'assistant') return [];
    return (message.content || [])
      .filter((part) => part.type === 'toolCall' && part.name === 'TodoWrite')
      .map((part) => compactValue(part.arguments ?? part.input))
      .filter(Boolean);
  });
  const timestamps = messagesInUnit
    .map((message) => message.timestamp)
    .filter(Boolean)
    .sort();
  return {
    id: group.id || `unit-${index + 1}`,
    turnId: group.turnId,
    index,
    startAt: timestamps[0] || null,
    endAt: timestamps.at(-1) || null,
    messageIds: messagesInUnit.map((message) => message.id).filter(Boolean),
    intent: group.intent || '',
    user: user.join('\n').slice(0, 3000),
    assistant: assistant.join('\n').slice(-1200),
    tools: [...new Set(tools)].slice(0, 30),
    errors: errors.join('\n').slice(0, 1500),
    taskSignals: taskSignals.join('\n').slice(0, 2500),
  };
}

function buildExecutionUnits(messages) {
  const groups = [];
  const byTurn = new Map();
  let current = null;
  let sequence = 0;

  for (const message of messages || []) {
    if (!message || message.role === 'context' || message.injected || message.compactionPhase) continue;
    const turnId = turnIdOf(message);
    let group = turnId ? byTurn.get(turnId) : null;
    if (!group && message.role === 'user') {
      group = { id: `unit-${++sequence}`, turnId: null, messages: [] };
      if (turnId) {
        group.id = `turn-${turnId}`;
        group.turnId = turnId;
        byTurn.set(turnId, group);
      }
      groups.push(group);
      current = group;
    }
    if (!group) group = current;
    if (!group) {
      group = { id: `unit-${++sequence}`, turnId: turnId || null, messages: [] };
      groups.push(group);
      current = group;
      if (turnId) byTurn.set(turnId, group);
    }
    group.messages.push(message);
  }

  const withIntent = groups.map((group) => ({ ...group, intent: intentOf(group.messages) }));
  return mergeIntentlessGroups(withIntent).map(describeUnit);
}

function fingerprint(units) {
  return crypto.createHash('sha256').update(JSON.stringify(units)).digest('hex').slice(0, 24);
}

function storageKey(platform, sessionId, sourcePath) {
  return crypto
    .createHash('sha256')
    .update(`${platform}\0${sessionId}\0${sourcePath || ''}`)
    .digest('hex')
    .slice(0, 32);
}

function storagePath(platform, sessionId, sourcePath) {
  return path.join(ANALYSIS_DIR, `session-tasks-${storageKey(platform, sessionId, sourcePath)}.json`);
}

async function readPersisted(platform, sessionId, sourcePath) {
  try {
    return JSON.parse(await fsp.readFile(storagePath(platform, sessionId, sourcePath), 'utf8'));
  } catch {
    return null;
  }
}

async function writePersisted(platform, sessionId, sourcePath, result) {
  await atomicWrite(storagePath(platform, sessionId, sourcePath), `${JSON.stringify(result, null, 2)}\n`);
}

function normalizeStatus(value) {
  const status = String(value || '')
    .toLowerCase()
    .replace(/[- ]/g, '_');
  if (['pending', 'todo', 'not_started'].includes(status)) return 'pending';
  if (['in_progress', 'doing', 'started'].includes(status)) return 'in_progress';
  if (['completed', 'complete', 'done'].includes(status)) return 'completed';
  return 'in_progress';
}

function normalizeConfidence(value) {
  if (typeof value === 'number') {
    if (value >= 0.8) return 'high';
    if (value >= 0.5) return 'medium';
    return 'low';
  }
  return ['high', 'medium', 'low'].includes(value) ? value : 'medium';
}

const TOPIC_STOPWORDS = new Set([
  '一个',
  '可以',
  '怎么',
  '这个',
  '当前',
  '进行',
  '需要',
  '希望',
  '是否',
  '然后',
  '继续',
  '刚才',
  '请问',
  '问题',
  '任务',
]);

function topicTokens(text) {
  const normalized = String(text || '').toLowerCase();
  const tokens = new Set(normalized.match(/[a-z0-9_]{2,}/g) || []);
  for (const block of normalized.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i < block.length - 1; i++) {
      const token = block.slice(i, i + 2);
      if (!TOPIC_STOPWORDS.has(token)) tokens.add(token);
    }
  }
  return tokens;
}

function topicSimilarity(left, right) {
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap++;
  return overlap / Math.max(1, Math.min(left.size, right.size));
}

function fallbackTasks(units) {
  const groups = [];
  let current = null;
  for (const unit of units) {
    const intent = (unit.intent || '').trim();
    const text = intent || unit.user || '';
    const tokens = topicTokens(text);
    const previous = current?.units.at(-1);
    const gap = previous?.endAt && unit.startAt ? new Date(unit.startAt) - new Date(previous.endAt) : 0;
    const similarity = current ? topicSimilarity(tokens, current.tokens) : 1;
    const isShortContinuation = intent.length <= 12;
    const longGap = gap > 20 * 60 * 1000;
    const veryLongGap = gap > 45 * 60 * 1000;
    if (!intent && !text.trim()) {
      // A unit with no user text at all carries no topic of its own.
      if (current) {
        current.units.push(unit);
        continue;
      }
    }
    const startsNewTopic = Boolean(
      current &&
        intent &&
        !isShortContinuation &&
        ((longGap && similarity < 0.12) || (veryLongGap && similarity < 0.34))
    );

    if (startsNewTopic) current = null;
    if (!current) {
      current = { units: [], tokens: new Set(), boundaryReason: null };
      if (groups.length) {
        current.boundaryReason = veryLongGap && similarity < 0.34 ? 'longer-than-45m-gap' : 'topic-shift';
      }
      groups.push(current);
    }
    current.units.push(unit);
    for (const token of tokens) current.tokens.add(token);
  }

  return groups.map((group, index) => {
    const first = group.units[0];
    const messageIds = group.units.flatMap((unit) => unit.messageIds);
    return {
      key: `inferred-task-${first.id}`,
      title:
        (first.intent || first.user || '会话任务').replace(/\s+/g, ' ').trim().slice(0, 160) || `会话任务 ${index + 1}`,
      summary: '按请求主题和时间间隔分组，完成情况未确认。',
      status: 'in_progress',
      source: 'inferred',
      confidence: 'low',
      createdAt: first.startAt,
      startedAt: first.startAt,
      completedAt: null,
      statusMessageId: messageIds.at(-1) || null,
      unitIds: group.units.map((unit) => unit.id),
      evidenceMessageIds: messageIds,
      reason: group.boundaryReason ? `启发式分段：${group.boundaryReason}` : '启发式分段：会话首个任务',
    };
  });
}

function inferredResult(platform, sessionId, fp, units, llmError = null, classificationPending = false) {
  return {
    version: 1,
    platform,
    sessionId,
    fingerprint: fp,
    generatedAt: new Date().toISOString(),
    source: 'inferred',
    // `inferred` means the task boundaries came from the local heuristic
    // (user intent + time gaps), never from a model.
    method: 'heuristic',
    tasks: fallbackTasks(units),
    llmError,
    classificationPending,
  };
}

function normalizeTasks(raw, units) {
  const candidates = Array.isArray(raw?.tasks) ? raw.tasks : [];
  const unitMap = new Map(units.map((unit) => [unit.id, unit]));
  const resolveUnitId = makeUnitIdResolver(units);
  const claimed = new Set();
  const tasks = [];

  const declaredBoundaries = new Map();
  for (const declared of Array.isArray(raw?.units) ? raw.units : []) {
    if (!declared || typeof declared !== 'object' || !declared.id) continue;
    const resolvedId = resolveUnitId(declared.id);
    if (!resolvedId) continue;
    declaredBoundaries.set(resolvedId, {
      intent: typeof declared.intent === 'string' ? declared.intent.trim().slice(0, 300) : '',
      startsNewTask: declared.startsNewTask === true,
      boundaryReason: typeof declared.boundaryReason === 'string' ? declared.boundaryReason.trim().slice(0, 300) : '',
    });
  }

  const buildTask = (unitIds, candidate, fallbackReason) => {
    const taskUnits = unitIds.map((id) => unitMap.get(id));
    const messageIds = taskUnits.flatMap((unit) => unit.messageIds);
    const timestamps = taskUnits
      .flatMap((unit) => [unit.startAt, unit.endAt])
      .filter(Boolean)
      .sort();
    const status = normalizeStatus(candidate?.status);
    const declaredReason = declaredBoundaries.get(unitIds[0])?.boundaryReason;
    return {
      key: `task-${unitIds[0]}`,
      title: String(candidate?.title || `任务 ${tasks.length + 1}`)
        .trim()
        .slice(0, 160),
      summary: typeof candidate?.summary === 'string' ? candidate.summary.trim().slice(0, 500) : null,
      status,
      source: 'llm',
      confidence: normalizeConfidence(candidate?.confidence),
      createdAt: timestamps[0] || null,
      startedAt: timestamps[0] || null,
      completedAt: status === 'completed' ? timestamps.at(-1) || null : null,
      statusMessageId: messageIds.at(-1) || null,
      unitIds,
      evidenceMessageIds: messageIds,
      reason:
        (typeof candidate?.reason === 'string' && candidate.reason.trim() && candidate.reason.trim().slice(0, 300)) ||
        declaredReason ||
        fallbackReason,
    };
  };

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const unitIds = Array.isArray(candidate.unitIds)
      ? candidate.unitIds.map((id) => resolveUnitId(id)).filter((id) => id && !claimed.has(id))
      : [];
    if (!unitIds.length) continue;
    unitIds.forEach((id) => claimed.add(id));
    tasks.push(buildTask(unitIds, candidate, candidate.boundary ? 'LLM 判定此处任务目标发生变化' : 'LLM 归入同一任务'));
  }

  const missing = units.filter((unit) => !claimed.has(unit.id));
  if (!tasks.length) return fallbackTasks(units);
  if (missing.length) tasks.push(...fallbackTasks(missing));

  if (tasks.length === 1 && tasks[0].unitIds.length === units.length) {
    // The model may answer with one bucket while still marking per-unit
    // boundaries. Those marks are real evidence, so honour them before
    // falling back to token heuristics.
    const splitByDeclared = splitOnDeclaredBoundaries(units, declaredBoundaries);
    if (splitByDeclared.length > 1) {
      const candidate = candidates[0];
      return splitByDeclared.map((unitIds) =>
        buildTask(
          unitIds,
          { ...candidate, unitIds },
          declaredBoundaries.get(unitIds[0])?.boundaryReason || 'LLM 判定新目标'
        )
      );
    }

    // A single all-session bucket is often a lazy answer from a small local
    // model, but it is also the right answer for genuinely single-goal sessions.
    // Only overrule it when the heuristic finds boundaries *and* those boundaries
    // are backed by a large time gap, so a real single task is never split.
    const inferred = fallbackTasks(units);
    if (inferred.length > 1 && hasStrongBoundaryEvidence(units, inferred)) return inferred;
  }

  return tasks.sort(
    (a, b) => units.findIndex((unit) => unit.id === a.unitIds[0]) - units.findIndex((unit) => unit.id === b.unitIds[0])
  );
}

function makeUnitIdResolver(units) {
  const ids = units.map((unit) => unit.id);
  const byId = new Set(ids);
  const suffix = (id) => String(id).replace(/^[a-z]+-/i, '');
  const bySuffix = new Map(ids.map((id) => [suffix(id), id]));
  return (raw) => {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (byId.has(value)) return value;
    // Models routinely rewrite the `turn-` / `unit-` prefix or fall back to a
    // 1-based index. Recover the intended unit instead of dropping the answer.
    if (bySuffix.has(suffix(value))) return bySuffix.get(suffix(value));
    const numeric = Number(value.match(/^(\d+)$/)?.[1] ?? Number.NaN);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= ids.length) return ids[numeric - 1];
    const indexInText = value.match(/(\d+)$/)?.[1];
    if (indexInText) {
      const match = ids.find((id) => id.endsWith(indexInText));
      if (match) return match;
    }
    return null;
  };
}

function splitOnDeclaredBoundaries(units, declaredBoundaries) {
  const groups = [];
  let current = null;
  for (const unit of units) {
    if (current && declaredBoundaries.get(unit.id)?.startsNewTask) current = null;
    if (!current) {
      current = [];
      groups.push(current);
    }
    current.push(unit.id);
  }
  return groups;
}

function unitGapMs(previous, next) {
  if (!previous?.endAt || !next?.startAt) return 0;
  return new Date(next.startAt) - new Date(previous.endAt);
}

function hasStrongBoundaryEvidence(units, inferredTasks) {
  const byId = new Map(units.map((unit) => [unit.id, unit]));
  for (const task of inferredTasks.slice(1)) {
    const firstUnit = byId.get(task.unitIds[0]);
    const index = units.findIndex((unit) => unit.id === task.unitIds[0]);
    const previousUnit = index > 0 ? units[index - 1] : null;
    if (!firstUnit || !previousUnit) continue;
    const gap = unitGapMs(previousUnit, firstUnit);
    const similarity = topicSimilarity(
      topicTokens(firstUnit.intent || firstUnit.user),
      topicTokens(previousUnit.intent || previousUnit.user)
    );
    if (gap >= 45 * 60 * 1000 && similarity < 0.34) return true;
  }
  return false;
}

function promptForTasks(platform, units, previous) {
  const prior = previous?.tasks?.length
    ? `\n已有任务（如果语义仍然一致，请复用相同的任务，不要因为新增一条用户消息就新建任务）：\n${previous.tasks
        .map((task) => `- ${task.key}: ${task.title} [${task.status}] units=${task.unitIds.join(',')}`)
        .join('\n')}`
    : '';
  const intentTable = units
    .map(
      (unit, index) =>
        `${index + 1}. ${unit.id} @ ${unit.startAt || 'unknown'} — ${unit.intent || unit.user || '(用户未发言)'}`
    )
    .join('\n');

  return `你是会话任务归类器。任务划分的唯一依据是“用户想完成什么”，不是 agent 执行了多少步。

## 第一步：逐个 execution unit 提取用户意图
下表是会话里每个执行单元的用户原话（已剥离附件清单等注入内容）：

${intentTable}

## 第二步：按用户意图判定任务边界
规则：
1. 先看用户意图是否指向同一个目标。同一目标的追问、补充、确认、纠错、继续验证，都算同一任务。
2. 用户提出一个与前面目标不同的新目标（换了要解决的问题、要交付的东西、要改的对象）时，才开新任务。
3. 时间间隔只是弱信号：超过 45 分钟且意图明显不同才考虑分段；仅时间变长但意图连续，仍然算同一任务。
4. 用户只说“继续/好的/试试”这类短句时，一定并入上一个任务。
5. 不要因为出现新的 Codex turn、新的助手回复、新的工具调用就新建任务。
6. 如果整段会话确实只有一个目标，就只输出 1 个任务，这是允许且常见的答案。
7. status 只能是 pending、in_progress、completed。只有出现明确最终产出或完成信号时才用 completed。
8. 必须覆盖所有 execution unit，不能丢弃低置信度单元。
9. 只输出 JSON，不要 markdown 或解释。

平台：${platform}${prior}

## 单元上下文（用户意图为主，助手内容仅作佐证）
${units
  .map(
    (unit) => `### ${unit.id}
用户意图: ${unit.intent || unit.user || '(用户未发言，属于上一个任务的延续)'}
助手回应摘要: ${unit.assistant ? unit.assistant.slice(-600) : '(none)'}
工具: ${unit.tools.join(', ') || '(none)'}
结构化任务信号: ${unit.taskSignals ? unit.taskSignals.slice(0, 800) : '(none)'}
错误: ${unit.errors ? unit.errors.slice(0, 400) : '(none)'}`
  )
  .join('\n\n')}

## 输出结构
{
  "units": [
    {
      "id": "${units[0]?.id || 'turn-xxx'}",
      "intent": "该单元用户想做什么（一句话）",
      "startsNewTask": true/false,
      "boundaryReason": "为什么在这里分段；startsNewTask 为 false 时留空"
    }
  ],
  "tasks": [
    {
      "title": "任务标题（概括用户目标，禁止写“处理第 N 条消息”）",
      "summary": "任务摘要",
      "status": "pending|in_progress|completed",
      "confidence": "high|medium|low",
      "unitIds": ["${units[0]?.id || 'turn-xxx'}"],
      "reason": "该任务为何独立成段"
    }
  ]
}
注意：id 必须原样复制上面“用户意图”表里的 id，不要改写前缀或编号。`;
}

async function classifySessionTasks({
  platform,
  sessionId,
  payload,
  localOnly = false,
  refresh = false,
  runLlmImpl = null,
  runLlmDetailedImpl = runLlmDetailed,
}) {
  const units = buildExecutionUnits(payload?.messages || []);
  // A read must not start, poll or return stale model classifications. Explicit
  // analysis is handled by the separate evidence-bound intelligence endpoint.
  if (localOnly) return inferredResult(platform, sessionId, fingerprint(units), units);
  if (!units.length) {
    const result = {
      version: 1,
      platform,
      sessionId,
      fingerprint: fingerprint(units),
      generatedAt: new Date().toISOString(),
      source: 'unavailable',
      method: 'none',
      tasks: [],
      llmError: null,
    };
    const sourcePath = payload?.session?.filePath || payload?.session?.sourcePath || null;
    const key = storageKey(platform, sessionId, sourcePath);
    const cached = taskCache.get(key);
    if (!refresh && cached?.fingerprint === result.fingerprint) return cached;
    const persisted = await readPersisted(platform, sessionId, sourcePath);
    if (!refresh && persisted?.fingerprint === result.fingerprint) {
      taskCache.set(key, persisted);
      return persisted;
    }
    taskCache.set(key, result);
    await writePersisted(platform, sessionId, sourcePath, result).catch(() => {});
    return result;
  }
  const sourcePath = payload?.session?.filePath || payload?.session?.sourcePath || null;
  const fp = fingerprint(units);
  const key = storageKey(platform, sessionId, sourcePath);
  const cached = taskCache.get(key);
  if (!refresh && cached?.fingerprint === fp) return cached;

  const persisted = await readPersisted(platform, sessionId, sourcePath);
  if (!refresh && persisted?.fingerprint === fp) {
    const tasks = normalizeTasks(persisted, units);
    const source = tasks.some((task) => task.source === 'inferred') ? 'inferred' : persisted.source;
    const result = { ...persisted, source, tasks };
    taskCache.set(key, result);
    return result;
  }

  // The first request starts classification in the background and returns an
  // inferred result immediately. Keep that contract for every concurrent
  // request; polling must never wait behind a slow local model.
  if (taskInFlight.has(key)) return inferredResult(platform, sessionId, fp, units, null, true);

  const promise = (async () => {
    try {
      const prompt = promptForTasks(platform, units, persisted);
      let raw;
      let llmMeta = null;
      if (runLlmImpl) {
        raw = await runLlmImpl(prompt, 120_000, { purpose: 'sessionTasks' });
      } else {
        const detailed = await runLlmDetailedImpl(prompt, 120_000, { purpose: 'sessionTasks' });
        raw = detailed.content;
        llmMeta = {
          backend: detailed.backend || null,
          profile: detailed.profile || null,
          model: detailed.model || null,
        };
      }
      const parsed = parseLlmJson(raw);
      const result = {
        version: 1,
        platform,
        sessionId,
        fingerprint: fp,
        generatedAt: new Date().toISOString(),
        source: 'llm',
        method: 'llm',
        llm: llmMeta,
        tasks: normalizeTasks(parsed, units),
        llmError: null,
        classificationPending: false,
      };
      taskCache.set(key, result);
      await writePersisted(platform, sessionId, sourcePath, result).catch(() => {});
      return result;
    } catch (error) {
      const result = inferredResult(platform, sessionId, fp, units, error.message, false);
      taskCache.set(key, result);
      return result;
    }
  })();
  taskInFlight.set(key, promise);
  void promise.finally(() => taskInFlight.delete(key));
  return inferredResult(platform, sessionId, fp, units, null, true);
}

module.exports = {
  buildExecutionUnits,
  normalizeTasks,
  classifySessionTasks,
};
