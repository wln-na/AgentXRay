// Run: node scripts/feishu-p0-walkthrough.mjs
// Multi-role acceptance walkthrough for the 2026-12-23 Feishu P0 batch (D1-D5).
// Synthetic data only: fake transports, temp database directory, no network calls,
// no real Feishu app. Exit code is non-zero when any check fails.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createBridge, store } = require('../lib/feishu.js');

const credentials = { appId: 'cli_walkthrough', appSecret: 'fixture-only', owner: 'ou_owner', replies: true };
const results = [];

async function check(role, name, fn) {
  try {
    await fn();
    results.push({ role, name, ok: true });
  } catch (error) {
    results.push({ role, name, ok: false, error: String(error?.message || error) });
  }
}

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-feishu-p0-'));
  return { dir, database: store(dir) };
}

// ---------------------------------------------------------------------------
// Shared fixture: full-journey bridge with fake transports and a controllable clock.
function journey(database) {
  let now = 100000000;
  const sent = [];
  const cards = [];
  const chats = [];
  const created = [];
  const topics = [];
  let busy = false;
  const submitted = [];
  const bridge = createBridge({
    credentials,
    database,
    clock: () => now,
    discover: async () => [
      {
        platform: 'codex',
        sessionId: 'walkthrough-session-0001',
        title: '接入飞书通知',
        lastActivity: '2026-12-23T01:00:00Z',
      },
    ],
    scan: async (_target, previous) => ({ cursor: previous || 1, title: '修复登录页 超时缺陷' }),
    send: async (text) => {
      sent.push(text);
      return `om_${sent.length}`;
    },
    sendCard: async (chat, card) => {
      cards.push({ chat, card });
      return `om_card_${cards.length}`;
    },
    createTopicGroup: async (name, uuid, groupType) => {
      created.push({ name, uuid, groupType, chatId: `oc_${created.length}` });
      return { chatId: `oc_${created.length}` };
    },
    createCockpitGroup: async () => ({ chatId: 'oc_cockpit' }),
    createTopic: async (_chatId, text) => ({ rootMessageId: `topic_${topics.push(text)}` }),
    sendToChat: async (chatId, text) => {
      chats.push({ chatId, text });
      return `om_${chats.length}`;
    },
    replyTo: async (root, text) => {
      chats.push({ chatId: root, text });
      return `om_${chats.length}`;
    },
    compose: {
      send: async (input) => {
        submitted.push(input);
        return { body: busy ? { code: 'session_busy' } : { accepted: true } };
      },
    },
  });
  const event = (id, text, overrides = {}) => ({
    sender: { sender_type: 'user', sender_id: { open_id: overrides.owner || credentials.owner } },
    message: {
      message_id: id,
      create_time: String(now),
      chat_type: overrides.chatType || 'p2p',
      chat_id: overrides.chatId || 'oc_dm',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  });
  return {
    bridge,
    sent,
    cards,
    chats,
    created,
    topics,
    submitted,
    event,
    setBusy: (value) => (busy = value),
    advance: (ms) => (now += ms),
  };
}

// ===========================================================================
// Role A — 首次配置的新用户：/help → /adopt 卡片 → 选择普通群 → 首个绑定
// ===========================================================================
const roleA = journey(tempStore().database);
await check('A 新用户', '/help 覆盖 /unbind、/history、/send', async () => {
  await roleA.bridge.receive(roleA.event('a-help', '/help'));
  const help = roleA.sent.at(-1);
  for (const cmd of ['/unbind', '/history', '/send']) {
    if (!help.includes(cmd)) throw new Error(`帮助文案缺少 ${cmd}`);
  }
});
await check('A 新用户', '/adopt 卡片首行为群类型图例，候选为三列布局（D2）', async () => {
  await roleA.bridge.receive(roleA.event('a-adopt', '/adopt'));
  const { card } = roleA.cards.at(-1);
  const legend = card.body.elements[0];
  if (!legend.content?.includes('普通群') || !legend.content?.includes('话题群')) {
    throw new Error('卡片缺少图例说明');
  }
  const row = card.body.elements[1];
  const columns = row.columns;
  if (columns.length !== 3) throw new Error(`候选行应为 3 列，实际 ${columns.length} 列`);
  if (!columns[0].elements[0].content?.includes('接入飞书通知')) throw new Error('第一列未展示会话标题');
  if (columns[1].elements[0].text?.content !== '普通群') throw new Error('第二列按钮文案错误');
  if (columns[2].elements[0].text?.content !== '话题群') throw new Error('第三列按钮文案错误');
  if (columns[1].elements[0].type !== 'primary_filled') throw new Error('普通群按钮应为主色样式');
  if (columns[2].elements[0].type !== 'default') throw new Error('话题群按钮应为默认样式');
  if (!columns[1].elements[0].confirm) throw new Error('按钮缺少二次确认');
});
await check('A 新用户', '点击普通群按钮后完成绑定并创建新群（D2/D3）', async () => {
  const pick = roleA.cards.at(-1);
  const button = pick.card.body.elements[1].columns[1].elements[0];
  await roleA.bridge.receiveCardAction({
    operator: { open_id: credentials.owner },
    context: { open_chat_id: 'oc_dm', open_message_id: `om_card_${roleA.cards.length}` },
    action: { value: button.behaviors[0].value },
  });
  if (!roleA.sent.some((text) => text.includes('已创建新群'))) throw new Error('绑定回复未区分“已创建新群”');
});
await check('A 新用户', '绑定后 title 持久化且 status API 透出（D1）', async () => {
  const target = roleA.bridge.status().targets[0];
  if (!target.title?.includes('修复登录页')) throw new Error(`status 缺少 title: ${JSON.stringify(target)}`);
});

// ===========================================================================
// Role B — 手机续聊重度用户：群内续聊 → 忙时排队 → /queue 预览 → 管理命令纠错
// ===========================================================================
const roleBStore = tempStore();
roleBStore.database.save({
  appId: credentials.appId,
  links: [],
  seen: [],
  cockpit: { chatId: 'oc_cockpit', rootMessageId: 'om_intro' },
  targets: [
    {
      platform: 'codex',
      sessionId: 'mobile-session-0002',
      title: '线上事故复盘',
      reply: true,
      id: 'binding-b1',
      cursor: 1,
      chatId: 'oc_mobile',
      rootMessageId: 'om_root_b',
      groupType: 'group',
      cockpitTopic: { chatId: 'oc_cockpit', rootMessageId: 'om_topic_b', threadId: 'tt_b' },
    },
  ],
});
const roleB = journey(roleBStore.database);
roleB.setBusy(false);
await check('B 续聊用户', '群内普通文本直接送达 Agent（闭环冒烟）', async () => {
  await roleB.bridge.receive(roleB.event('b1', '把超时阈值调到 30 秒', { chatType: 'group', chatId: 'oc_mobile' }));
  if (roleB.submitted.length !== 1) throw new Error(`应提交 1 条指令，实际 ${roleB.submitted.length}`);
});
roleB.setBusy(true);
await check('B 续聊用户', '会话忙时指令进入队列，/queue 卡片显示脱敏 preview 且无明文/密钥（D4）', async () => {
  await roleB.bridge.receive(
    roleB.event('b2', '继续排查 password=fixture-secret 以及 /Users/example/dev 下的回归问题，然后把结果同步到文档里', {
      chatType: 'group',
      chatId: 'oc_mobile',
    })
  );
  await roleB.bridge.receive(roleB.event('b3', '/queue', { chatType: 'group', chatId: 'oc_mobile' }));
  const { card } = roleB.cards.at(-1);
  const text = JSON.stringify(card);
  if (text.includes('fixture-secret') || text.includes('回归问题')) throw new Error('队列卡片泄露明文或密钥');
  const line = card.body.elements[0].text.content;
  if (!line.includes('「') || !line.includes('」')) throw new Error('队列卡片缺少「preview 摘要」行');
  const command = roleB.bridge.status().commands[0];
  if (!command.preview || command.preview.length > 25)
    throw new Error(`preview 异常: ${JSON.stringify(command.preview)}`);
  if (command.payload !== undefined) throw new Error('明文 payload 不应出现在状态响应中');
});
await check('B 续聊用户', '群内输入 /adopt 得到定向指引而非入队（D5）', async () => {
  const before = roleB.submitted.length;
  await roleB.bridge.receive(roleB.event('b4', '/adopt', { chatType: 'group', chatId: 'oc_mobile' }));
  if (roleB.submitted.length !== before) throw new Error('管理命令被误提交给 Agent');
  const guidance = roleB.chats.at(-1)?.text || '';
  if (!guidance.includes('私聊')) throw new Error(`指引未指向私聊: ${guidance}`);
});

// ===========================================================================
// Role C — 多会话管理者：绑定列表标题 → 解绑提示 → 7 天重绑复用 → 过期新建
// ===========================================================================
const roleC = journey(tempStore().database);
await check('C 管理者', '两个会话绑定后 /sessions 卡片每行以标题开头（D1）', async () => {
  await roleC.bridge.follow({ platform: 'codex', sessionId: 'session-alpha', mode: 'reply' });
  await roleC.bridge.follow({ platform: 'claude-code', sessionId: 'session-beta', mode: 'notify' });
  await roleC.bridge.receive(roleC.event('c-sessions', '/sessions'));
  const { card } = roleC.cards.at(-1);
  const rows = card.body.elements.filter((e) => e.columns);
  if (rows.length !== 2) throw new Error(`应有 2 行绑定，实际 ${rows.length}`);
  for (const row of rows) {
    if (!row.columns[0].elements[0].content.includes('修复登录页 超时缺陷')) {
      throw new Error('绑定行未展示标题');
    }
  }
});
await check('C 管理者', '解绑通知注明 7 天内重绑复用原群（D3）', async () => {
  await roleC.bridge.follow({ platform: 'codex', sessionId: 'session-alpha', mode: 'off' });
  const notice = roleC.chats.filter((c) => c.text.includes('已解除绑定') || c.text.includes('7 天内')).at(-1);
  if (!notice?.text.includes('7 天内重新绑定将复用本群'))
    throw new Error(`解绑通知缺少复用提示: ${JSON.stringify(roleC.chats.map((c) => c.text))}`);
});
await check('C 管理者', '7 天内重绑复用原群：不创建新群且驾驶舱话题复用（D3）', async () => {
  const createdBefore = roleC.created.length;
  const topicsBefore = roleC.topics.length;
  await roleC.bridge.follow({ platform: 'codex', sessionId: 'session-alpha', mode: 'reply' });
  if (roleC.created.length !== createdBefore) throw new Error('重绑不应创建新群');
  if (roleC.topics.length > topicsBefore + 1) throw new Error('驾驶舱话题异常重建');
  const rebind = roleC.chats.find((c) => c.text.includes('已重新绑定'));
  if (!rebind) throw new Error('原群未收到“已重新绑定”消息');
});
await check('C 管理者', '归档 7 天过期后重绑创建新群（D3）', async () => {
  await roleC.bridge.follow({ platform: 'claude-code', sessionId: 'session-beta', mode: 'off' });
  roleC.advance(7 * 86400000 + 1);
  const createdBefore = roleC.created.length;
  await roleC.bridge.follow({ platform: 'claude-code', sessionId: 'session-beta', mode: 'reply' });
  if (roleC.created.length !== createdBefore + 1) throw new Error('过期归档后应创建新群');
});

// ===========================================================================
// Role D — 仅通知只读用户：绑定透出标题，群内续聊收到可读的拒绝说明
// ===========================================================================
const roleD = journey(tempStore().database);
await check('D 仅通知用户', '仅通知绑定持久化 title 且 /status 摘要含标题（D1）', async () => {
  await roleD.bridge.follow({ platform: 'codex', sessionId: 'readonly-session-0004', mode: 'notify' });
  const target = roleD.bridge.status().targets[0];
  if (!target.title?.includes('修复登录页')) throw new Error(`仅通知绑定缺少 title: ${JSON.stringify(target)}`);
  if (target.reply !== false) throw new Error('仅通知绑定 reply 标志错误');
});
await check('D 仅通知用户', '仅通知会话群内续聊收到含标题的拒绝说明（D1/D5）', async () => {
  const target = roleD.bridge.status().targets[0];
  const text = '这条不应该提交';
  await roleD.bridge.receive(roleD.event('d1', text, { chatType: 'group', chatId: target.chatId }));
  const reply = roleD.chats.find((c) => c.text.includes('仅通知'));
  if (!reply) throw new Error('群内续聊未收到仅通知说明');
  if (roleD.submitted.length !== 0) throw new Error('仅通知绑定不应提交指令');
});

// ---------------------------------------------------------------------------
// Report
console.log('\n多角色验收走查（合成数据，无真实飞书调用）\n');
let failed = 0;
for (const line of results) {
  if (line.ok) {
    console.log(`  PASS  [${line.role}] ${line.name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  [${line.role}] ${line.name}`);
    console.log(`        ${line.error}`);
  }
}
console.log(`\n${results.length} checks, ${results.length - failed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
