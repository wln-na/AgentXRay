const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axd-')));
process.env.HOME = home;
process.env.WORKBUDDY_DIR = path.join(home, '.workbuddy', 'projects');
const work = path.join(home, 'Library', 'Application Support', 'DoubaoWork');
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 3' } }));
delete process.env.DOUBAO_DIR;
const cli = path.join(home, 'cli');
process.env.AGENTXRAY_DOUBAO_CLI = cli;
const { DOUBAO_DIR, doubaoDirectory } = require('../lib/config');
const { indexedDbSourceFor, trajectoryRootFor } = require('../lib/platforms/doubao-store');
const { scanSession } = require('../lib/feishu-watch');
const { createBridge, store } = require('../lib/feishu');
const { createSessionComposeService } = require('../lib/session-compose');
const { createDoubaoClient } = require('../lib/doubao-session');
const { workbuddy } = require('../lib/workbuddy-session');
const extension = require('../lib/workbuddy-extension/index.cjs');
const wb = { platform: 'workbuddy', sessionId: '12345678-4321-4567-8765-000000000001' };
const db = { platform: 'doubao', sessionId: '98345678901234567' };
const log = path.join(process.env.WORKBUDDY_DIR, 'fixture', `${wb.sessionId}.jsonl`);
const trajectory = path.join(DOUBAO_DIR, db.sessionId, 'agents', 'main', 'system', 'trajectory.jsonl');
function append(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}
append(log, { type: 'session-meta', sessionId: wb.sessionId });
append(log, { type: 'ai-title', aiTitle: 'Private WB title' });
append(trajectory, { role: 'user', content: 'Private DB title' });
append(trajectory, { role: 'assistant', content: 'Prior answer' });
after(() => {
  extension.deactivate();
  fs.rmSync(home, { recursive: true, force: true });
});

test('active DoubaoWork profile and legacy IndexedDB map to their own logs', () => {
  assert.equal(DOUBAO_DIR, path.join(work, 'Profile 3', '.doubaowork/agent_mode/workspace/.sessions'));
  assert.match(indexedDbSourceFor(DOUBAO_DIR), /chrome_doubaowork-chat_0/);
  assert.equal(trajectoryRootFor(indexedDbSourceFor(DOUBAO_DIR)), DOUBAO_DIR);
  const legacy = doubaoDirectory(path.join(home, 'legacy'));
  assert.equal(trajectoryRootFor(indexedDbSourceFor(legacy)), legacy);
});

test('WorkBuddy socket, owner cockpit, queue, terminal event, two destinations, duplicate suppression', async () => {
  let calls = 0;
  await extension.activate({
    conversations: {
      get: async (id) => ({ info: { id } }),
      sendPrompt: async (id, blocks) => {
        calls++;
        assert.equal(id, wb.sessionId);
        append(log, {
          type: 'message',
          role: 'user',
          content:
            '<system-reminder data-role="user-context">hidden</system-reminder><user_query>' +
            blocks[0].text +
            '</user_query>',
        });
      },
    },
  });
  assert.equal(await workbuddy.available(wb.sessionId), true);
  const out = [];
  const send = async (to, text) => {
    out.push({ to, text });
    return `root-${to}`;
  };
  const compose = createSessionComposeService();
  const bridge = createBridge({
    credentials: { appId: 'app', owner: 'owner', appSecret: 'fixture', replies: true },
    database: store(home),
    compose,
    scan: scanSession,
    send: async () => 'dm',
    sendToChat: send,
    replyTo: send,
    createTopicGroup: async () => ({ chatId: 'group' }),
    createCockpitGroup: async () => ({ chatId: 'cockpit' }),
    createTopic: async () => ({ rootMessageId: 'topic' }),
  });
  const state = await bridge.follow({ ...wb, mode: 'reply' });
  assert.match(state.targets[0].title, /Private WB/);
  out.length = 0;
  const event = (id, text) => ({
    app_id: 'app',
    sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
    message: {
      message_id: id,
      chat_id: 'cockpit',
      root_id: 'topic',
      message_type: 'text',
      chat_type: 'group',
      create_time: String(Date.now()),
      content: JSON.stringify({ text }),
    },
  });
  await bridge.receive(event('a', 'question'));
  await bridge.receive(event('a', 'question'));
  await bridge.receive(event('b', 'second'));
  assert.equal(calls, 1);
  assert.equal(
    bridge.status().commands.some((c) => c.status === 'queued'),
    true
  );
  assert.match(out.pop().text, /排队/);
  append(log, { type: 'message', role: 'assistant', content: 'private answer' });
  await bridge.tick();
  assert.equal(out.length, 0, JSON.stringify(out));
  append(log, { type: 'acp-terminal-state', stopReason: 'end_turn' });
  await bridge.tick();
  assert.deepEqual(
    out.map((o) => o.to),
    ['group', 'topic']
  );
  assert.equal(
    bridge.status().commands.some((c) => c.status === 'delivered'),
    true
  );
  assert.equal(calls, 2);
  append(log, { type: 'acp-terminal-state', stopReason: 'cancelled' });
  await bridge.tick();
  assert.equal(
    bridge.status().commands.some((c) => c.status === 'interrupted'),
    true
  );
  assert.equal((await compose.capability(wb)).body.busy, false);
  assert.equal((await compose.capability({ ...wb, sessionId: wb.sessionId.slice(-8) })).body.supported, false);
});

