// pet-state reducer tests. The reducer is pure, so every branch in
// docs/pet-state-prd.md §4.2 gets a fixture here; `now` is injected so the
// time-cooling branches (done → waiting_input → idle) are deterministic.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { deriveState, DEFAULT_THRESHOLDS } = require('../lib/pet-state');

const NOW = Date.parse('2026-10-14T10:00:00.000Z');
// t helper: minutes/seconds before NOW, as ISO string
function t(secondsAgo) {
  return new Date(NOW - secondsAgo * 1000).toISOString();
}

// Minimal message factories — mirror makeMessage's 11 fields but only set the
// ones the reducer reads (role / timestamp / content / toolCallId / toolName /
// isError).
function userMsg(text, at) {
  return {
    id: 'u1',
    timestamp: at,
    role: 'user',
    content: [{ type: 'text', text }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
  };
}
function assistantMsg(text, at, id = 'a1') {
  return {
    id,
    timestamp: at,
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
  };
}
function toolCallMsg(toolName, callId, at) {
  return {
    id: callId,
    timestamp: at,
    role: 'toolCall',
    content: [],
    usage: null,
    model: null,
    provider: null,
    toolCallId: callId,
    toolName,
    details: null,
    isError: false,
  };
}
function toolResultMsg(callId, { at, isError = false, text = 'ok' } = {}) {
  return {
    id: `${callId}-r`,
    timestamp: at,
    role: 'toolResult',
    content: [{ type: 'text', text }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: callId,
    toolName: null,
    details: isError ? { status: 'error', exitCode: 1 } : { status: 'ok' },
    isError,
  };
}

describe('deriveState', () => {
  it('keeps one aggregate voice identity for assistant fragments in one turn', () => {
    const messages = [
      userMsg('go', t(1)),
      assistantMsg('正在检查。', t(2), 'a1'),
      assistantMsg('检查完成，结果正常。', t(3), 'a2'),
    ];
    assert.deepEqual(deriveState(messages, { now: NOW }).voice, {
      messageId: null,
      messageIds: ['a1', 'a2'],
      timestamp: t(3),
      text: '正在检查。\n\n检查完成，结果正常。',
      fragments: [
        { messageId: 'a1', timestamp: t(2), text: '正在检查。' },
        { messageId: 'a2', timestamp: t(3), text: '检查完成，结果正常。' },
      ],
    });
  });

  it('keeps full voice text and original identity when done cools to waiting_input', () => {
    const text = `${'完整回复不能跟随气泡被截断。'.repeat(12)}\n请确认继续。`;
    const messages = [userMsg('go', t(30)), assistantMsg(text, t(20))];
    const waiting = deriveState(messages, { now: NOW });
    const done = deriveState(messages, { now: NOW - 19_000 });
    assert.deepEqual(waiting.voice, {
      messageId: 'a1',
      timestamp: t(20),
      text,
      fragments: [{ messageId: 'a1', timestamp: t(20), text }],
    });
    assert.deepEqual(done.voice, waiting.voice);
    assert.equal(waiting.bubble, '需要你的输入');
    assert.ok(done.bubble.length < text.length);
    assert.equal(deriveState([...messages, userMsg('next', t(1))], { now: NOW }).voice, null);
  });

  it('carries the actual failed tool result as the error voice event', () => {
    const msg = toolResultMsg('call', { at: t(1), isError: true, text: '真实错误\n详细说明' });
    assert.deepEqual(deriveState([msg], { now: NOW }).voice, {
      messageId: 'call-r',
      timestamp: t(1),
      text: '真实错误\n详细说明',
      fragments: [{ messageId: 'call-r', timestamp: t(1), text: '真实错误\n详细说明' }],
    });
  });

  it('keeps ID-less fragments and resets the fragment list at the next user turn', () => {
    const messages = [
      userMsg('go', t(5)),
      assistantMsg('没有 ID 的原文。', undefined, null),
      assistantMsg('## 完整结果\n第二项已修复。', t(2), 'a2'),
    ];
    assert.deepEqual(deriveState(messages, { now: NOW }).voice.fragments, [
      {
        messageId: require('../lib/voice-content').speechMessageId(messages[1]),
        timestamp: null,
        text: '没有 ID 的原文。',
      },
      { messageId: 'a2', timestamp: t(2), text: '## 完整结果\n第二项已修复。' },
    ]);
    assert.deepEqual(
      deriveState([...messages, userMsg('next', t(1)), assistantMsg('新一轮结果。', t(0), 'a3')], { now: NOW }).voice
        .fragments,
      [{ messageId: 'a3', timestamp: t(0), text: '新一轮结果。' }]
    );
  });

  it('empty message list → idle, no throw', () => {
    const r = deriveState([], { now: NOW });
    assert.equal(r.state, 'idle');
    assert.equal(r.bubble, '空闲');
    assert.equal(r.lastEventAt, null);
    assert.deepEqual(r.pendingToolCalls, []);
  });

  it('ignores non-object entries without throwing', () => {
    const r = deriveState([null, 'junk', 42, userMsg('hi', t(1))], { now: NOW });
    assert.equal(r.state, 'thinking');
  });

  it('user message only → thinking', () => {
    const r = deriveState([userMsg('fix the bug', t(1))], { now: NOW });
    assert.equal(r.state, 'thinking');
    assert.equal(r.bubble, '思考中…');
  });

  it('user + fresh assistant text → done, bubble shows the reply', () => {
    const longReply = '我已经把 bug 修好了，改了三个文件的逻辑';
    const r = deriveState([userMsg('fix', t(10)), assistantMsg(longReply, t(2))], { now: NOW });
    assert.equal(r.state, 'done');
    assert.ok(r.bubble.includes('bug 修好了'));
  });

  it('user + assistant text older than waitingAfter → waiting_input', () => {
    // assistant finished 20s ago, nothing since → it's waiting on you
    const r = deriveState([userMsg('fix', t(30)), assistantMsg('done', t(20))], { now: NOW });
    assert.equal(r.state, 'waiting_input');
    assert.equal(r.bubble, '需要你的输入');
  });

  it('toolCall → working with the tool name in the bubble', () => {
    const r = deriveState([userMsg('run tests', t(5)), toolCallMsg('shell', 'call-1', t(4))], { now: NOW });
    assert.equal(r.state, 'working');
    assert.equal(r.bubble, '正在调用 shell');
    assert.equal(r.pendingToolCalls.length, 1);
    assert.equal(r.pendingToolCalls[0].toolName, 'shell');
  });

  it('toolCall + ok toolResult → thinking (turn handed back to model)', () => {
    const r = deriveState(
      [userMsg('run tests', t(5)), toolCallMsg('shell', 'call-1', t(4)), toolResultMsg('call-1', { at: t(3) })],
      { now: NOW }
    );
    assert.equal(r.state, 'thinking');
    assert.equal(r.pendingToolCalls.length, 0);
  });

  it('concurrent tool calls: second result missing → still working', () => {
    const r = deriveState(
      [
        userMsg('run', t(10)),
        toolCallMsg('read', 'c1', t(9)),
        toolCallMsg('write', 'c2', t(8)),
        toolResultMsg('c1', { at: t(7) }),
      ],
      { now: NOW }
    );
    assert.equal(r.state, 'working');
    assert.equal(r.pendingToolCalls.length, 1);
    assert.equal(r.pendingToolCalls[0].toolCallId, 'c2');
  });

  it('failed toolResult → error, until assistant prose clears the sticky', () => {
    const before = deriveState(
      [
        userMsg('run', t(10)),
        toolCallMsg('shell', 'c1', t(9)),
        toolResultMsg('c1', { at: t(8), isError: true, text: 'command not found' }),
      ],
      { now: NOW }
    );
    assert.equal(before.state, 'error');
    assert.ok(before.bubble.includes('command not found'));

    const after = deriveState(
      [
        userMsg('run', t(20)),
        toolCallMsg('shell', 'c1', t(19)),
        toolResultMsg('c1', { at: t(18), isError: true, text: 'boom' }),
        assistantMsg('我换了个命令重试', t(17)),
      ],
      { now: NOW }
    );
    assert.equal(after.state, 'waiting_input');
    assert.equal(after.errorSticky, false);
  });

  it('new user message clears a previous errorSticky', () => {
    const r = deriveState(
      [
        toolCallMsg('shell', 'c1', t(100)),
        toolResultMsg('c1', { at: t(99), isError: true }),
        userMsg('try again', t(2)),
      ],
      { now: NOW }
    );
    assert.equal(r.state, 'thinking');
    assert.equal(r.errorSticky, false);
  });

  it('no event for longer than idleAfter → idle even if instant state was done', () => {
    // Last assistant text 200s ago — way past waitingAfter, should cool to idle.
    const r = deriveState([userMsg('old task', t(300)), assistantMsg('done', t(200))], { now: NOW });
    assert.equal(r.state, 'idle');
    assert.equal(r.bubble, '空闲');
  });

  it('thresholds can be overridden (e.g. shorter waiting window)', () => {
    // assistant finished 20s ago; default waitingAfter=15 would make it
    // waiting_input, but with waitingAfter=30 it stays "done".
    const r = deriveState([userMsg('x', t(30)), assistantMsg('ok', t(20))], {
      now: NOW,
      thresholds: { waitingAfter: 30_000 },
    });
    assert.equal(r.state, 'done');
  });

  it('pure function: same input → same output twice', () => {
    const msgs = [userMsg('a', t(5)), toolCallMsg('shell', 'c1', t(4))];
    const r1 = deriveState(msgs, { now: NOW });
    const r2 = deriveState(msgs, { now: NOW });
    assert.deepEqual(r1, r2);
  });

  it('exposes default thresholds for callers that want to read them', () => {
    assert.ok(DEFAULT_THRESHOLDS.idleAfter > DEFAULT_THRESHOLDS.waitingAfter);
  });

  // 气泡既给人看也给语音念，所以截断不能停在半个分句上：念「…的时候我来帮」
  // 比念「…的时候」更像坏掉的合成器。
  describe('bubble truncation ends on a clause boundary', () => {
    const longDone = (text) => deriveState([userMsg('go', t(30)), assistantMsg(text, t(2))], { now: NOW });

    it('cuts at the last sentence/clause break inside the window', () => {
      const r = longDone('我把三个适配器都修好了，其中 copilot 的缓存键原来漏了平台，所以一直串味。剩下的是文档。');
      assert.equal(r.state, 'done');
      assert.ok(r.bubble.endsWith('。'), `应该在句号收尾，实际是：${r.bubble}`);
      assert.ok(!r.bubble.includes('…'), '找到边界就不该再补省略号');
      assert.ok(r.bubble.length <= 61, '不能超过原来的 60 字窗口');
    });

    it('falls back to a hard cut with an ellipsis when the only break is too early', () => {
      // 第一个逗号在第 2 个字，往回找它会砍掉大半内容，这时候宁可硬截。
      const r = longDone(`好，${'这是一段没有任何标点的很长的助手回复'.repeat(4)}`);
      assert.equal(r.state, 'done');
      assert.ok(r.bubble.endsWith('…'), `应该硬截并补省略号，实际是：${r.bubble}`);
    });

    it('leaves short text untouched', () => {
      assert.equal(longDone('完成了。').bubble, '完成了。');
    });
  });
});
