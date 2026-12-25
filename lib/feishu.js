const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createQueue } = require('./feishu-queue');
const { commandCard, commandStatusCard, commandText } = require('./feishu-command-card');
const { redactSecrets } = require('./export');

const { isDesktop } = require('./desktop-session');
const platforms = ['codex', 'claude-code', 'dsh', 'workbuddy', 'doubao'];
const platformNames = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  dsh: 'DSH',
  workbuddy: 'WorkBuddy',
  doubao: '豆包工作',
};
const groupTypes = ['topic', 'group'];
const { groupEvents, failureKind, incident, sessionsCard } = require('./feishu-groups');
// A recently unbound binding keeps its group for a week so re-binding reuses
// the same chat instead of leaking orphan groups.
const DETACHED_TTL_MS = 7 * 86400000;
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const label = (t) => `${t.platform} · ${t.sessionId.slice(-8)}`;
const displayName = (t) => (t.title ? `${t.title} · ${label(t)}` : label(t));
const key = (t) => `${t.platform}:${t.sessionId}`;
const stableHandle = (t) => key(t);
const folder = () => path.join(os.homedir(), '.agentxray', 'feishu');

function store(dir = folder()) {
  const config = path.join(dir, 'bot.json');
  const file = path.join(dir, 'state.json');
  return {
    configure(credentials) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(config, JSON.stringify(credentials), { flag: 'wx', mode: 0o600 });
    },
    update(credentials) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${config}.${randomUUID()}`;
      fs.writeFileSync(tmp, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, config);
    },
    credentials() {
      return fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : null;
    },
    load(appId) {
      const data = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
      return data.appId === appId ? data : { appId, targets: [], links: [], seen: [], deliveries: {} };
    },
    save(data) {
      const tmp = `${file}.${randomUUID()}`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    },
  };
}

function safeText(text) {
  const clean = redactSecrets(text)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/g, '[已隐藏私钥]')
    .replace(/.*(?:password|secret|token|authorization|api[_-]?key|密码|密钥)\s*["']?\s*[:=].*/gi, '[已隐藏敏感行]')
    .replace(/<at\b/gi, '＜at');
  return clean.length > 1500 ? `${clean.slice(0, 1500)}…（已截断）` : clean;
}

function shortTitle(value, max = 42) {
  if (typeof value !== 'string' || /^\s*(?:# AGENTS\.md|<(?:environment_context|system|instructions)\b)/i.test(value))
    return '';
  const clean = safeText(value)
    .replace(/(?:https?:\/\/|file:\/\/|\/(?:Users|home|private|tmp)\/|~\/|[a-z]:[\\/])\S+/gi, '')
    .replace(/<[^>]*>|＜at\b[^>]*>|@\S+/gi, ' ')
    .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ')
    .trim();
  const chars = Array.from(clean);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
}

function cockpitPreview(text, waiting) {
  const clean = shortTitle(text, 1500)
    .replace(/[\\*_[\]()<> `~]+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  if (chars.length <= 160) return clean;
  if (!waiting) return `${chars.slice(0, 159).join('')}…`;
  return `${chars.slice(0, 87).join('')}…${chars.slice(-72).join('')}`;
}

function sessionName(target, title) {
  const subject = shortTitle(title);
  return subject && subject !== target.sessionId && !/^\[(?:已隐藏.*|REDACTED)\]$/.test(subject)
    ? `${subject} · ${platformNames[target.platform]}`
    : '';
}

function groupTypeOf(value) {
  return value === 'group' ? 'group' : 'topic';
}

const { inboundText, resolveCommand } = require('./feishu-routing');

