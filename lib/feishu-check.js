const { stat } = require('node:fs/promises');
const {
  getConsoleClient,
  extractEventState,
  extractCallbackState,
  REQUIRED_SCOPES,
  GROUP_MESSAGE_SCOPE,
} = require('./feishu-permissions');
const { codexAppServerAvailable } = require('./codex-app-server');
const { nativeExecutableAvailable } = require('./session-compose');
const { registeredSocket } = require('./claude-inbox');
const { createDshClient } = require('./dsh-session');

const scopeLabels = ['发送消息', '表情回执', '接收私聊', '群内 @机器人', '创建群聊', '普通群消息'];
const item = (name, state, detail) => ({ name, state, detail });
const unknown = (name) => item(name, 'unknown', '无法核验，请在飞书开发者后台检查已发布版本。');

async function consoleChecks(credentials, getClient) {
  const { appId, brand } = credentials;
  const names = ['应用权限', '消息事件', '卡片回调'];
  let client;
  try {
    client = await getClient({ appId, brand: brand || 'feishu', signal: AbortSignal.timeout(6000) });
  } catch {
    return names.map(unknown);
  }
  // Only read configuration. The scope catalogue contains ungranted scopes as well.
  const [scope, event, callback] = await Promise.all([
    client.api(`/developers/v1/scope/all/${appId}`, {}).catch(() => null),
    client.api(`/developers/v1/event/${appId}`, { needEventDetail: true }).catch(() => null),
    client.api(`/developers/v1/callback/${appId}`, {}).catch(() => null),
  ]);
  const scopes = scope?.data?.scopes;
  const permissions = [...REQUIRED_SCOPES, GROUP_MESSAGE_SCOPE].map((name, i) => {
    const status = Array.isArray(scopes) ? scopes.find((s) => s.name === name)?.scopeType2ScopeStatus?.[2] : undefined;
    const title = scopeLabels[i] || name;
    if (status === 5) return item(title, 'ok', '后台显示已开通');
    if (status !== 0) return unknown(title);
    if (name === GROUP_MESSAGE_SCOPE) return item(title, 'warning', '未开通时请在群里 @机器人。');
    return item(title, name.includes('reactions') ? 'warning' : 'error', `请核对并发布 ${name}`);
  });
  const e = extractEventState(event);
  const c = extractCallbackState(callback);
  function subscription(name, mode, ids, expected) {
    if (mode === undefined) return unknown(name);
    return mode === 4 && ids.includes(expected)
      ? item(name, 'ok', '已配置长连接订阅')
      : item(name, 'error', `请用长连接订阅 ${expected} 并发布`);
  }
  const missing = Object.keys(require('./feishu-groups').groupEvents).filter((id) => !e.appEvents.includes(id));
  const has = (name) => scopes?.some((s) => s.name === name && s.scopeType2ScopeStatus?.[2] === 5);
  const granted =
    has('im:chat') || has('im:chat:readonly') || (has('im:chat:read') && has('im:chat.members:bot_access'));
  return [
    ...permissions,
    e.eventMode === undefined
      ? unknown('群变更提醒')
      : missing.length || e.eventMode !== 4
        ? item('群变更提醒', 'warning', `未完整订阅，可能要等下次投递才发现异常。请检查长连接 ${missing.join('、')}`)
        : !granted
          ? item('群变更提醒', 'warning', '请核对查看群信息和机器人进出群事件权限是否已发布。')
          : item('群变更提醒', 'ok', '已订阅群解散和机器人移出事件'),
    subscription(names[1], e.eventMode, e.appEvents, 'im.message.receive_v1'),
    subscription(names[2], c.callbackMode, c.callbacks, 'card.action.trigger'),
  ];
}

function listenerCheck(state) {
  if (state === 'connected') return item('消息监听', 'ok', '已连接');
  if (['connecting', 'reconnecting'].includes(state))
    return item('消息监听', 'warning', '正在连接，连接状态会自动更新。');
  return item('消息监听', 'error', '请检查网络和应用订阅，重启服务后复查。');
}

