const { replyCard } = require('./feishu-card');
const { installClaudeInboxHooks } = require('./claude-inbox');
const { createBridge, store } = require('./feishu');
const { readLifecycleSnapshot, isSessionVisible, lifecycleFor } = require('./session-lifecycle');
const { createAwake, inspectAgents, supervise } = require('./feishu-runtime');
const { repairFeishu } = require('./feishu-permissions');

function transport(credentials, sdk = require('@larksuiteoapi/node-sdk')) {
  const { appId, appSecret, owner, brand } = credentials;
  if (!/^ou_[\w-]+$/.test(owner) || !appId || !appSecret) throw new Error('Invalid Feishu configuration');
  const options = {
    appId,
    appSecret,
    domain: brand === 'lark' ? sdk.Domain?.Lark : sdk.Domain?.Feishu,
    loggerLevel: sdk.LoggerLevel.fatal,
  };
  const client = new sdk.Client(options);
  function feishuError(message, result) {
    const error = new Error(message);
    if (result?.code != null) error.code = result.code;
    if (result?.msg) error.feishuMessage = result.msg;
    return error;
  }
  let listenerState = { state: 'disabled' };
  let connection;
  let identity;
  async function botIdentity(refresh = false) {
    if (refresh) identity = null;
    identity ??= client
      .request({ method: 'GET', url: '/open-apis/bot/v3/info' })
      .then((r) => {
        if (!r.bot?.open_id) throw new Error('Unknown bot');
        return r.bot.open_id;
      })
      .catch(() => {
        identity = null;
        return null;
      });
    return identity;
  }
  // A timeout or missing receipt may mean the card was delivered. Retry as
  // text only on an explicit content rejection, retaining the destination UUID.
  async function deliver(text, send, plain = false) {
    const fallback = () => send({ msg_type: 'text', content: JSON.stringify({ text }) });
    if (plain) return fallback();
    const content = JSON.stringify(replyCard(text));
    if (Buffer.byteLength(content) > 30000) return fallback();
    const rejected = (result) => !result?.data?.message_id && [230099, 230025].includes(result?.code);
    let result;
    try {
      result = await send({ msg_type: 'interactive', content });
    } catch (error) {
      if (rejected(error.response?.data)) return fallback();
      throw error;
    }
    return rejected(result) ? fallback() : result;
  }
  async function createTopic(chatId, text, uuid) {
    const result = await deliver(text, (body) =>
      client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, ...body, uuid },
      })
    );
    if (result.code || !result.data?.message_id) throw feishuError('Feishu group delivery failed', result);
    if (result.data.chat_id && result.data.chat_id !== chatId) throw feishuError('Chat mismatch', result);
    return { rootMessageId: result.data.message_id, threadId: result.data.thread_id };
  }
  async function sendToChat(chatId, text, uuid) {
    return (await createTopic(chatId, text, uuid)).rootMessageId;
  }
  async function react(messageId) {
    const result = await client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: 'OK' } },
    });
    if (result.code || !result.data?.reaction_id) throw new Error('Feishu reaction failed');
  }
  async function replyTo(messageId, text, uuid) {
    const result = await deliver(text, (body) =>
      client.im.message.reply({
        path: { message_id: messageId },
        data: { ...body, reply_in_thread: true, uuid },
      })
    );
    if (result.code || !result.data?.message_id) throw feishuError('Feishu thread delivery failed', result);
    return result.data.message_id;
  }
  async function sendCard(chatId, card, uuid, root) {
    const result = root
      ? await client.im.message.reply({
          path: { message_id: root },
          data: { msg_type: 'interactive', content: JSON.stringify(card), uuid, reply_in_thread: true },
        })
      : await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card), uuid },
        });
    if (result.code || !result.data?.message_id) throw new Error('Feishu card delivery failed');
    return result.data.message_id;
  }
  async function updateCard(messageId, card) {
    const patch = client.im.message?.patch || client.im.v1?.message?.patch;
    if (typeof patch !== 'function') throw new Error('Feishu card update is unavailable');
    const owner = client.im.message?.patch ? client.im.message : client.im.v1.message;
    const result = await patch.call(owner, {
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    // PATCH acknowledges the existing card with { code: 0, data: {} }.
    if (result?.code !== 0 || (result.data?.message_id && result.data.message_id !== messageId))
      throw feishuError('Feishu card update failed', result);
    return messageId;
  }
  async function createTopicGroup(name, uuid, groupType = 'group') {
    const result = await client.im.v1.chat.create({
      params: { user_id_type: 'open_id', uuid },
      data: {
        name,
        chat_mode: 'group',
        group_message_type: groupType === 'group' ? 'chat' : 'thread',
        chat_type: 'private',
        external: false,
        user_id_list: [owner],
      },
    });
    const chatId = result.data?.chat_id;
    if (
      result.code ||
      !chatId ||
      result.data?.invalid_user_id_list?.length ||
      result.data.chat_type === 'public' ||
      result.data.external
    ) {
      const error = new Error('Feishu private topic group creation failed');
      error.code = result.code;
      error.feishuMessage = result.msg;
      throw error;
    }
    return { chatId };
  }
  return {
    async send(text, uuid, plain = false) {
      const result = await deliver(
        text,
        (body) =>
          client.im.message.create({
            params: { receive_id_type: 'open_id' },
            data: { receive_id: owner, ...body, uuid },
          }),
        plain
      );
      if (result.code || !result.data?.message_id) throw feishuError('Feishu delivery failed', result);
      return result.data.message_id;
    },
    sendToChat,
    createTopic,
    replyTo,
    react,
    botIdentity,
    sendCard,
    updateCard,
    createTopicGroup,
    createCockpitGroup: (uuid) => createTopicGroup('AgentXRay · 驾驶舱', uuid, 'topic'),
    listenerStatus: () => {
      const state = connection?.getConnectionStatus?.().state;
      return state && !['stopped', 'error'].includes(listenerState.state)
        ? { ...listenerState, state }
        : { ...listenerState };
    },
    listen(receive, receiveCardAction, receiveGroupEvent) {
      listenerState = { state: 'connecting', startedAt: new Date().toISOString() };
      const ws = new sdk.WSClient({ ...options, handshakeTimeoutMs: 15000 });
      connection = ws;
      const eventDispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.fatal }).register({
        ...Object.fromEntries(
          Object.keys(require('./feishu-groups').groupEvents).map((type) => [
            type,
            async (event) => {
              if (connection !== ws) return;
              try {
                await receiveGroupEvent?.(type, event);
              } catch {
                console.warn('[Feishu] 群变更处理失败，请检查绑定。');
              }
            },
          ])
        ),
        'im.message.receive_v1': async (event) => {
          if (connection !== ws) return;
          try {
            await receive(event);
          } catch {
            console.warn('[Feishu] 入站处理或回执投递失败，请检查设置。');
          }
        },
        'card.action.trigger': async (event) => {
          if (connection !== ws) return {};
          // Acknowledge the webhook immediately; adoption work continues in the background.
          Promise.resolve(receiveCardAction?.(event)).catch(() =>
            console.warn('[Feishu] 无法处理卡片操作，请在本机检查。')
          );
          return {};
        },
      });
      ws.start({ eventDispatcher })
        .then(() => {
          if (connection === ws && listenerState.state !== 'stopped')
            listenerState = {
              state: ws.getConnectionStatus?.().state || 'connected',
              startedAt: listenerState.startedAt,
            };
        })
        .catch(() => {
          if (connection !== ws || listenerState.state === 'stopped') return;
          listenerState = {
            state: 'error',
            startedAt: listenerState.startedAt,
            error: '请检查网络与应用订阅。',
          };
          console.warn(`[Feishu] 长连接启动失败：${listenerState.error}`);
        });
      return () => {
        if (connection !== ws) return;
        connection = undefined;
        listenerState = { state: 'stopped', startedAt: listenerState.startedAt };
        return ws.close({ force: true });
      };
    },
  };
}