function createBridge({
  credentials,
  database,
  scan,
  send,
  sendToChat,
  sendCard,
  updateCard,
  createTopicGroup,
  createCockpitGroup,
  createTopic,
  replyTo,
  react,
  botIdentity = async () => null,
  dshAvailable = async () => false,
  repairPermissions,
  diagnostics,
  inspectAgents,
  awake,
  compose,
  discover = async () => [],
  clock = Date.now,
  runtimeMode = process.env.AXR_FEISHU_RUNTIME_MODE || 'local',
  listenerStatus = () => ({ state: 'unknown' }),
}) {
  const data = database.load(credentials.appId);
  const save = () => database.save(data);
  const errors = new Set();
  const candidates = new Map();
  const binding = new Set();
  const groupLink = (id) =>
    `https://applink.${credentials.brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(id)}`;
  let running = false;
  let stopped = false;
  let cockpitPromise = null;
  let updates = Promise.resolve();
  function serialize(action) {
    const next = updates.then(action);
    updates = next.catch(() => {});
    return next;
  }
  data.deliveries ??= {};
  data.detached ??= {};
  const normalizedRuntimeMode = runtimeMode === 'always-on' ? 'always-on' : 'local';

  const runtimeMonitor = require('./feishu-runtime').createRuntime({
    mode: normalizedRuntimeMode,
    clock,
    probe: inspectAgents,
    identity: () => botIdentity(true),
    replies: credentials.replies,
  });
  const management = new Map();
  const queue = createQueue({
    data,
    credentials,
    clock,
    save,
    compose,
    stopped: () => stopped,
    // A bounded, redacted excerpt of the prompt so /queue rows stay
    // recognizable. Raw prompts never leave the encrypted payload.
    preview: (text) => shortTitle(text, 24),
    notify: async (t, r, text) => {
      const uuid = hash(`${r.requestId}:${r.attempt}:${r.status}`);
      const body = [t.title, label(t), `${r.requestId.slice(-8)} · ${text}`].filter(Boolean).join(' · ');
      if (r.route === 'cockpit' && t.cockpitTopic && replyTo) return replyTo(t.cockpitTopic.rootMessageId, body, uuid);
      if (r.route === 'session-group' && t.chatId && sendToChat)
        return t.groupType !== 'group' && t.rootMessageId && replyTo
          ? replyTo(t.rootMessageId, body, uuid)
          : sendToChat(t.chatId, body, uuid);
      return send(body, uuid);
    },
    updateStatus: async (r, item) => {
      if (!updateCard || !r.statusMessageId) return;
      await updateCard(r.statusMessageId, commandStatusCard(item));
    },
  });
  let checks;
  let checking;
  function check() {
    checking ??= Promise.all([diagnostics(status()), runtimeMonitor.refresh(data.targets, true)])
      .then(([result]) => {
        checks = result;
        return status();
      })
      .finally(() => {
        checking = null;
      });
    return checking;
  }

  async function ensureCockpitGroup(rebuild = false) {
    if (!createCockpitGroup || !sendToChat) return null;
    if (!rebuild && data.cockpit?.chatId && data.cockpit.rootMessageId) return data.cockpit;
    cockpitPromise ??= (async () => {
      data.pendingCockpitUuid ??= randomUUID();
      save();
      const group = data.pendingCockpitChat
        ? { chatId: data.pendingCockpitChat }
        : await createCockpitGroup(data.pendingCockpitUuid);
      if (group?.chatId && !data.pendingCockpitChat) {
        data.pendingCockpitChat = group.chatId;
        save();
      }
      if (
        !group?.chatId ||
        group.chatId === data.cockpit?.chatId ||
        data.targets.some((t) => t.chatId === group.chatId)
      )
        throw new Error('Invalid Feishu cockpit group');
      const rootMessageId = await sendToChat(
        group.chatId,
        `AgentXRay · 驾驶舱\n这里汇总所有被跟踪 session 的状态、异常和待处理事项。请在对应话题内回复，或进入独立会话群。\n运行模式：${normalizedRuntimeMode === 'always-on' ? '常驻节点配置，实际可用性取决于节点和目标 Agent' : '本机节点，电脑睡眠后不可用'}`,
        hash(`${data.pendingCockpitUuid}:root`)
      );
      if (!rootMessageId) throw new Error('Missing Feishu cockpit root message');
      data.cockpit = { chatId: group.chatId, rootMessageId, uuid: data.pendingCockpitUuid };
      delete data.pendingCockpitUuid;
      delete data.pendingCockpitChat;
      save();
      return data.cockpit;
    })().finally(() => {
      cockpitPromise = null;
    });
    return cockpitPromise;
  }

  async function ensureSessionGroup(target, name, { reuse = null } = {}) {
    if (!createTopicGroup || !sendToChat) return target;
    if (!reuse && target.chatId && target.rootMessageId) return target;
    data.pendingGroups ??= {};
    const identity = key(target);
    let group;
    let uuid;
    if (reuse?.chatId) {
      group = { chatId: reuse.chatId };
      uuid = reuse.groupUuid;
    } else if (target.chatId) {
      group = target;
      uuid = target.groupUuid || (data.pendingGroups[identity] ??= randomUUID());
      save();
    } else {
      uuid = data.pendingGroups[identity] ??= randomUUID();
      save();
      group = await createTopicGroup(name || `AgentXRay · ${label(target)}`, uuid, groupTypeOf(target.groupType));
    }
    if (
      stopped ||
      !group?.chatId ||
      group.chatId === data.cockpit?.chatId ||
      data.targets.some((t) => key(t) !== identity && t.chatId === group.chatId)
    )
      throw new Error('Invalid Feishu session group');
    if (target.issue?.rebuild && !target.issue.pendingChat) {
      target.issue.pendingChat = group.chatId;
      save();
    }
    const rebind = Boolean(reuse?.chatId);
    const rootMessageId = await sendToChat(
      group.chatId,
      `已${rebind ? '重新' : ''}绑定 ${label(target)}。${target.reply ? '在本群发送普通文本或 @机器人 即可继续会话。' : '当前仅通知，请在设置中开启回复。'}`,
      hash(`${identity}:root:${rebind ? `rebind-${reuse.rootMessageId}` : uuid}`)
    );
    if (!rootMessageId) throw new Error('Missing Feishu session root message');
    const next = {
      ...target,
      chatId: group.chatId,
      rootMessageId,
      groupUuid: uuid,
      groupType: groupTypeOf(target.groupType),
    };
    return next;
  }

  async function ensureTopic(target, name) {
    const chatId = data.cockpit?.chatId;
    if (!chatId || data.cockpit.issue || !target.chatId || !createTopic || stopped) return;
    const topic = target.cockpitTopic;
    if (topic?.chatId === chatId && topic.rootMessageId) return;
    if (chatId === target.chatId) throw new Error('Invalid cockpit group');
    const title = platformNames[target.platform] || target.platform;
    const text = [
      name || `${title} · ${target.sessionId.slice(-8)}`,
      `${key(target)} · 在此话题回复可定位本会话`,
      '仅通知模式下不会执行指令。发送 /status 查看当前状态。',
      `打开独立会话群 ${groupLink(target.chatId)}`,
    ].join('\n');
    const receipt = await createTopic(
      chatId,
      text,
      hash(JSON.stringify(['cockpit-topic', chatId, target.groupUuid || target.id]))
    );
    if (
      !receipt?.rootMessageId ||
      data.targets.some(
        (t) =>
          t !== target &&
          t.cockpitTopic &&
          (t.cockpitTopic.rootMessageId === receipt.rootMessageId ||
            (receipt.threadId && t.cockpitTopic.threadId === receipt.threadId))
      )
    )
      throw new Error('Invalid cockpit topic');
    if (stopped || !data.targets.includes(target)) return;
    const next = { chatId, rootMessageId: receipt.rootMessageId, threadId: receipt.threadId };
    database.save({
      ...data,
      targets: data.targets.map((t) => (t === target ? { ...target, cockpitTopic: next } : t)),
    });
    target.cockpitTopic = next;
  }

  function archiveDetached(target) {
    if (!target?.chatId || !target.rootMessageId || target.issue?.rebuild) return;
    data.detached[key(target)] = {
      platform: target.platform,
      sessionId: target.sessionId,
      chatId: target.chatId,
      rootMessageId: target.rootMessageId,
      groupUuid: target.groupUuid,
      groupType: groupTypeOf(target.groupType),
      cockpitTopic: target.cockpitTopic,
      title: target.title,
      unboundAt: new Date(clock()).toISOString(),
      expires: clock() + DETACHED_TTL_MS,
    };
    save();
  }

  function sweepDetached() {
    let changed = false;
    for (const [identity, entry] of Object.entries(data.detached)) {
      if (!entry?.expires || entry.expires <= clock()) {
        delete data.detached[identity];
        changed = true;
      }
    }
    if (changed) save();
  }

  function replaceBinding(old, target) {
    const targets = data.targets.filter((t) => t !== old);
    if (target) targets.push(target);
    const links = data.links.filter((link) => !old || old.reply === target?.reply || link.target !== old.id);
    const pendingGroups = { ...data.pendingGroups };
    delete pendingGroups[key(target || old)];
    const detached = { ...data.detached };
    if (target) delete detached[key(target)];
    database.save({ ...data, targets, links, pendingGroups, detached });
    Object.assign(data, { targets, links, pendingGroups, detached });
    checks = undefined;
    runtimeMonitor.invalidate();
    if (!targets.length) void awake?.set(0).catch(() => {});
    queue.sweep();
  }

  function reportIssue(dest, kind) {
    if (!kind || stopped || !dest?.chatId || (dest !== data.cockpit && !data.targets.includes(dest))) return;
    if (dest.issue && (dest.issue.rebuild || kind !== 'disbanded')) return;
    const issue = incident(kind, clock());
    dest.issue = issue;
    checks = undefined;
    save();
    const name = dest === data.cockpit ? '驾驶舱' : displayName(dest);
    const text = `${name} · ${issue.detail}\n此群通知已暂停。私聊发送 /sessions 或在本机设置处理。`;
    if (send)
      void Promise.resolve()
        .then(() => send(text, hash(issue.id)))
        .catch(() => {
          issue.alertFailed = true;
          save();
        });
  }

  function receiveGroupEvent(type, event) {
    if (!Object.hasOwn(groupEvents, type) || !event?.chat_id || (event.app_id && event.app_id !== credentials.appId))
      return;
    return serialize(() => {
      const dest = [data.cockpit, ...data.targets].find((t) => t?.chatId === event.chat_id);
      if (!dest || (dest.repairedAt && Number(event.create_time) <= dest.repairedAt)) return;
      reportIssue(dest, groupEvents[type]);
    });
  }

  async function repairGroup(id) {
    if (stopped || !id || typeof id !== 'string') throw Error('Invalid repair');
    const dest = [data.cockpit, ...data.targets].find((t) => t?.issue?.id === id);
    if (!dest) throw Error('Stale incident');
    const issue = dest.issue;
    const isCockpit = dest === data.cockpit;
    if (!issue.rebuild) {
      try {
        const receipt = await sendToChat(
          dest.chatId,
          'AgentXRay · 已恢复群通知。仅同步后续更新。',
          hash(`${id}:verify`)
        );
        if (!receipt) throw Error('No confirmation');
      } catch (error) {
        reportIssue(dest, failureKind(error));
        throw error;
      }
      dest.repairedAt = clock();
      delete dest.issue;
      save();
    } else if (isCockpit) {
      const old = data.cockpit;
      // Keep the broken binding visible and durable until a replacement has a root.
      await ensureCockpitGroup(true);
      if (data.cockpit === old) throw Error('Missing cockpit');
      for (const target of data.targets) delete target.cockpitTopic;
      save();
    } else {
      await scan({ platform: dest.platform, sessionId: dest.sessionId });
      const next = { ...dest, chatId: issue.pendingChat, groupUuid: undefined, rootMessageId: undefined };
      const grouped = await ensureSessionGroup(next, sessionName(dest, dest.title));
      if (!grouped.rootMessageId || !grouped.chatId || grouped.chatId === dest.chatId)
        throw Error('Missing replacement');
      delete grouped.issue;
      replaceBinding(dest, grouped);
    }
    checks = undefined;
    await reconcileGroups();
    return status();
  }

  async function reconcileGroups() {
    if (!data.targets.length || stopped) return status();
    const active = [];
    for (let target of [...data.targets]) {
      if (stopped) return status();
      try {
        let name;
        if (
          scan &&
          (!target.chatId ||
            target.title === undefined ||
            !target.activityChecked ||
            (createTopic && !target.cockpitTopic?.rootMessageId))
        ) {
          const { title, cursor } = await scan({ platform: target.platform, sessionId: target.sessionId });
          target.lastActivity = cursor?.activity || target.lastActivity;
          target.activityChecked = true;
          save();
          name = sessionName(target, title);
          if (target.title === undefined) {
            target.title = shortTitle(title);
            save();
          }
        }
        const grouped = await ensureSessionGroup(target, name);
        if (stopped || !data.targets.includes(target)) continue;
        if (grouped !== target) {
          const targets = data.targets.map((t) => (t === target ? grouped : t));
          const pendingGroups = { ...data.pendingGroups };
          delete pendingGroups[key(target)];
          database.save({ ...data, targets, pendingGroups });
          Object.assign(data, { targets, pendingGroups });
          target = grouped;
        }
        active.push({ target, name });
      } catch (error) {
        reportIssue(target, failureKind(error));
        errors.add(key(target));
      }
    }
    if (active.length && !stopped) await ensureCockpitGroup();
    for (const { target, name } of active) {
      try {
        await ensureTopic(target, name);
      } catch (error) {
        reportIssue(data.cockpit, failureKind(error));
        errors.add(key(target));
      }
    }
    return status();
  }
  function destinationInfo(dest) {
    if (!dest?.chatId) return {};
    const issue = dest.issue;
    return {
      url: groupLink(dest.chatId),
      ...(issue
        ? {
            issue: {
              id: issue.id,
              detail: issue.detail,
              at: issue.at,
              rebuild: issue.rebuild,
              alertFailed: !!issue.alertFailed,
            },
          }
        : {}),
    };
  }
  function status() {
    const listener = listenerStatus();
    const broken = data.targets.some(
      (t) =>
        t.issue ||
        errors.has(key(t)) ||
        !t.chatId ||
        !t.rootMessageId ||
        !t.cockpitTopic?.rootMessageId ||
        t.cockpitTopic.chatId !== data.cockpit?.chatId
    );
    const runtime = runtimeMonitor.snapshot(data.targets, listener, broken || !!data.cockpit?.issue || stopped);
    if (awake) runtime.awake = awake.status();
    // Never let a startup snapshot overrule current listener or target evidence.
    const report = checks && {
      ...checks,
      items: checks.items.map((i) => {
        if (i.name === '消息监听') return require('./feishu-check').listenerCheck(listener.state);
        if (i.name === '睡眠可用性') return require('./feishu-check').sleepCheck(runtime, data.targets.length);
        return i;
      }),
    };
    return {
      configured: true,
      commands: queue.list(),
      checks: report,
      replies: credentials.replies,
      runtime,
      lastInbound: data.lastInbound || null,
      listener,
      cockpit: data.cockpit
        ? { ...destinationInfo(data.cockpit), chatId: data.cockpit.chatId, rootMessageId: data.cockpit.rootMessageId }
        : null,
      targets: data.targets.map((target) => {
        const { platform, sessionId, title, reply, groupType, chatId, rootMessageId, cockpitTopic, lastInbound } =
          target;
        return {
          ...destinationInfo(target),
          readiness: runtimeMonitor.targetStatus(target),
          lastActivity: target.lastActivity,
          handle: stableHandle({ platform, sessionId }),
          ...(title ? { title } : {}),
          ...(lastInbound ? { lastInbound } : {}),
          ...(cockpitTopic ? { cockpitTopic } : {}),
          platform,
          sessionId,
          reply,
          groupType: groupTypeOf(groupType),
          ...(chatId ? { chatId, rootMessageId } : {}),
          error: !!(target.issue || data.cockpit?.issue || errors.has(key(target))),
        };
      }),
    };
  }
  async function desktopReady({ platform, sessionId }) {
    if (!isDesktop(platform)) return true;
    try {
      return (await compose.capability({ platform, sessionId })).body?.supported === true;
    } catch {
      return false;
    }
  }
  async function follow({ platform, sessionId, mode, groupType }, candidateTitle) {
    if (
      !platforms.includes(platform) ||
      typeof sessionId !== 'string' ||
      !/^[\w-]{1,180}$/.test(sessionId) ||
      !['off', 'notify', 'reply'].includes(mode) ||
      (groupType != null && !groupTypes.includes(groupType))
    )
      throw new Error('invalid target');
    const old = data.targets.find((t) => key(t) === key({ platform, sessionId }));
    if (stopped) throw new Error('stopped');
    if (mode === 'off') {
      if (old) await unbindAndNotify(key(old));
      errors.delete(key({ platform, sessionId }));
      return status();
    }
    if (
      mode === 'reply' &&
      (!credentials.replies ||
        (platform === 'dsh' && !(await dshAvailable())) ||
        !(await desktopReady({ platform, sessionId })))
    )
      throw new Error('read only');
    if (!old && data.targets.length >= 30) throw new Error('limit');
    const reply = mode === 'reply';
    const { cursor, title } = await scan({ platform, sessionId });
    const identity = key({ platform, sessionId });
    const archived = !old ? data.detached[identity] : null;
    const reuse =
      archived &&
      archived.expires > clock() &&
      (!groupType || groupTypeOf(groupType) === groupTypeOf(archived.groupType))
        ? archived
        : null;
    const target = {
      ...old,
      platform,
      sessionId,
      reply,
      id: old?.id ?? randomUUID(),
      cursor: old?.cursor ?? cursor,
      lastActivity: cursor?.activity || old?.lastActivity,
      activityChecked: true,
      groupType: old ? groupTypeOf(old.groupType) : groupType || (reuse ? groupTypeOf(reuse.groupType) : 'group'),
      title: shortTitle(title || candidateTitle) || old?.title || reuse?.title || '',
    };
    const name = sessionName(target, title || candidateTitle);
    let grouped;
    try {
      grouped = await ensureSessionGroup(target, name, { reuse });
    } catch (error) {
      // The archived group was deleted while unbound; fall back to a new one.
      if (!reuse || failureKind(error) !== 'disbanded') throw error;
      grouped = await ensureSessionGroup(
        { ...target, chatId: undefined, rootMessageId: undefined, groupUuid: undefined, cockpitTopic: undefined },
        name
      );
    }
    if (stopped) throw new Error('stopped');
    await ensureCockpitGroup();
    if (reuse?.cockpitTopic?.rootMessageId && reuse.cockpitTopic.chatId === data.cockpit?.chatId)
      grouped.cockpitTopic = reuse.cockpitTopic;
    if (stopped || (data.cockpit?.chatId && grouped.chatId === data.cockpit.chatId)) throw new Error('Invalid binding');
    replaceBinding(old, grouped);
    errors.delete(key(target));
    try {
      await ensureTopic(grouped, name);
    } catch (error) {
      reportIssue(data.cockpit, failureKind(error));
      errors.add(key(target));
    }
    return status();
  }

  function candidateToken(candidate, owner, chatId, rootMessageId, readOnly, groupType = 'group') {
    const token = randomUUID().replaceAll('-', '').slice(0, 12);
    candidates.set(token, {
      readOnly,
      groupType: groupTypeOf(groupType),
      platform: candidate.platform,
      sessionId: candidate.sessionId,
      owner,
      chatId,
      rootMessageId,
      expires: clock() + 5 * 60 * 1000,
    });
    return token;
  }

  async function listCandidates(owner, chatId) {
    const rows = (await discover({ owner, chatId, limit: 10 }))
      .filter((candidate) => platforms.includes(candidate.platform) && typeof candidate.sessionId === 'string')
      .slice(0, 10);
    for (const [token, candidate] of candidates) {
      if (candidate.expires <= clock()) candidates.delete(token);
    }
    if (!rows.length) return '没有找到最近活跃、可绑定的会话。请先让 Agent 产生新活动后重试。';
    const hasDsh = rows.some((t) => t.platform === 'dsh') && (await dshAvailable());
    const ready = await Promise.all(rows.map(desktopReady));
    const choices = rows.map((candidate, index) => {
      const readOnly = !credentials.replies || !ready[index] || (candidate.platform === 'dsh' && !hasDsh);
      const token = candidateToken(candidate, owner, chatId, sendCard ? null : undefined, readOnly, 'group');
      const time = Date.parse(candidate.lastActivity);
      const activity = Number.isFinite(time)
        ? new Date(time).toLocaleString('zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
        : '';
      const title = shortTitle(candidate.title);
      const shortId = candidate.sessionId.slice(-8);
      const subject = title
        ? `${title} · ${platformNames[candidate.platform] || candidate.platform} · ${shortId}`
        : label(candidate);
      const line = [subject, activity, readOnly ? '仅通知' : ''].filter(Boolean).join(' · ');
      return { token, title: line, subject, activity, readOnly };
    });
    const lines = choices.map(({ token, title }) => `${token} · ${title}`);
    return {
      text: `可绑定会话（候选 5 分钟内有效）：\n${lines.join('\n')}\n\n发送 /adopt <候选编号> 完成绑定，默认普通群，编号后加 topic 创建话题群。`,
      candidates: choices,
    };
  }

  async function adopt(token, owner, chatId, rootMessageId, requestedGroupType) {
    const candidate = candidates.get(token);
    if (
      !candidate ||
      candidate.expires <= clock() ||
      candidate.owner !== owner ||
      candidate.chatId !== chatId ||
      candidate.rootMessageId !== rootMessageId
    ) {
      return '候选已过期或不属于当前私聊，请重新发送 /adopt 获取列表。';
    }
    candidates.delete(token);
    const identity = key(candidate);
    if (binding.has(identity)) return '正在绑定，请稍后查看 /sessions。';
    binding.add(identity);
    try {
      const current = () => data.targets.find((t) => key(t) === identity);
      const previous = current();
      const rows = await discover({ owner, chatId, limit: 10 });
      const verified = rows.find((t) => key(t) === identity);
      if (!verified || candidate.expires <= clock() || stopped || current() !== previous)
        return '候选已变化，请重新发送 /adopt。';
      const { platform, sessionId } = candidate;
      const groupType = groupTypes.includes(requestedGroupType) ? requestedGroupType : candidate.groupType;
      const archivedChatId = data.detached[identity]?.chatId;
      await serialize(async () => {
        if (stopped || current() !== previous || candidate.expires <= clock()) throw new Error('Binding changed');
        await follow({ platform, sessionId, mode: candidate.readOnly ? 'notify' : 'reply', groupType }, verified.title);
      });
      const target = current();
      if (!target) return '绑定已变化，请重新查看 /sessions。';
      const reused = target.chatId && target.chatId === archivedChatId;
      return [
        `已绑定：${displayName(target)}${target.reply ? '' : '（仅通知）'}`,
        `群类型：${groupTypeOf(target.groupType) === 'topic' ? '话题群' : '普通群'}`,
        `会话群：${reused ? '已复用 7 天内解绑的原群' : '已创建新群'}`,
        target.chatId ? `打开会话群：${groupLink(target.chatId)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    } finally {
      binding.delete(identity);
    }
  }

  async function receiveCardAction(event = {}) {
    const { operator, context, action } = event;
    if (event.app_id && event.app_id !== credentials.appId) return;
    const owner = operator?.open_id;
    const chatId = context?.open_chat_id ?? event.open_chat_id;
    const rootMessageId = context?.open_message_id ?? event.open_message_id;
    let value = action?.value || {};
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        value = {};
      }
    }
    if (stopped || !credentials.replies || owner !== credentials.owner || !chatId || !rootMessageId) return;
    if (['cancel', 'retry', 'unbind', 'repairGroup'].includes(value?.action)) {
      const card = management.get(rootMessageId);
      if (!card || card.chatId !== chatId || card.expires <= clock()) {
        if (!stopped) await send('操作卡已过期，请重新发送 /queue 或 /sessions。', hash(`${rootMessageId}:expired`));
        return;
      }
      if (value.action === 'repairGroup') {
        if (!card.repairs?.delete(value.issueId)) return;
        const text = await serialize(() => repairGroup(value.issueId))
          .then(() => '群通知已恢复。发送 /sessions 查看最新入口。')
          .catch(() => '未能确认恢复，可能是状态已变化。请发送 /sessions 查看最新状态。');
        await send(text, hash(`${rootMessageId}:repair:${value.issueId}`));
        return;
      }
      if (value.action !== 'unbind') {
        const expected = card.actions?.get(value.requestId);
        if (expected !== value.action) return;
        card.actions.delete(value.requestId);
        const item = queue.control(value.action, value.requestId, card.target);
        const text = item ? commandText(item) : '状态已变化，发送 /queue 查看最新状态。';
        const uuid = hash(`${rootMessageId}:${value.requestId}`);
        if (card.root && replyTo) await replyTo(card.root, text, uuid);
        else if (card.group) await sendToChat(chatId, text, uuid);
        else await send(text, uuid);
        return;
      }
      if (typeof value.platform !== 'string' || typeof value.sessionId !== 'string') return;
      const identity = key(value);
      const generation = card.bindings?.get(identity);
      if (!generation) return;
      card.bindings.delete(identity);
      const result = await serialize(() =>
        data.targets.some((t) => key(t) === identity && t.id === generation)
          ? unbindAndNotify(identity)
          : '绑定已变化，请重新发送 /sessions。'
      );
      const uuid = hash(`${rootMessageId}:unbind:${value.platform}:${value.sessionId}:${result}`);
      if (data.cockpit?.chatId === chatId && replyTo) await replyTo(rootMessageId, result, uuid);
      else await send(result, uuid);
      return;
    }
    if (value?.action !== 'adopt' || typeof value.token !== 'string') return;
    const result = await adopt(value.token, owner, chatId, rootMessageId, value.groupType).catch(async (error) => {
      if (error?.code === 99991672 || /private topic group/i.test(error?.message || '')) {
        let repair;
        if (typeof repairPermissions === 'function') {
          try {
            repair = await repairPermissions();
          } catch {
            /* fall through with actionable default below */
          }
        }
        if (repair?.ok) return '已自动补齐飞书权限并发布新版本。请重新发送 /adopt，选择同一会话继续。';
        if (
          repair?.reason === 'needs_login' ||
          repair?.reason === 'invalid_session' ||
          repair?.reason === 'missing_csrf'
        )
          return '需要网页登录后自动补齐权限：请在电脑终端运行 npm run feishu -- permissions，扫码一次，再重新发送 /adopt。';
        if (repair?.message) return `${repair.message} 可运行 npm run feishu -- permissions 重试。`;
        return '无法创建会话群：飞书应用缺少 im:chat:create 应用身份权限。请运行 npm run feishu -- permissions 自动申请并发布，或者到飞书开发者后台开通。';
      }
      return '绑定未完成。请检查会话是否可用、机器人建群权限及网络，再发送 /adopt。';
    });
    if (!stopped) await send(result, hash(`${rootMessageId}:${value.token}:${result}`));
  }

  function findBinding(handle) {
    const rawHandle = String(handle || '').trim();
    // Accept both `/unbind <handle>` and a pasted row from `/sessions`, such
    // as `fixture-row · codex · fixture-session · 可回复`.
    const pastedRow = /^(?<handle>[a-f0-9]{8,})(?:\s+·|\s*$)/i.exec(rawHandle);
    const normalizedHandle = pastedRow?.groups?.handle || rawHandle;
    const matches = data.targets.filter(
      (t) =>
        t.id === normalizedHandle ||
        (normalizedHandle.length === 8 && t.id.startsWith(normalizedHandle)) ||
        key(t) === normalizedHandle ||
        t.sessionId === normalizedHandle
    );
    if (matches.length !== 1) return { message: '没有找到唯一绑定。打开 /sessions 卡片查看当前会话。' };
    const target = matches[0];
    archiveDetached(target);
    replaceBinding(target, null);
    return { target, message: `已解除绑定：${displayName(target)}` };
  }

  async function unbindAndNotify(handle) {
    const result = findBinding(handle);
    if (!result.target) return result.message;
    const target = result.target;
    const notice = target.issue?.rebuild
      ? `${result.message}\n独立群已解散，驾驶舱话题已停止跟踪。`
      : `${result.message}\n本群和驾驶舱话题已停止接收该 session 的续聊消息。群聊保留，7 天内重新绑定将复用本群。`;
    const destinations = [
      ['session', !target.issue && target.chatId, target.rootMessageId],
      ['cockpit', !data.cockpit?.issue && target.cockpitTopic?.chatId, target.cockpitTopic?.rootMessageId],
    ].filter(([, chatId, rootMessageId]) => chatId && rootMessageId);
    const seen = new Set();
    let failures = 0;
    for (const [slot, chatId, rootMessageId] of destinations) {
      const identity = `${chatId}:${rootMessageId}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      try {
        const uuid = hash(`unbind:${target.id}:${slot}`);
        if (slot === 'session' && target.groupType === 'group' && sendToChat) await sendToChat(chatId, notice, uuid);
        else if (replyTo) await replyTo(rootMessageId, notice, uuid);
        else if (sendToChat) await sendToChat(chatId, notice, uuid);
      } catch {
        failures += 1;
      }
    }
    return failures ? `${result.message}\n部分群聊通知发送失败，请查看 AgentXRay 状态。` : result.message;
  }
  async function tick() {
    if (running || stopped) return;
    running = true;
    const drains = [];
    try {
      queue.sweep();
      sweepDetached();
      for (const t of data.targets) {
        if (stopped) return;
        let command,
          receipts,
          scanned = false;

        try {
          const { cursor, notice, evidence } = await scan({ platform: t.platform, sessionId: t.sessionId }, t.cursor);
          if (stopped || !data.targets.includes(t)) continue;
          scanned = true;
          runtimeMonitor.observe(t, true);
          if (cursor?.activity && cursor.activity !== t.lastActivity) t.lastActivity = cursor.activity;
          command = queue.observe(t, evidence, notice);
          if (notice) {
            const text = safeText(notice.text);
            const eventKey = hash(JSON.stringify([t.id, t.cursor, notice]));
            if (!Object.hasOwn(data.deliveries, eventKey)) {
              data.deliveries[eventKey] = {};
              const deliveryKeys = Object.keys(data.deliveries);
              while (deliveryKeys.length > 1000) {
                delete data.deliveries[deliveryKeys.shift()];
              }
            }
            const delivery = data.deliveries[eventKey];
            receipts = delivery;
            const deliverOnce = async (slot, action) => {
              if (delivery[slot]) return delivery[slot];
              if (stopped || !data.targets.includes(t)) throw new Error('Binding changed');
              const id = await action();
              if (!id) throw new Error('Missing receipt');
              delivery[slot] = id;
              save();
              return id;
            };
            const cockpit = data.cockpit;
            const deliverGroup = async (dest, slot, action) => {
              if (dest.issue) return;
              try {
                return await deliverOnce(slot, action);
              } catch (error) {
                const kind = failureKind(error);
                if (!kind) throw error;
                reportIssue(dest, kind);
              }
            };
            const id =
              t.chatId && sendToChat
                ? await deliverGroup(t, 'session', () =>
                    t.groupType !== 'group' && replyTo && t.rootMessageId
                      ? replyTo(t.rootMessageId, text, hash(`${eventKey}:session`))
                      : sendToChat(t.chatId, text, hash(`${eventKey}:session`))
                  )
                : await deliverOnce('dm', () => send(text, hash(`${eventKey}:dm`)));
            if (createTopic && cockpit && t.chatId && !cockpit.issue) {
              if (!t.cockpitTopic || t.cockpitTopic.chatId !== cockpit.chatId || !replyTo)
                throw new Error('Missing topic');
              const summary = cockpitPreview(text, notice.status === 'waiting');
              const state = { waiting: '待确认', failed: '执行异常', completed: '已完成' }[notice.status] || '新结果';
              const link = t.issue ? '会话群异常，请私聊 /sessions' : `[打开会话群](${groupLink(t.chatId)})`;
              const body = [`**${state}** · ${label(t)}`, summary, link].filter(Boolean).join('\n');
              await deliverGroup(cockpit, 'cockpit', () =>
                replyTo(t.cockpitTopic.rootMessageId, body, hash(`${eventKey}:cockpit`))
              );
            }
            if (!data.targets.includes(t)) continue;
            queue.delivery(command, delivery, true, notice.status === 'failed', !!(t.issue || cockpit?.issue));
            if (t.reply && id)
              data.links = [...data.links.slice(-199), { id, target: t.id, expires: clock() + 86400000 }];
          }
          if (notice || JSON.stringify(t.cursor) !== JSON.stringify(cursor)) {
            t.cursor = cursor;
            save();
          }
          if (!createTopic || t.cockpitTopic) errors.delete(key(t));
          if (!cursor?.pending) drains.push(queue.drain(t).catch(() => errors.add(key(t))));
        } catch {
          if (!scanned) runtimeMonitor.observe(t, false);
          if (receipts) queue.delivery(command, receipts, false);
          errors.add(key(t));
        }
      }
    } finally {
      running = false;
    }
    await Promise.all(drains);
  }
  async function receive({ sender, message, app_id: appId } = {}) {
    if (
      stopped ||
      !credentials.replies ||
      (appId && appId !== credentials.appId) ||
      sender?.sender_type !== 'user' ||
      sender.sender_id?.open_id !== credentials.owner ||
      !message
    )
      return;
    const id = message.message_id;
    const age = clock() - Number(message.create_time);
    if (
      typeof id !== 'string' ||
      !id ||
      !Number.isFinite(age) ||
      age > 300000 ||
      age < -60000 ||
      data.seen.includes(id)
    )
      return;
    const chatId = message.chat_id;
    const dm = message.chat_type === 'p2p';
    const group = ['group', 'topic', 'thread'].includes(message.chat_type);
    const groupTarget = group && chatId && data.targets.find((t) => t.chatId === chatId);
    const cockpit = group && chatId && data.cockpit?.chatId === chatId;
    if (!dm && !groupTarget && !cockpit) return;
    if (groupTarget && cockpit) return;
    if (dm && chatId && (data.cockpit?.chatId === chatId || data.targets.some((t) => t.chatId === chatId))) return;
    const route = dm ? 'direct-message' : cockpit ? 'cockpit' : 'session-group';
    const requestId = `feishu-${hash(id)}`;
    const at = new Date(clock()).toISOString();
    const inbound = {
      at,
      route,
      requestId,
      chatType: message.chat_type,
      messageType: message.message_type || 'unknown',
      status: 'received',
    };
    const mark = (status, target) => {
      inbound.status = status;
      if (target && data.targets.includes(target)) {
        inbound.target = key(target);
        if (!target.lastInbound || target.lastInbound.at <= at) target.lastInbound = inbound;
      }
      save();
    };
    data.seen = [...data.seen.slice(-999), id];
    data.lastInbound = inbound;
    save();
    const answer = async (body, plain = false) => {
      const uuid = hash(`${id}:result`);
      try {
        const receipt = dm
          ? await send(body, uuid, plain)
          : replyTo && groupTarget?.groupType !== 'group'
            ? await replyTo(message.root_id || id, body, uuid)
            : await sendToChat(chatId, body, uuid);
        if (!receipt) throw new Error('Missing Feishu response');
        inbound.receipt = 'sent';
        return receipt;
      } catch (error) {
        inbound.receipt = 'failed';
        throw error;
      } finally {
        save();
      }
    };
    const reject = (body, target) => {
      mark('rejected', target);
      return answer(body);
    };
    const snapshot = [...data.targets];
    const text = await inboundText(message, botIdentity);
    if (stopped) return;
    if (!text) return reject('请发送纯文本指令，仅可 @当前机器人。');
    function remember(receipt, context) {
      if (!receipt) throw new Error('Missing management receipt');
      management.set(receipt, { chatId, expires: clock() + 5 * 60000, ...context });
      if (management.size > 100) management.delete(management.keys().next().value);
      inbound.receipt = 'sent';
      save();
    }
    if (text === '/help') {
      mark('checked');
      return answer(
        '私聊 /adopt 绑定会话，/sessions 管理绑定，/unbind 解绑，/check 检查配置。\n/status 查看状态，/queue 管理指令，/history 查看最近指令，/send <编号> <指令> 定向续聊。'
      );
    }
    if (text === '/check' && dm) {
      mark('checked');
      const report = await check();
      return answer(
        [
          '## 配置自检',
          ...report.checks.items.map(
            (i) => `${i.state === 'ok' ? '✅' : i.state === 'error' ? '❌' : '⚠️'} ${i.name} · ${i.detail}`
          ),
        ].join('\n')
      );
    }
    const action = /^\/(cancel|retry)\s+([\w-]+)$/.exec(text);
    if (action || ['/queue', '/history', '/status'].includes(text)) {
      const global = dm || (cockpit && !message.root_id && !message.parent_id && !message.thread_id);
      const scoped = global
        ? undefined
        : resolveCommand({ targets: snapshot, links: data.links, clock, message, text: 'status', groupTarget, cockpit })
            .target;
      if (!global && (!scoped || !data.targets.includes(scoped))) return reject('无法定位此话题，请私聊发送 /queue。');
      mark('checked', scoped);
      if (action) {
        const item = queue.control(action[1], action[2], scoped);
        return answer(item ? commandText(item) : '未找到可操作的指令，请发送 /queue 查看最新状态。');
      }
      const items = queue.list(scoped);
      if (text === '/status') {
        const summary = scoped
          ? `${displayName(scoped)} · ${scoped.reply ? '允许回复' : '仅通知'} · ${scoped.issue?.detail || data.cockpit?.issue?.detail || (errors.has(key(scoped)) ? '检查或投递失败' : '已绑定')}`
          : `已绑定 ${data.targets.length} 个会话 · 监听 ${listenerStatus().state} · ${status().runtime.detail}`;
        return answer(
          [
            summary,
            scoped
              ? runtimeMonitor.targetStatus(scoped).detail
              : require('./feishu-check').sleepCheck(status().runtime, data.targets.length).detail,
            ...items.slice(0, 3).map(commandText),
            '发送 /queue 管理指令，私聊 /check 检查配置。',
          ].join('\n\n')
        );
      }
      if (!items.length) return answer('暂无指令。私聊 /adopt 绑定后，在会话群发送消息。');
      const shown = items.slice(0, 20);
      const root = group && groupTarget?.groupType !== 'group' ? message.root_id || id : undefined;
      if (sendCard && chatId) {
        try {
          const receipt = await sendCard(chatId, commandCard(shown), hash(`${id}:queue`), root);
          remember(receipt, {
            root,
            group,
            target: scoped,
            actions: new Map(shown.map((i) => [i.requestId, i.position ? 'cancel' : i.canRetry ? 'retry' : null])),
          });
          return;
        } catch {
          /* Text commands remain available. */
        }
      }
      return answer(shown.map(commandText).join('\n\n'), true);
    }
    const listMatch = /^\/sessions(?:\s+([1-9]\d?))?$/.exec(text);
    if (listMatch && (dm || cockpit)) {
      mark('listed');
      const view = status();
      const pages = Math.max(1, Math.ceil(view.targets.length / 8));
      const page = Math.min(Number(listMatch[1] || 1), pages);
      const rows = view.targets
        .sort((a, b) => Number(b.error) - Number(a.error) || (b.lastActivity || '').localeCompare(a.lastActivity || ''))
        .slice((page - 1) * 8, page * 8);
      if (sendCard && (rows.length || view.cockpit?.issue)) {
        try {
          const bindings = new Map(
            data.targets.filter((t) => rows.some((row) => key(row) === key(t))).map((t) => [key(t), t.id])
          );
          const repairs = new Set([view.cockpit, ...rows].map((t) => t?.issue?.id).filter(Boolean));
          const receipt = await sendCard(
            chatId,
            sessionsCard(rows, view.cockpit, platformNames, page, pages, clock()),
            hash(`${id}:sessions-card`),
            cockpit ? message.root_id || id : undefined
          );
          remember(receipt, { bindings, repairs });
          return;
        } catch {
          // Text fallback retains working links and recovery instructions.
        }
      }
      return answer(
        [
          view.cockpit?.issue?.detail,
          ...rows.map((t) =>
            [displayName(t), t.reply ? '可回复' : '仅通知', t.issue?.detail || t.url].filter(Boolean).join(' · ')
          ),
          page < pages && `下一页 /sessions ${page + 1}`,
          (rows.some((t) => t.issue) || view.cockpit?.issue) && '请在本机设置中修复。',
        ]
          .filter(Boolean)
          .join('\n') || '尚未关注会话，私聊发送 /adopt 开始绑定。',
        true
      );
    }
    if (!dm) {
      // Management commands typed in the wrong context used to fall through as
      // candidate instructions. Give the exact destination instead.
      const guidance = /^\/adopt\b/.test(text)
        ? '绑定会话请在机器人私聊发送 /adopt。'
        : /^\/unbind\b/.test(text)
          ? '解绑请在机器人私聊发送 /unbind，或使用 /sessions 卡片的解绑按钮。'
          : /^\/sessions\b/.test(text)
            ? '绑定列表请在机器人私聊或驾驶舱发送 /sessions。'
            : /^\/check\b/.test(text)
              ? '配置自检请在机器人私聊发送 /check。'
              : null;
      if (guidance) return reject(guidance);
    }
    if (!dm || !/^\/(adopt|unbind)(?: |$)/.test(text)) {
      const { target, prompt } = resolveCommand({
        targets: snapshot,
        links: data.links,
        clock,
        message,
        text,
        groupTarget,
        cockpit,
      });
      if (!target || !prompt)
        return reject(
          '无法唯一定位目标，请在对应会话话题回复，或私聊发送 /sessions 后使用 /send <session ID> <指令>。'
        );
      if (!target.reply) return reject(`${displayName(target)} 当前仅通知，请在 AgentXRay 设置中开启回复。`, target);
      if (!data.targets.includes(target) || clock() - Number(message.create_time) > 300000)
        return reject('绑定已变化或消息已过期，本次未提交。');
      mark('received', target);
      // Acknowledge the user's message (never the topic root) independently
      // of native delivery. A failed reaction must not trigger a second send.
      if (react) {
        void Promise.resolve()
          .then(() => react(id))
          .catch(() => console.warn('[Feishu] 添加表情失败，请检查表情回复权限。'));
      }
      const { item, result, duplicate } = await queue.submit(target, inbound, prompt);
      if (duplicate || stopped || !data.targets.includes(target)) return;
      if (item.status === 'queued') {
        if (sendCard && chatId) {
          try {
            const root = group && groupTarget?.groupType !== 'group' ? message.root_id || id : undefined;
            const receipt = await sendCard(chatId, commandStatusCard(item), hash(`${id}:queue-status`), root);
            queue.attachStatusMessage(item.requestId, receipt);
          } catch {
            await answer(`会话忙，已排队 · 第 ${item.position} 位，30 分钟内自动提交。\n发送 /queue 查看或取消。`);
          }
        } else {
          await answer(`会话忙，已排队 · 第 ${item.position} 位，30 分钟内自动提交。\n发送 /queue 查看或取消。`);
        }
      } else if (['failed', 'rejected', 'unknown', 'expired'].includes(item.status)) {
        await answer(commandText(item));
      }
      return result;
    }
    if (text.trim() === '/adopt' || text.trim() === '/adopt text') {
      if (!message.chat_id) return answer('请在机器人私聊中重新发送 /adopt。');
      const result = await listCandidates(sender.sender_id.open_id, chatId).catch(
        () => '无法读取本机会话，请稍后再试。'
      );
      if (typeof result === 'string') return answer(result);
      if (typeof sendCard === 'function' && text.trim() === '/adopt') {
        try {
          const rootMessageId = await sendCard(
            chatId,
            {
              schema: '2.0',
              config: { width_mode: 'default', enable_forward: false },
              header: {
                template: 'blue',
                title: { tag: 'plain_text', content: '选择要绑定的 Agent 会话' },
                subtitle: { tag: 'plain_text', content: '按最近活跃时间排序 · 5 分钟内有效' },
              },
              body: {
                elements: [
                  {
                    tag: 'markdown',
                    content:
                      '**普通群**：群内所有消息都进入会话，适合单会话高频操作\n**话题群**：按话题隔离、互不打断，适合一个群管理多个会话',
                  },
                  ...result.candidates.map((candidate) => ({
                    tag: 'column_set',
                    flex_mode: 'stretch',
                    columns: [
                      {
                        tag: 'column',
                        width: 'weighted',
                        weight: 3,
                        elements: [
                          {
                            tag: 'markdown',
                            content: `**${candidate.subject}**\n${[candidate.activity, candidate.readOnly ? '仅通知' : ''].filter(Boolean).join(' · ')}`,
                          },
                        ],
                      },
                      ...[
                        ['group', '普通群'],
                        ['topic', '话题群'],
                      ].map(([groupType, optionLabel]) => ({
                        tag: 'column',
                        width: 'weighted',
                        weight: 1,
                        elements: [
                          {
                            tag: 'button',
                            text: { tag: 'plain_text', content: optionLabel },
                            width: 'fill',
                            type: groupType === 'group' ? 'primary_filled' : 'default',
                            confirm: {
                              title: { tag: 'plain_text', content: `绑定 ${candidate.title} 为${optionLabel}？` },
                              text: {
                                tag: 'plain_text',
                                content: candidate.readOnly
                                  ? '仅接收新通知，不向会话发送消息。'
                                  : `将创建${optionLabel}，你可以在群内继续发送指令。`,
                              },
                            },
                            behaviors: [
                              { type: 'callback', value: { action: 'adopt', token: candidate.token, groupType } },
                            ],
                          },
                        ],
                      })),
                    ],
                  })),
                ],
              },
            },
            hash(`card:${id}`)
          );
          if (!rootMessageId) throw new Error('Missing card receipt');
          for (const candidate of result.candidates) {
            const pending = candidates.get(candidate.token);
            if (pending) pending.rootMessageId = rootMessageId;
          }
          return;
        } catch {
          /* Fall back to owner-only text selection below. */
        }
      }
      for (const item of result.candidates) {
        const pending = candidates.get(item.token);
        if (pending) pending.rootMessageId = undefined;
      }
      return answer(result.text, true);
    }
    if (text.trim().startsWith('/adopt ')) {
      const [, token, requestedGroupType] = text.trim().split(/\s+/);
      return answer(await adopt(token, sender.sender_id.open_id, chatId, undefined, requestedGroupType));
    }
    if (!text.startsWith('/unbind '))
      return answer('请发送 /unbind <platform>:<session ID>，或打开 /sessions 卡片操作。');
    return answer(await serialize(() => unbindAndNotify(text.slice(8).trim())));
  }
  return {
    status,
    check,
    pulse() {
      const gap = runtimeMonitor.pulse(listenerStatus().state);
      if (!gap) void runtimeMonitor.refresh(data.targets);
      return gap;
    },
    async keepAwake(minutes) {
      if (!awake || stopped || normalizedRuntimeMode !== 'local' || (minutes && !data.targets.length))
        throw Error('Unavailable');
      await awake.set(minutes);
      return status();
    },
    control(action, requestId) {
      if (!queue.control(action, requestId)) throw new Error('Command changed');
      return status();
    },
    follow: (input) => serialize(() => follow(input)),
    tick,
    receive,
    receiveCardAction,
    receiveGroupEvent,
    repairGroup: (id) => serialize(() => repairGroup(id)),
    reconcileGroups: () => serialize(reconcileGroups),
    stop: () => {
      stopped = true;
      awake?.stop();
    },
  };
}

module.exports = { store, createBridge, safeText, sessionName };
