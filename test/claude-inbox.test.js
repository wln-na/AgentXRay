const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { installClaudeInboxHooks, sendClaudeInboxMessage } = require('../lib/claude-inbox');

test('AgentXRay owns Claude inbox registration and sends the documented socket envelope', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-claude-inbox-'));
  const socketPath = path.join(root, 'inbox.sock');
  const registryPath = path.join(root, 'claude-sessions.json');
  const received = [];
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\n')) {
        received.push(JSON.parse(data.trim()));
        socket.end('ok\n');
      }
    });
  });
  await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject));
  t.after(async () => {
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.writeFile(registryPath, JSON.stringify({ version: 1, sessions: { 'claude-1': { socket: socketPath } } }));

  const result = await sendClaudeInboxMessage({ session_id: 'claude-1', prompt: '继续检查' }, { registryPath });
  assert.equal(result.accepted, true);
  assert.equal(result.transport, 'claude-inbox');
  assert.deepEqual(received, [{ type: 'message', sessionId: 'claude-1', message: '继续检查' }]);
});

test('AgentXRay adds its own hooks without removing existing Claude hooks', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-claude-hooks-'));
  const settings = path.join(root, 'settings.json');
  await fs.writeFile(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: 'existing' }] }] } }));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(installClaudeInboxHooks(settings), true);
  const output = JSON.parse(await fs.readFile(settings, 'utf8'));
  assert.equal(output.hooks.SessionStart.length, 2);
  assert.match(JSON.stringify(output.hooks), /agentxray-feishu-inbox/);
  assert.doesNotMatch(JSON.stringify(output.hooks), /PromptSidecar|prompt-sidecar/);
  assert.equal(installClaudeInboxHooks(settings), false);
});

test('AgentXRay removes legacy Prompt Sidecar inbox hooks while preserving unrelated hooks', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-claude-hooks-clean-'));
  const settings = path.join(root, 'settings.json');
  await fs.writeFile(
    settings,
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              { command: 'python /repo/prompt-sidecar/claude-plugin/prompt-sidecar-inbox/scripts/register_session.py' },
            ],
          },
          { hooks: [{ command: 'existing-hook' }] },
        ],
      },
    })
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  installClaudeInboxHooks(settings);
  const output = JSON.parse(await fs.readFile(settings, 'utf8'));
  assert.doesNotMatch(JSON.stringify(output.hooks), /prompt-sidecar|register_session\.py/i);
  assert.match(JSON.stringify(output.hooks), /existing-hook/);
  assert.match(JSON.stringify(output.hooks), /agentxray-feishu-inbox/);
});
