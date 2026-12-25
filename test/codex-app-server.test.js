const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { CodexAppServerClient, sendViaCodexAppServer } = require('../lib/codex-app-server');

function fakeClient(responses) {
  const calls = [];
  return {
    calls,
    async request(method, params) {
      calls.push({ method, params });
      const response = responses[method]?.shift();
      assert.notEqual(response, undefined, `unexpected ${method}`);
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

const stalePayload = {
  session_id: 'thread-1',
  prompt: 'Continue safely',
  stale_turn: true,
  stale_turn_id: 'old-turn',
};

test('a stale request leaves a newer running turn alone', async () => {
  const client = fakeClient({
    'thread/read': [{ thread: { turns: [{ id: 'new-turn', status: 'inProgress' }] } }],
    'turn/interrupt': [{}],
    'thread/resume': [{}],
    'turn/start': [{ turn: { id: 'another-turn' } }],
  });
  const result = await sendViaCodexAppServer(stalePayload, { client });

  assert.deepEqual(client.calls, [{ method: 'thread/read', params: { threadId: 'thread-1', includeTurns: true } }]);
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_busy');
  assert.equal(result.status, 409);
});

test('a writer conflict without a matching stale turn returns session_busy', async () => {
  const client = fakeClient({
    'thread/read': [{ thread: { turns: [{ id: 'current-turn', status: 'interrupted' }] } }],
    'thread/resume': [new Error('thread thread-1 already has an active writer')],
    'turn/interrupt': [{}],
    'turn/start': [{ turn: { id: 'another-turn' } }],
  });
  const result = await sendViaCodexAppServer(stalePayload, { client });

  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_busy');
  assert.equal(result.status, 409);
  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/resume']
  );
});

test('a writer conflict rechecks a previously matching stale turn before recovery', async () => {
  const client = fakeClient({
    'thread/read': [
      { thread: { turns: [{ id: 'old-turn', status: 'interrupted' }] } },
      { thread: { turns: [{ id: 'new-turn', status: 'inProgress' }] } },
    ],
    'thread/resume': [new Error('thread thread-1 already has an active writer'), {}],
    'turn/interrupt': [{}],
    'turn/start': [{ turn: { id: 'another-turn' } }],
  });
  const result = await sendViaCodexAppServer(stalePayload, { client });

  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/resume', 'thread/read']
  );
  assert.equal(client.calls[2].params.includeTurns, true);
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_busy');
  assert.equal(result.status, 409);
});

test('a metadata fallback cannot authorize interrupting a writer', async () => {
  const client = fakeClient({
    'thread/read': [
      new Error('list_turns is not supported yet'),
      { thread: { turns: [{ id: 'old-turn', status: 'interrupted' }] } },
    ],
    'thread/resume': [new Error('thread thread-1 already has an active writer'), {}],
    'turn/interrupt': [{}],
    'turn/start': [{ turn: { id: 'another-turn' } }],
  });
  const result = await sendViaCodexAppServer(stalePayload, { client });

  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/read', 'thread/resume']
  );
  assert.equal(client.calls[1].params.includeTurns, undefined);
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_busy');
  assert.equal(result.status, 409);
});

test('a rejected stale interrupt stops recovery before resuming or starting', async () => {
  const staleRead = { thread: { turns: [{ id: 'old-turn', status: 'interrupted' }] } };
  const client = fakeClient({
    'thread/read': [staleRead, staleRead],
    'thread/resume': [new Error('thread thread-1 already has an active writer'), {}],
    'turn/interrupt': [new Error('expected active turn id old-turn but found new-turn')],
    'turn/start': [{ turn: { id: 'another-turn' } }],
  });
  const result = await sendViaCodexAppServer(stalePayload, { client });

  assert.deepEqual(
    client.calls.map((call) => call.method),
    ['thread/read', 'thread/resume', 'thread/read', 'turn/interrupt']
  );
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_busy');
  assert.equal(result.status, 409);
});

test('Codex app-server protocol recovers a stale writer and verifies the started turn', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-app-server-'));
  const logPath = path.join(temp, 'session.jsonl');
  await fs.writeFile(logPath, '');
  const calls = [];
  let resumeCalls = 0;
  let startedText = '';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
      })
  );

  server.on('connection', (socket) => {
    socket.on('message', async (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'initialized') return;
      calls.push({ method: message.method, params: message.params });
      const reply = (result) => socket.send(JSON.stringify({ id: message.id, result }));
      if (message.method === 'initialize') {
        reply({ userAgent: 'agentxray-test' });
        return;
      }
      if (message.method === 'thread/read') {
        reply({
          thread: {
            status: { type: startedText ? 'active' : 'notLoaded' },
            path: logPath,
            turns: startedText
              ? [
                  {
                    id: 'new-turn',
                    status: 'inProgress',
                    items: [
                      {
                        type: 'userMessage',
                        content: [{ type: 'text', text: startedText }],
                      },
                    ],
                  },
                ]
              : [{ id: 'old-turn', status: 'interrupted', items: [] }],
          },
        });
        return;
      }
      if (message.method === 'thread/resume') {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          socket.send(
            JSON.stringify({
              id: message.id,
              error: { message: 'thread thread-1 already has an active writer' },
            })
          );
        } else {
          reply({ thread: { id: 'thread-1', status: { type: 'idle' } } });
        }
        return;
      }
      if (message.method === 'turn/interrupt') {
        reply({});
        return;
      }
      if (message.method === 'turn/start') {
        startedText = message.params.input[0].text;
        await fs.writeFile(
          logPath,
          `${JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: startedText }],
            },
          })}\n`
        );
        reply({ turn: { id: 'new-turn', status: 'inProgress' } });
        return;
      }
      socket.send(JSON.stringify({ id: message.id, error: { message: 'unknown method' } }));
    });
  });

  const port = server.address().port;
  const result = await sendViaCodexAppServer(
    {
      platform: 'codex',
      session_id: 'thread-1',
      request_id: 'request-1',
      prompt: 'Continue safely',
      stale_turn: true,
      stale_turn_id: 'old-turn',
    },
    {
      clientFactory: () => new CodexAppServerClient({ url: `ws://127.0.0.1:${port}`, requestTimeoutMs: 2000 }),
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.started, true);
  assert.equal(result.turn_id, 'new-turn');
  assert.deepEqual(
    calls.map((call) => call.method),
    ['initialize', 'thread/read', 'thread/resume', 'thread/read', 'turn/interrupt', 'thread/resume', 'turn/start']
  );
  assert.deepEqual(calls[4].params, { threadId: 'thread-1', turnId: 'old-turn' });
  assert.match(await fs.readFile(logPath, 'utf8'), /Continue safely/);
  await fs.rm(temp, { recursive: true, force: true });
});
