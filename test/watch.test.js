// SSE /api/watch tests: exercise the byte-offset advance logic against a live
// server. The torn-line case is the regression guard — a writer appending a
// JSONL line in two chunks must not lose the message (the plain-JSONL branch
// must only advance past the last complete newline, like the zstd branch).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { startServer } = require('./helpers.js');
const { parseWatchLines } = require('../lib/watch');
const { PLATFORMS } = require('../lib/platforms');
const { normalizeCursorRecord, parseCursorSessionFile } = require('../lib/platforms/cursor');

const OMP1 = '019a0000-0000-7000-8000-00000000aaaa';
const OMP1_FILE = path.join(
  '.omp',
  'agent',
  'sessions',
  '-fixtures-project-gamma',
  '2026-01-20T08-00-00-000Z_019a0000-0000-7000-8000-00000000aaaa.jsonl'
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Minimal SSE client: connects, collects {event, data} pairs, skips pings.
async function connectSse(url) {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok) throw new Error(`SSE connect failed: ${res.status}`);
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  (async () => {
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (data) events.push({ event, data: JSON.parse(data) });
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* aborted on close */
    }
  })();
  return {
    events,
    close: () => controller.abort(),
    async waitFor(name, timeoutMs = 5000, afterIndex = 0) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = events.slice(afterIndex).find((e) => e.event === name);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`timed out waiting for SSE event ${name}`);
        await sleep(25);
      }
    },
  };
}

function ompUserLine(id, text) {
  return JSON.stringify({
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-01-20T09:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }], attribution: 'user' },
  });
}

it('parseWatchLines counts every valid JSON record across batches, including ignored records', () => {
  const context = { recordOffset: 0 };
  const seen = [];
  const platform = {
    watchParse(rec, line, sourceRecordIndex) {
      seen.push({ rec, line, sourceRecordIndex });
      return null;
    },
  };
  assert.deepEqual(parseWatchLines(platform, ['{broken', '{}', 'null'], context), {
    messages: [],
    contextMessages: [],
    sessionMeta: null,
  });
  assert.equal(context.recordOffset, 2);
  parseWatchLines(platform, ['', 'false', '{"role":"assistant"}'], context);
  assert.equal(context.recordOffset, 4);
  assert.deepEqual(
    seen.map(({ sourceRecordIndex }) => sourceRecordIndex),
    [0, 1, 2, 3]
  );
  assert.equal(seen[0].line, '{}');
  assert.equal(seen[1].rec, null);
});

it('cursor watch parsing forwards source positions while standalone registry calls remain unchanged', () => {
  const record = { role: 'assistant', message: { content: [{ type: 'text', text: '测试已通过。' }] } };
  const line = JSON.stringify(record);
  assert.equal(PLATFORMS.cursor.watchParse(record, line).messages[0].id, null);
  const context = { recordOffset: 5 };
  const parsed = parseWatchLines(PLATFORMS.cursor, [line], context);
  assert.ok(parsed.messages[0].id);
  assert.deepEqual(parsed.messages, normalizeCursorRecord(record, 5));
  assert.equal(context.recordOffset, 6);
  assert.deepEqual(parseWatchLines(PLATFORMS.cursor, [line]).messages, normalizeCursorRecord(record, 0));
});

describe('watch SSE', () => {
  let srv;
  before(async () => {
    srv = await startServer();
  });
  after(async () => {
    await srv.stop();
  });

  it('a torn line is held back until its newline lands, then delivered intact', async () => {
    const sse = await connectSse(`${srv.base}/api/watch?platform=omp&sessionId=${OMP1}`);
    try {
      const connected = await sse.waitFor('connected');
      assert.ok(connected.data.messageCount > 0);

      const filePath = path.join(srv.home, OMP1_FILE);
      const torn = ompUserLine('om-5', 'fixture: torn-line survivor');
      const follower = ompUserLine('om-6', 'fixture: post-torn message');

      // Write only half of the line — the watcher must neither emit anything
      // nor advance its offset past the incomplete tail.
      await fsp.appendFile(filePath, torn.slice(0, 40));
      await sleep(400); // debounce is 80ms; give the change event time to fire
      assert.deepEqual(
        sse.events.filter((e) => e.event === 'newMessages'),
        []
      );
      assert.deepEqual(
        sse.events.filter((e) => e.event === 'error'),
        []
      );

      // Complete the torn line and append a second full line: both messages
      // must arrive, in order, with the torn one intact.
      await fsp.appendFile(filePath, `${torn.slice(40)}\n${follower}\n`);
      const ev = await sse.waitFor('newMessages');
      const texts = ev.data.messages.map((m) => m.content[0].text);
      assert.deepEqual(texts, ['fixture: torn-line survivor', 'fixture: post-torn message']);
    } finally {
      sse.close();
    }
  });

  it('cursor repeated replies keep full-parse IDs across initial history and multiple SSE tail batches', async () => {
    const sessionId = 'cursor-watch-repeated';
    const filePath = path.join(
      srv.home,
      '.cursor',
      'projects',
      '-fixtures-project-cursor',
      'agent-transcripts',
      sessionId,
      `${sessionId}.jsonl`
    );
    const user = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '再测试一次。' }] } });
    const assistant = JSON.stringify({
      role: 'assistant',
      message: { content: [{ type: 'text', text: '测试已通过。' }] },
    });
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, `${user}\n{broken\n\n${assistant}\nnull\n{"type":"turn_ended"}\n`);
    const initial = await parseCursorSessionFile(filePath);
    const sse = await connectSse(`${srv.base}/api/watch?platform=cursor&sessionId=${sessionId}`);
    try {
      assert.equal((await sse.waitFor('connected')).data.messageCount, 2);
      await fsp.appendFile(filePath, user.slice(0, 30));
      await sleep(400);
      assert.equal(sse.events.filter((event) => event.event === 'newMessages').length, 0);

      await fsp.appendFile(filePath, `${user.slice(30)}\n${assistant}\n`);
      const first = await sse.waitFor('newMessages');
      const afterIndex = sse.events.length;
      await fsp.appendFile(filePath, `{"type":"turn_ended"}\n${user}\n${assistant}\n`);
      const second = await sse.waitFor('newMessages', 5000, afterIndex);
      const streamed = [...first.data.messages, ...second.data.messages];
      const full = await parseCursorSessionFile(filePath);
      assert.ok(streamed.every((message) => typeof message.id === 'string'));
      assert.deepEqual(streamed, full.messages.slice(initial.messages.length));
      assert.deepEqual(full.messages.slice(0, initial.messages.length), initial.messages);
      assert.equal(new Set(full.messages.map((message) => message.id)).size, full.messages.length);
      assert.deepEqual(
        sse.events.filter((event) => event.event === 'error'),
        []
      );
    } finally {
      sse.close();
    }
  });
});
