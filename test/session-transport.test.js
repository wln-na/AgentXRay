const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { NATIVE_COMMANDS, sendViaSession } = require('../lib/session-transport');

function fakeCodexClient({ resumeErrors = [], latestStatus = 'interrupted' } = {}) {
  const calls = [];
  let readCount = 0;
  let startedText = '';
  const client = {
    calls,
    close() {},
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') {
        readCount += 1;
        if (readCount === 1) {
          return {
            thread: {
              status: { type: latestStatus === 'inProgress' ? 'active' : 'notLoaded' },
              turns: [{ id: 'old-turn', status: latestStatus, items: [] }],
            },
          };
        }
        return {
          thread: {
            status: { type: 'active' },
            turns: [
              {
                id: 'new-turn',
                status: 'inProgress',
                items: [
                  {
                    type: 'userMessage',
                    content: startedText ? [{ type: 'text', text: startedText }] : [],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === 'thread/resume') {
        if (resumeErrors.length) throw new Error(resumeErrors.shift());
        return { thread: { id: params.threadId, status: { type: 'idle' } } };
      }
      if (method === 'turn/interrupt') return {};
      if (method === 'turn/start') {
        startedText = params.input[0].text;
        return { turn: { id: 'new-turn', status: 'inProgress' } };
      }
      throw new Error(`unexpected method: ${method}`);
    },
  };
  return client;
}

test('native transport starts Codex turns through app-server', async () => {
  const client = fakeCodexClient();
  const result = await sendViaSession(
    { platform: 'codex', session_id: 'session-1', cwd: '/tmp/project', prompt: 'Continue the task' },
    { codexAppServerFactory: async () => client }
  );
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.started, true);
  assert.match(result.receipt_id, /^agentxray-app-server-/);
  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/resume', 'turn/start']
  );
  assert.deepEqual(client.calls[2].params.input, [{ type: 'text', text: 'Continue the task' }]);
});

test('Codex app-server recovery refuses a changed writer before resume', async () => {
  const client = fakeCodexClient({
    resumeErrors: ['thread session-1 already has an active writer'],
    latestStatus: 'interrupted',
  });
  const result = await sendViaSession(
    {
      platform: 'codex',
      session_id: 'session-1',
      cwd: '/tmp/project',
      prompt: 'Resume exactly',
      stale_turn: true,
      stale_turn_id: 'old-turn',
    },
    { codexAppServerFactory: async () => client }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_busy');
  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/resume', 'thread/read']
  );
});

test('Codex app-server refuses a recent genuinely running turn without interrupting it', async () => {
  const client = fakeCodexClient({ latestStatus: 'inProgress' });
  const result = await sendViaSession(
    { platform: 'codex', session_id: 'session-running', prompt: 'Do not interrupt' },
    { codexAppServerFactory: async () => client }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_busy');
  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read']
  );
});

test('native transport uses headless Claude resume only as the live inbox fallback', () => {
  assert.deepEqual(NATIVE_COMMANDS['claude-code']({ session_id: 'session-2', prompt: 'Proceed' }), {
    file: 'claude',
    args: ['-p', '--resume', 'session-2', '--output-format', 'json', '--', 'Proceed'],
  });
});

test('native transport keeps leading option-like prompts as prompt text', () => {
  assert.deepEqual(NATIVE_COMMANDS['claude-code']({ session_id: 'session-4', prompt: '--flag=value' }).args, [
    '-p',
    '--resume',
    'session-4',
    '--output-format',
    'json',
    '--',
    '--flag=value',
  ]);
});

test('native transport executes Claude Code headless resume with the exact prompt', {
  skip: process.platform === 'win32',
}, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-claude-send-'));
  const capture = path.join(temp, 'args.txt');
  const executable = path.join(temp, 'claude');
  await fs.writeFile(executable, '#!/bin/sh\nprintf "%s\\n" "$@" > "$AXR_CAPTURE"\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousCapture = process.env.AXR_CAPTURE;
  process.env.PATH = `${temp}${path.delimiter}${previousPath || ''}`;
  process.env.AXR_CAPTURE = capture;
  t.after(async () => {
    process.env.PATH = previousPath;
    if (previousCapture === undefined) delete process.env.AXR_CAPTURE;
    else process.env.AXR_CAPTURE = previousCapture;
    await fs.rm(temp, { recursive: true, force: true });
  });

  const result = await sendViaSession({
    platform: 'claude-code',
    session_id: 'session-background',
    cwd: temp,
    prompt: '--literal prompt\n第二行',
  });

  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.deepEqual((await fs.readFile(capture, 'utf8')).trimEnd().split('\n'), [
    '-p',
    '--resume',
    'session-background',
    '--output-format',
    'json',
    '--',
    '--literal prompt',
    '第二行',
  ]);
});

test('native transport refuses platforms without a verified send protocol', async () => {
  const result = await sendViaSession({ platform: 'cursor', session_id: 'session-3', prompt: 'Proceed' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'platform_send_unsupported');
  assert.equal(result.status, 501);
});

test('native transport reports missing local commands without claiming delivery', async () => {
  const result = await sendViaSession(
    { platform: 'claude-code', session_id: 'session-4', prompt: 'Proceed' },
    {
      run: async () => {
        const error = new Error('missing');
        error.code = 'ENOENT';
        throw error;
      },
    }
  );
  assert.equal(result.ok, false);
  assert.equal(result.accepted, undefined);
  assert.equal(result.code, 'session_transport_unavailable');
});

test('native transport distinguishes a deleted working directory from a missing command', async () => {
  const result = await sendViaSession({
    platform: 'claude-code',
    session_id: 'session-deleted-cwd',
    cwd: '/definitely/missing/agentxray-cwd',
    prompt: 'Continue',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_cwd_unavailable');
  assert.equal(result.status, 409);
});

test('native transport distinguishes command failure from unknown timeout', async () => {
  const failed = await sendViaSession(
    { platform: 'claude-code', session_id: 'session-5', prompt: 'Proceed' },
    {
      run: async () => {
        const error = new Error('exit 1');
        error.stderr = 'not authorized';
        throw error;
      },
    }
  );
  assert.equal(failed.code, 'session_delivery_failed');
  assert.match(failed.message, /not authorized/);

  const timedOut = await sendViaSession(
    { platform: 'claude-code', session_id: 'session-6', prompt: 'Proceed' },
    {
      run: async () => {
        const error = new Error('timed out');
        error.code = 'ETIMEDOUT';
        throw error;
      },
    }
  );
  assert.equal(timedOut.code, 'delivery_unknown');
});
