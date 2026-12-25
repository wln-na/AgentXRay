const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkFeishu } = require('../lib/feishu-check');
const { REQUIRED_SCOPES, GROUP_MESSAGE_SCOPE } = require('../lib/feishu-permissions');
const { validateResponse } = require('../lib/contracts');
const status = { configured: true, targets: [], listener: { state: 'connected' } };
const deps = {
  credentials: { appId: 'cli_test', appSecret: 'secret-fixture', replies: true },
  botIdentity: async () => 'ou_bot',
  codex: async () => true,
  dsh: async () => false,
  claude: async () => true,
  socket: () => null,
};
test('self-check handles first run and expired developer login without writes or credential disclosure', async () => {
  const first = await checkFeishu({});
  assert.match(first.items[0].detail, /setup --replies/);
  const checks = await checkFeishu(status, {
    ...deps,
    getClient: async () => {
      throw new Error('secret-fixture');
    },
  });
  assert.equal(checks.items.filter((i) => i.state === 'unknown').length, 3);
  assert.doesNotMatch(JSON.stringify(checks), /secret-fixture|ou_bot/);
  validateResponse('feishu.status', { ...status, checks });
});

test('self-check reads only tenant grants and differentiates events, callbacks and live platform readiness', async () => {
  const paths = [];
  const getClient = async () => ({
    api: async (path) => {
      paths.push(path);
      if (path.includes('/scope/all/'))
        return {
          data: {
            scopes: [...REQUIRED_SCOPES, GROUP_MESSAGE_SCOPE].map((name) => ({
              name,
              scopeType2ScopeStatus: { 1: 5, 2: name === GROUP_MESSAGE_SCOPE || name === 'im:chat:create' ? 0 : 5 },
            })),
          },
        };
      if (path.includes('/event/')) return { data: { eventMode: 4, appEvents: ['im.message.receive_v1'] } };
      if (path.includes('/callback/')) return { data: { callbackMode: 1, callbacks: ['card.action.trigger'] } };
      throw new Error('write');
    },
  });
  const report = await checkFeishu(
    { ...status, targets: [{ platform: 'claude-code', sessionId: 'test-session', reply: true }] },
    { ...deps, getClient }
  );
  const state = (name) => report.items.find((i) => i.name === name).state;
  assert.equal(state('普通群消息'), 'warning');
  assert.equal(state('创建群聊'), 'error');
  assert.equal(state('消息事件'), 'ok');
  assert.equal(state('群变更提醒'), 'warning');
  assert.equal(state('卡片回调'), 'error');
  assert.equal(state('DSH'), 'warning');
  assert.equal(state('Claude · -session'), 'warning');
  assert.equal(paths.length, 3);
  assert.ok(paths.every((path) => /^\/developers\/v1\/(scope\/all|event|callback)\/cli_test$/.test(path)));
});

test('local action route requires same origin and exposes only allowlisted operations', async (t) => {
  const app = require('express')();
  app.use(require('express').json());
  const calls = [];
  const bridge = {
    check: async () => status,
    repairGroup: async (id) => {
      if (id !== 'issue') throw Error('stale');
      calls.push(['repairGroup', id]);
      return status;
    },
    control: (action, id) => {
      calls.push([action, id]);
      return status;
    },
  };
  require('../lib/routes/feishu')(app, () => bridge);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (action, origin = base) =>
    fetch(`${base}/api/feishu`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ action, requestId: 'abc', issueId: 'issue' }),
    });
  assert.equal((await post('check')).status, 200);
  assert.equal((await post('cancel', 'https://example.com')).status, 403);
  assert.equal((await post('interrupt')).status, 400);
  assert.equal((await post('retry')).status, 200);
  assert.equal((await post('repairGroup', 'https://example.com')).status, 403);
  assert.equal((await post('repairGroup')).status, 200);
  assert.deepEqual(calls, [
    ['retry', 'abc'],
    ['repairGroup', 'issue'],
  ]);
});

test('live listener state supersedes startup diagnostics without repeating developer checks', async () => {
  const { createBridge } = require('../lib/feishu');
  let state = 'connecting';
  let calls = 0;
  const bridge = createBridge({
    credentials: deps.credentials,
    database: { load: () => ({ targets: [], links: [], seen: [] }), save() {} },
    listenerStatus: () => ({ state }),
    diagnostics: async () => {
      calls++;
      return { at: new Date().toISOString(), items: [{ name: '消息监听', state: 'error', detail: 'old' }] };
    },
  });
  assert.equal((await bridge.check()).checks.items[0].state, 'warning');
  state = 'connected';
  assert.equal(bridge.status().checks.items[0].state, 'ok');
  state = 'error';
  assert.equal(bridge.status().checks.items[0].state, 'error');
  assert.equal(calls, 1);
});
test('group monitoring requires both app events and published permissions', async () => {
  let grants = [];
  const getClient = async () => ({
    api: async (endpoint) => {
      if (endpoint.includes('/event/'))
        return {
          data: {
            eventMode: 4,
            appEvents: ['im.message.receive_v1', 'im.chat.disbanded_v1', 'im.chat.member.bot.deleted_v1'],
          },
        };
      if (endpoint.includes('/scope/'))
        return { data: { scopes: grants.map((name) => ({ name, scopeType2ScopeStatus: { 2: 5 } })) } };
      return { data: {} };
    },
  });
  const report = async () =>
    (await checkFeishu(status, { ...deps, getClient })).items.find((i) => i.name === '群变更提醒');
  assert.equal((await report()).state, 'warning');
  grants = ['im:chat:read', 'im:chat.members:bot_access'];
  assert.equal((await report()).state, 'ok');
});