function sleepCheck(runtime, count) {
  const detail = runtime?.detail || '未获得节点心跳，请检查服务。';
  const awake = runtime?.awake?.until
    ? ` 防止空闲睡眠至 ${new Date(runtime.awake.until).toLocaleString('zh-CN')}，合盖或手动睡眠仍会暂停。`
    : '';
  return item(
    '睡眠可用性',
    runtime?.sleepSafe ? 'ok' : 'warning',
    `${detail} 已确认在线 ${runtime?.online || 0}/${count}。${awake}`
  );
}

async function checkFeishu(
  status,
  {
    credentials,
    botIdentity,
    getClient = getConsoleClient,
    codex = codexAppServerAvailable,
    claude = () => nativeExecutableAvailable('claude-code'),
    dsh = createDshClient().available,
    workbuddy = require('./workbuddy-session').workbuddy.available,
    doubao = require('./doubao-session').doubao.available,
    socket = registeredSocket,
  } = {}
) {
  const items = [];
  const result = () => ({ at: new Date().toISOString(), items });
  if (!credentials) {
    items.push(item('飞书应用', 'error', '运行 npm run feishu -- setup --replies 扫码，然后重启服务并复查。'));
    return result();
  }
  const probe = async (fn) => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 6500);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const [bot, config, hasCodex, hasClaude, hasDsh, hasWorkbuddy, hasDoubao] = await Promise.all([
    probe(botIdentity),
    consoleChecks(credentials, getClient),
    probe(codex),
    probe(claude),
    probe(dsh),
    probe(workbuddy),
    probe(doubao),
  ]);
  items.push(
    bot
      ? item('机器人身份', 'ok', '飞书已返回机器人身份')
      : item('机器人身份', 'unknown', '请检查网络、凭证和机器人能力。')
  );
  if (!credentials.replies)
    items.push(item('续聊开关', 'warning', '当前仅通知。运行 npm run feishu -- setup --replies 并重启。'));
  else items.push(listenerCheck(status.listener?.state));
  items.push(...config);
  for (const [id, name, ready, yes, no] of [
    ['codex', 'Codex', hasCodex, '检测到本机控制通道', '请打开 Codex 桌面应用。'],
    ['claude-code', 'Claude Code', hasClaude, '本机命令可用', '请检查 Claude Code 安装和服务执行路径。'],
    [
      'workbuddy',
      'WorkBuddy',
      hasWorkbuddy,
      '本机扩展已连接',
      '当前仅支持通知。请在 WorkBuddy 中继续对话。连接器可让 WorkBuddy 调用 AgentXRay，无法单独开启飞书续聊。',
    ],
    [
      'doubao',
      '豆包工作',
      hasDoubao,
      '豆包 CLI 已登录，绑定时核对原会话',
      '桌面通知无需扫码。续聊需单独登录豆包 CLI 并能读取原会话。',
    ],
    ['dsh', 'DSH', hasDsh, '本机插件认证通过', '请打开 DSH 并启用 AgentXRay 桥接插件。'],
  ]) {
    const required = status.targets.some((t) => t.platform === id && t.reply);
    items.push(item(name, ready ? 'ok' : required ? 'error' : 'warning', ready ? yes : no));
  }
  for (const target of status.targets.filter((t) => t.platform === 'claude-code' && t.reply)) {
    const file = socket(target.sessionId);
    const ready =
      file &&
      (await stat(file)
        .then((s) => s.isSocket())
        .catch(() => false));
    items.push(
      item(
        `Claude · ${target.sessionId.slice(-8)}`,
        ready ? 'ok' : 'warning',
        ready
          ? '已登记本机收件通道，实际接收待指令验证'
          : '收件通道未登记。运行中会话请重启，命令行恢复可能无法接入原窗口。'
      )
    );
  }
  const broken = status.targets.filter((t) => t.error || !t.chatId || !t.cockpitTopic).length;
  items.push(
    broken
      ? item('会话绑定', 'warning', `${broken} 个会话需核对群和驾驶舱话题。`)
      : status.targets.length
        ? item('会话绑定', 'ok', `本机已登记 ${status.targets.length} 个会话及对应话题`)
        : item('首次绑定', 'warning', '私聊发送 /adopt 或在设置中绑定一个会话。')
  );
  items.push(sleepCheck(status.runtime, status.targets.length));
  return result();
}

module.exports = { checkFeishu, listenerCheck, sleepCheck };