function startFeishu(compose) {
  const database = store();
  const credentials = database.credentials();
  if (!credentials) return null;
  try {
    installClaudeInboxHooks();
  } catch {
    console.warn('[Feishu] 无法安装 Claude Code inbox hook，续聊将回退到 claude --resume。');
  }
  const channel = transport(credentials);
  let repairPromise = null;
  const bridge = createBridge({
    credentials,
    database,
    compose,
    send: channel.send,
    sendToChat: channel.sendToChat,
    createTopic: channel.createTopic,
    replyTo: channel.replyTo,
    react: channel.react,
    botIdentity: channel.botIdentity,
    dshAvailable: require('./dsh-session').createDshClient().available,
    sendCard: channel.sendCard,
    updateCard: channel.updateCard,
    createTopicGroup: channel.createTopicGroup,
    createCockpitGroup: channel.createCockpitGroup,
    listenerStatus: channel.listenerStatus,
    inspectAgents,
    awake: process.env.AXR_FEISHU_RUNTIME_MODE === 'always-on' ? undefined : createAwake(),
    diagnostics: (status) =>
      require('./feishu-check').checkFeishu(status, { credentials, botIdentity: () => channel.botIdentity(true) }),
    repairPermissions: () => {
      repairPromise ??= repairFeishu({ appId: credentials.appId, brand: credentials.brand || 'feishu' }).finally(() => {
        repairPromise = null;
      });
      return repairPromise;
    },
    scan: require('./feishu-watch').scanSession,
    runtimeMode: process.env.AXR_FEISHU_RUNTIME_MODE || 'local',
    discover: async () => {
      const { PLATFORMS } = require('./platforms');
      const storedLifecycle = await readLifecycleSnapshot();
      const rows = [];
      for (const id of ['codex', 'claude-code', 'dsh', 'workbuddy', 'doubao']) {
        const platform = PLATFORMS[id];
        if (!platform?.list) continue;
        const sessions = await platform.list(platform.defaultDir()).catch(() => []);
        for (const session of sessions) {
          const stored = storedLifecycle({ platform: id, sessionId: session.id, agent: session.agent });
          if (!isSessionVisible(session, stored) || lifecycleFor(session, stored) !== 'active') continue;
          rows.push({
            platform: id,
            sessionId: session.id,
            lastActivity: session.lastActivity || session.timestamp || null,
            title: [
              session.title,
              session.bestTitle,
              id === 'doubao'
                ? require('./platforms/doubao').extractFirstUserMessage(session.firstUserMessage)
                : session.firstUserMessage,
            ].find((value) => typeof value === 'string' && value.trim()),
            label: `${platform.label} · ${String(session.id).slice(-8)}`,
          });
        }
      }
      return rows
        .filter((row) => /^[\w-]{1,180}$/.test(row.sessionId || '') && Number.isFinite(Date.parse(row.lastActivity)))
        .sort((a, b) => Date.parse(b.lastActivity || '') - Date.parse(a.lastActivity || ''))
        .slice(0, 10);
    },
  });
  const supervisor = credentials.replies
    ? supervise({
        listen: () => channel.listen(bridge.receive, bridge.receiveCardAction, bridge.receiveGroupEvent),
        state: () => channel.listenerStatus().state,
      })
    : null;
  let retryAt = 0;
  let reconciling;
  async function reconcile() {
    if (Date.now() < retryAt || reconciling) return reconciling;
    retryAt = Date.now() + 60000;
    reconciling = bridge
      .reconcileGroups()
      .catch(() => console.warn('[Feishu] 群聊或话题同步失败，将重试。'))
      .finally(() => {
        reconciling = null;
      });
    return reconciling;
  }
  let previousState;
  const tick = async () => {
    try {
      const gap = bridge.pulse();
      supervisor?.pulse(gap);
      const state = channel.listenerStatus().state;
      if (gap || (previousState && state === 'connected' && previousState !== state)) retryAt = 0;
      previousState = state;
      await reconcile();
      await bridge.tick();
    } catch {
      console.warn('[Feishu] 本轮监控未完成，下轮将重新核对。');
    }
  };
  const timer = setInterval(tick, 5000);
  timer.unref();
  void tick();
  void bridge.check().catch(() => console.warn('[Feishu] 首次自检未完成，可在设置中重新检查。'));
  return {
    ...bridge,
    stop() {
      clearInterval(timer);
      bridge.stop();
      supervisor?.stop();
    },
  };
}
module.exports = { transport, startFeishu };