test('WorkBuddy refuses mismatched, busy and missing native targets', async () => {
  for (const info of [{ id: 'other' }, { id: wb.sessionId, status: 'running' }, null]) {
    const result = await extension.handle(
      { conversations: { get: async () => info, sendPrompt: assert.fail } },
      { action: 'send', sessionId: wb.sessionId, prompt: 'hi' }
    );
    assert.ok(['session_not_found', 'session_busy'].includes(result.code));
  }
});
test('Doubao: same conversation export is required after stdin resume, reply settles once', async () => {
  fs.writeFileSync(
    cli,
    `#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const file=process.env.HOME+'/pairs';
if(args[0]==='auth') console.log('已登录');
else if(args[0]==='--export' && args[1]==='98345678901234567')
 console.log(fs.existsSync(file)?fs.readFileSync(file,'utf8'):JSON.stringify([{query:'prior',response:'yes'}]));
else if(args[0]==='--resume' && args[1]==='98345678901234567' && args[2]==='-p' && args[3]==='-' && !args.includes('continue')) {
 fs.writeFileSync(file,JSON.stringify([{query:'prior',response:'yes'},{query:fs.readFileSync(0,'utf8'),response:'confirmed answer'}]));
} else process.exitCode=1;
`,
    { mode: 0o700 }
  );
  const compose = createSessionComposeService();
  const b = await scanSession(db);
  assert.equal(b.title, 'Private DB title');
  assert.equal(b.notice, undefined);
  const input = { ...db, prompt: 'continue', request_id: 'one' };
  const result = await compose.send(input);
  assert.equal(result.body.accepted, true, JSON.stringify(result));
  assert.deepEqual(await compose.send(input), result);
  const first = await scanSession(db, b.cursor, 100);
  assert.equal(first.notice, undefined);
  const settled = await scanSession(db, first.cursor, 12000);
  assert.equal(settled.notice.text, 'confirmed answer');
  assert.doesNotMatch(JSON.stringify(settled.cursor), /continue|answer|Private/);
  append(trajectory, { role: 'user', content: 'continue' });
  append(trajectory, { role: 'assistant', content: 'confirmed answer' });
  assert.equal((await scanSession(db, settled.cursor, 30000)).notice, undefined);
  assert.equal((await compose.capability(db)).body.busy, false);
});
test('Doubao login, export mismatch and uncertain submission never imply acceptance', async () => {
  const c = createDoubaoClient(async (args) =>
    args[0] === 'auth' ? '未登录' : '[{"query":"before","response":"done"}]'
  );
  assert.equal(await c.available(db.sessionId), false);
  const payload = { session_id: db.sessionId, prompt: 'hi', cwd: home };
  assert.equal((await c.send(payload)).code, 'delivery_unknown');
  assert.equal((await c.send({ ...payload, session_id: 123 })).code, 'invalid_transport_payload');
});

test('No new matching user turn means no receipt, even when host returns success', async () => {
  const { dispatchDesktop } = require('../lib/desktop-session');
  const { PLATFORMS } = require('../lib/platforms');
  const platform = PLATFORMS.workbuddy;
  const dir = platform.defaultDir();
  const before = await platform.getSession(dir, wb.sessionId);
  const result = await dispatchDesktop(
    { platform, dir, sessionId: wb.sessionId },
    { send: async () => ({ ok: true }) },
    { prompt: 'never submitted' },
    before.messages.length,
    { retries: 0 }
  );
  assert.deepEqual(result, { code: 'delivery_unknown' });
  assert.equal(Object.keys(before).includes('ends'), false);
});

test('Disconnected desktop target can follow in notification mode only', async () => {
  const credentials = { appId: 'app2', owner: 'owner', appSecret: 'fixture', replies: true };
  const bridge = createBridge({
    database: store(fs.mkdtempSync(path.join(home, 'readonly-'))),
    credentials,
    compose: { capability: async () => ({ body: { supported: false } }) },
    scan: scanSession,
  });
  for (const target of [wb, db]) {
    await assert.rejects(bridge.follow({ ...target, mode: 'reply' }), /read only/);
    const state = await bridge.follow({ ...target, mode: 'notify' });
    assert.equal(state.targets.find((t) => t.platform === target.platform).reply, false);
  }
});

test('Doubao strips injected metadata and preserves a repeated user instruction across sources', () => {
  const { stripDoubaoNoise, mergeDoubaoMessages, normalizeDoubaoRecord } = require('../lib/platforms/doubao');
  const injected = '<agents_md path="/tmp/example">private</agents_md>继续';
  assert.equal(stripDoubaoNoise(injected), '继续');
  const turn = normalizeDoubaoRecord({ role: 'user', content: '继续' });
  const cached = normalizeDoubaoRecord({ role: 'user', content: injected });
  assert.equal(mergeDoubaoMessages([turn, turn], [cached]).length, 2);
});

test('WorkBuddy authentication error ends a failed turn without leaking native diagnostics', async () => {
  const initial = await scanSession(wb);
  append(log, { type: 'message', role: 'user', content: 'test auth' });
  append(log, {
    type: 'message',
    role: 'assistant',
    content: 'private diagnostics',
    status: 'incomplete',
    providerData: { skipRun: true, error: true },
  });
  const result = await scanSession(wb, initial.cursor);
  assert.equal(result.notice.status, 'failed');
  assert.doesNotMatch(result.notice.text, /private/);
  assert.equal((await createSessionComposeService().capability(wb)).body.busy, false);
});
