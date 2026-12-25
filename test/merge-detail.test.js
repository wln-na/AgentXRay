// Transcript page merge (frontend/src/lib/mergeDetail.ts, via public/js/pure.js):
// identity keys must be stable across pages, platform-scoped, and must NOT
// collapse distinct id-less records (the "2 675 codex messages became 1 741" bug).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { mergeSessionDetailPages, messageMergeKey } = require(path.join(__dirname, '..', 'public', 'js', 'pure.js'));

let seq = 0;
function msg(overrides = {}) {
  seq += 1;
  return {
    id: `msg_${seq}`,
    timestamp: '2026-11-12T12:00:00.000Z',
    role: 'assistant',
    content: [{ type: 'text', text: `body ${seq}` }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
    ...overrides,
  };
}

function page(overrides = {}) {
  return {
    total: 400,
    limit: 60,
    start: 340,
    end: 400,
    loadedCount: 60,
    hasMoreBefore: true,
    nextBefore: '340',
    ...overrides,
  };
}

function detail(messages, messagePage = page()) {
  return { session: { id: 's1' }, messages, messagePage };
}

test('messages with the same id from two pages dedupe to one', () => {
  const shared = msg({ id: 'msg_shared' });
  const current = detail([msg({ id: 'msg_a' }), shared], page({ start: 100, end: 102, loadedCount: 2 }));
  const next = detail([shared, msg({ id: 'msg_b' })], page({ start: 100, end: 102, loadedCount: 2 }));

  const merged = mergeSessionDetailPages(current, next, 'codex');

  assert.equal(merged.messages.length, 3);
  assert.deepEqual(
    merged.messages.map((m) => m.id),
    ['msg_a', 'msg_shared', 'msg_b']
  );
  assert.equal(merged.messagePage.loadedCount, 3);
});

test('id-less records sharing timestamp/role/toolCallId but differing in text both survive', () => {
  // The historical regression: the old key was `timestamp|role|toolCallId`, so a
  // full transcript merged with a page dropped hundreds of distinct records.
  const base = { id: '', timestamp: '2026-11-12T12:00:00.000Z', role: 'assistant', toolCallId: 'call_1' };
  const current = detail([msg({ ...base, content: [{ type: 'text', text: 'first answer' }] })]);
  const next = detail([msg({ ...base, content: [{ type: 'text', text: 'second, different answer' }] })]);

  const merged = mergeSessionDetailPages(current, next, 'codex');

  assert.equal(merged.messages.length, 2);
  assert.deepEqual(
    merged.messages.map((m) => m.content[0].text),
    ['first answer', 'second, different answer']
  );
});

test('mergeSessionDetailPages(undefined, next) returns next', () => {
  const next = detail([msg()]);

  assert.equal(mergeSessionDetailPages(undefined, next), next);
});

test('page aggregation: min start, max end, merged loadedCount, earliest history boundary', () => {
  const current = detail(
    [msg()],
    page({ start: 300, end: 360, loadedCount: 1, hasMoreBefore: false, nextBefore: '300' })
  );
  const next = detail([msg()], page({ start: 200, end: 340, loadedCount: 1, hasMoreBefore: true, nextBefore: '200' }));

  // `next` starts earlier → its nextBefore wins.
  const merged = mergeSessionDetailPages(current, next, 'codex');
  assert.equal(merged.messagePage.start, 200);
  assert.equal(merged.messagePage.end, 360);
  assert.equal(merged.messagePage.loadedCount, 2);
  assert.equal(merged.messagePage.hasMoreBefore, true);
  assert.equal(merged.messagePage.nextBefore, '200');
  // Whatever `next` carried besides the page is preserved.
  assert.equal(merged.session, next.session);

  // `current` starts earlier → current's nextBefore is kept.
  const mergedBack = mergeSessionDetailPages(next, current, 'codex');
  assert.equal(mergedBack.messagePage.start, 200);
  assert.equal(mergedBack.messagePage.end, 360);
  assert.equal(mergedBack.messagePage.nextBefore, '200');
});

test('nextBefore follows whichever side starts earlier, even when it is the newer page', () => {
  const earlier = detail([msg()], page({ start: 100, end: 160, loadedCount: 1, nextBefore: '100' }));
  const later = detail([msg()], page({ start: 400, end: 460, loadedCount: 1, nextBefore: '400' }));

  assert.equal(mergeSessionDetailPages(earlier, later, 'codex').messagePage.nextBefore, '100');
  assert.equal(mergeSessionDetailPages(later, earlier, 'codex').messagePage.nextBefore, '100');
});

test('merge keys are platform-scoped for id-bearing and id-less messages', () => {
  const withId = msg({ id: 'msg_same' });
  assert.notEqual(messageMergeKey(withId, 'codex'), messageMergeKey(withId, 'openclaw'));
  assert.equal(messageMergeKey(withId, 'codex'), 'codex|id:msg_same');
  assert.equal(messageMergeKey(withId), 'id:msg_same');

  const idless = msg({ id: '', toolCallId: null });
  assert.notEqual(messageMergeKey(idless, 'codex'), messageMergeKey(idless, 'openclaw'));
  assert.ok(messageMergeKey(idless, 'codex').startsWith('codex|noid|'));
  assert.ok(messageMergeKey(idless).startsWith('noid|'));
});

test('prepending an overlapping page preserves source order even with timestamp ties', () => {
  const records = ['q1', 'call1', 'reply1', 'q2', 'reply2'].map((id) => msg({ id }));
  const tail = detail(records.slice(2), page({ start: 2, end: 5 }));
  const head = detail(records.slice(0, 3), page({ start: 0, end: 3, hasMoreBefore: false, nextBefore: null }));
  const merged = mergeSessionDetailPages(tail, head, 'codex');
  assert.deepEqual(
    merged.messages.map((m) => m.id),
    records.map((m) => m.id)
  );
  assert.equal(merged.messagePage.hasMoreBefore, false);
  assert.equal(merged.messagePage.nextBefore, null);
  const polled = mergeSessionDetailPages(merged, tail, 'codex');
  assert.deepEqual(
    polled.messages.map((m) => m.id),
    records.map((m) => m.id)
  );
  assert.equal(polled.messagePage.hasMoreBefore, false);
});

test('call and result sharing a source ID survive merging while duplicate pages dedupe', () => {
  const call = msg({ id: 'shared-call', role: 'toolCall' });
  const result = msg({ id: 'shared-call', role: 'toolResult' });
  const current = detail([call]);
  const next = detail([call, result]);
  const merged = mergeSessionDetailPages(current, next, 'codex');
  assert.deepEqual(
    merged.messages.map((m) => m.role),
    ['toolCall', 'toolResult']
  );
  assert.equal(mergeSessionDetailPages(merged, next, 'codex').messages.length, 2);
  assert.notEqual(messageMergeKey(call, 'codex'), messageMergeKey(result, 'codex'));
});
