// 桌宠播报策略的单测：`cueForState` 是整个「要不要开口 / 念哪句话」的决策，
// 纯函数所以能直接把各种边界摆出来，不需要 Electron 或音频设备。
//
// 覆盖：
//   · 只念消息内容，不念阶段名（done / error 的 bubble）
//   · 过程状态（thinking / working / waiting_input / idle）一声不吭
//   · 同一会话同一句话只念一次；换了内容再念
//   · 去抖窗口内的连续变化会被压掉
//   · 总开关关闭时一声不吭
//   · bubble 为空/纯 markdown 时不念，也不吐空字符串
//   · cleanForSpeech 剥掉代码块、行内代码、链接、标题符号

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  KNOWN_STATES,
  SPEAK_STATES,
  cleanForSpeech,
  cueForState,
  textForClaim,
  previewText,
} = require('../desktop/lib/voice-cue.js');
const { deriveState } = require('../lib/pet-state');

test('textForClaim reads only the accepted fragment preserved through deriveState and cue', () => {
  const timestamp = '2026-11-17T00:00:00Z';
  const state = deriveState(
    [
      { id: 'm1', role: 'assistant', timestamp, content: [{ type: 'text', text: '第一项已完成。' }] },
      { id: 'm2', role: 'assistant', timestamp, content: [{ type: 'text', text: '第二项已修复。' }] },
    ],
    { now: Date.parse(timestamp) }
  );
  const event = { platform: 'codex', sessionId: 's1', ...state.voice };
  const cue = cueForState({ current: { ...state, voice: event } });
  assert.deepEqual(cue.event.fragments, [
    { messageId: 'm1', timestamp, text: '第一项已完成。' },
    { messageId: 'm2', timestamp, text: '第二项已修复。' },
  ]);
  assert.equal(textForClaim(cue.event, ['m2']), '第二项已修复。');
  assert.equal(cue.event.text, '第一项已完成。\n\n第二项已修复。');
});

test('textForClaim keeps legacy single-message and fully accepted aggregate text', () => {
  const single = { messageId: 'm1', text: '**结果正常。**' };
  assert.equal(textForClaim(single, ['m1']), '结果正常。');
  assert.equal(textForClaim(single), '结果正常。');
  assert.equal(textForClaim({ text: '旧事件结果正常。' }), '旧事件结果正常。');
  assert.equal(textForClaim({ text: '旧事件结果正常。' }, []), '旧事件结果正常。');
  assert.equal(
    textForClaim({ messageIds: ['m1', 'm2'], text: '第一项已完成。\n第二项已修复。' }, ['m2', 'm1']),
    '第一项已完成。第二项已修复。'
  );
});

test('textForClaim fails closed for partial legacy aggregates and missing accepted fragments', () => {
  const aggregate = { messageIds: ['m1', 'm2'], text: '第一项已完成。第二项已修复。' };
  assert.equal(textForClaim(aggregate, ['m2']), '');
  assert.equal(textForClaim(aggregate, []), '');
  assert.equal(textForClaim({ messageId: 'm1', text: '第一项已完成。' }, ['m2']), '');
  assert.equal(textForClaim({ ...aggregate, fragments: [] }, ['m2']), '');
  assert.equal(textForClaim({ ...aggregate, fragments: [{ messageId: 'm1', text: '第一项已完成。' }] }, ['m2']), '');
  assert.equal(
    textForClaim({ ...aggregate, fragments: [{ messageId: 'm1', text: '第一项已完成。' }] }, ['m1', 'm2']),
    ''
  );
});

test('textForClaim preserves fragment order and filters progress only after the accepted IDs', () => {
  const event = Object.freeze({
    messageIds: ['m1', 'm2', 'm3'],
    text: '未经筛选的聚合原文不能作为回退。',
    fragments: Object.freeze([
      Object.freeze({ messageId: null, text: '没有 ID 的片段不能混入。' }),
      Object.freeze({ messageId: 'm1', text: '第一项已完成。' }),
      Object.freeze({ messageId: 'm2', text: '正在检查。' }),
      Object.freeze({ messageId: 'm3', text: '**第三项已修复。**' }),
    ]),
  });
  assert.equal(textForClaim(event, ['m3', 'm1', 'm3']), '第一项已完成。第三项已修复。');
  assert.equal(textForClaim(event, ['m2']), '');
  assert.equal(textForClaim(event, []), '');
  assert.equal(textForClaim(event, ['unknown']), '');
  assert.equal(textForClaim(event, ['m1', 'unknown']), '');
});

test('textForClaim rejects unusable grant and fragment maps without reading aggregate text', () => {
  const event = { messageIds: ['m1', 'm2'], text: '未获准的原文。' };
  assert.equal(textForClaim(event, null), '');
  assert.equal(textForClaim(event, ['']), '');
  assert.equal(textForClaim({ text: '未获准的原文。', fragments: {} }, []), '');
  assert.equal(textForClaim({ ...event, fragments: [{ messageId: 'm2' }] }, ['m2']), '');
});

test('textForClaim rejects accepted IDs outside the original event even when fragments match', () => {
  const event = {
    messageIds: ['m1', 'm2'],
    text: '第一项已完成。第二项已修复。',
    fragments: [
      { messageId: 'm1', text: '第一项已完成。' },
      { messageId: 'm2', text: '第二项已修复。' },
      { messageId: 'unknown', text: '协议错误片段不可播报。' },
    ],
  };
  assert.equal(textForClaim(event, ['unknown']), '');
  assert.equal(textForClaim(event, ['m2', 'unknown']), '');
  assert.equal(textForClaim(event, ['m2']), '第二项已修复。');
  assert.equal(textForClaim({ ...event, messageIds: undefined, messageId: 'm1' }, ['unknown']), '');
  assert.equal(textForClaim({ ...event, messageIds: undefined }, ['unknown']), '');
});

test('状态表与 pet-state 对齐，done / error / waiting_input 会出声', () => {
  assert.deepEqual([...KNOWN_STATES].sort(), ['done', 'error', 'idle', 'thinking', 'waiting_input', 'working']);
  assert.deepEqual([...SPEAK_STATES].sort(), ['done', 'error', 'waiting_input']);
});

test('done 念助手说的那句话，而不是「已完成」', () => {
  const cue = cueForState({
    current: { state: 'done', sessionId: 's1', bubble: '语音改成念消息内容了，重启桌宠生效。' },
  });
  assert.equal(cue.speak, true);
  assert.equal(cue.text, '语音改成念消息内容了，重启桌宠生效。');
  assert.equal(cue.text.includes('已完成'), false, '不能退回阶段名');
  assert.equal(cue.key, 's1:语音改成念消息内容了，重启桌宠生效。');
});

test('done 只有进度句时不播报', () => {
  const cue = cueForState({
    current: { state: 'done', sessionId: 's1', bubble: '正在运行测试。' },
  });
  assert.equal(cue.speak, false);
  assert.equal(cue.reason, 'no-content');
});

test('error 念报错内容', () => {
  const cue = cueForState({ current: { state: 'error', sessionId: 's1', bubble: 'TypeError: x is not a function' } });
  assert.equal(cue.speak, true);
  assert.equal(cue.text, 'TypeError: x is not a function');
});

test('过程状态一声不吭：思考中 / 正在调用工具 / 等你确认', () => {
  for (const state of ['thinking', 'working', 'waiting_input']) {
    const cue = cueForState({ current: { state, sessionId: 's1', bubble: '正在调用 bash' } });
    assert.equal(cue.speak, false, `${state} 不该开口`);
    assert.equal(cue.reason, 'process-only');
    assert.equal(cue.text, '');
  }
});

test('idle 永不播报', () => {
  const cue = cueForState({ current: { state: 'idle', sessionId: 's1', bubble: '空闲' } });
  assert.equal(cue.speak, false);
  assert.equal(cue.reason, 'ignored-state');
});

test('同一会话同一句话重复推帧只念一次', () => {
  const text = '改完了。';
  const last = { key: `s1:${text}`, state: 'done' };
  const cue = cueForState({ current: { state: 'done', sessionId: 's1', bubble: text }, last });
  assert.equal(cue.speak, false);
  assert.equal(cue.reason, 'duplicate');
});

test('waiting_input uses the full event text and stable message identity', () => {
  const cue = cueForState({
    current: {
      state: 'waiting_input',
      voice: { platform: 'codex', agent: 'a', sessionId: 's', messageId: 'm1', text: '真实回复。' },
      bubble: '需要你的输入',
    },
  });
  assert.equal(cue.speak, true);
  assert.equal(cue.text, '真实回复。');
  assert.deepEqual(cue.event, {
    platform: 'codex',
    agent: 'a',
    sessionId: 's',
    messageId: 'm1',
    text: '真实回复。',
  });
  assert.equal(cue.key, 'codex:a:s:m1');
});

test('同一句话换个状态（done → waiting_input 冷却）不会重念', () => {
  const text = '等待部署确认。';
  const last = { key: `s1:${text}`, state: 'done' };
  // 即便 waiting_input 将来被允许出声，去重键也只看内容，不会重念一遍
  assert.equal(cueForState({ current: { state: 'waiting_input', sessionId: 's1', bubble: text }, last }).speak, false);
});

test('同一会话产生了新内容就再念一次', () => {
  const last = { key: 's1:第一步做完了。', state: 'done' };
  const cue = cueForState({ current: { state: 'done', sessionId: 's1', bubble: '第二步也做完了。' }, last });
  assert.equal(cue.speak, true);
  assert.equal(cue.text, '第二步也做完了。');
});

test('不同会话说同一句话各念一次', () => {
  const last = { key: 's1:改完了。', state: 'done' };
  const cue = cueForState({ current: { state: 'done', sessionId: 's2', bubble: '改完了。' }, last });
  assert.equal(cue.speak, true);
});

test('bubble 为空或只有空白时不念（纯工具调用的一轮没什么可说）', () => {
  for (const bubble of [undefined, '', '   ', '\n\n']) {
    const cue = cueForState({ current: { state: 'done', sessionId: 's1', bubble } });
    assert.equal(cue.speak, false, `bubble=${JSON.stringify(bubble)}`);
    assert.equal(cue.reason, 'no-content');
    assert.equal(cue.text, '');
  }
});

test('去抖窗口内的连续变化被压掉，过了窗口再放行', () => {
  const base = { current: { state: 'done', sessionId: 's1', bubble: '改完了。' }, lastSpokenAt: 1000, minGapMs: 1200 };
  assert.equal(cueForState({ ...base, now: 1500 }).reason, 'throttled');
  assert.equal(cueForState({ ...base, now: 2500 }).speak, true);
});

test('总开关关闭时直接不说话', () => {
  const cue = cueForState({ enabled: false, current: { state: 'error', sessionId: 's1', bubble: '出错了' } });
  assert.equal(cue.speak, false);
  assert.equal(cue.reason, 'disabled');
});

test('没有 sessionId 时用文本兜底，且不会误判成同一会话', () => {
  const first = cueForState({ current: { state: 'done', bubble: '改完了。' } });
  assert.equal(first.key, 'text:改完了。');
  assert.equal(first.speak, true);
});

test('念出来的内容剥掉 markdown：代码块跳过、行内代码留字、链接留文字', () => {
  assert.equal(
    cleanForSpeech('## 完成\n- 改了 `voice-cue.js`\n- 见 [PR](http://x)\n```js\nconst a = 1;\n```'),
    '完成 改了 voice-cue.js 见 PR'
  );
  assert.equal(cleanForSpeech('被截断的 ```js\nconst a = 1;'), '被截断的');
  assert.equal(cleanForSpeech(undefined), '');
  assert.equal(cleanForSpeech('  **加粗**  结论  '), '加粗 结论');
});

test('cleanForSpeech 剥掉有序列表的序号（念出来是噪音）', () => {
  // 「1. 2. 3.」念出来是「一 二 三」或者干脆是「点」，都不像人说话。
  assert.equal(cleanForSpeech('1. 先跑测试\n2. 再改代码\n3. 最后提交'), '先跑测试 再改代码 最后提交');
  assert.equal(cleanForSpeech('1、中文顿号也常见'), '中文顿号也常见');
  assert.equal(cleanForSpeech('1) 括号序号'), '括号序号');
  // 句子中间的数字不能被吃掉——那是内容。
  assert.equal(cleanForSpeech('等了 1. 秒'), '等了 1. 秒');
});

test('试听文案跟随开关状态', () => {
  assert.match(previewText(true), /已开启/);
  assert.match(previewText(false), /已关闭/);
});

test('桌宠 renderer 启动时主动同步共享语音开关，避免丢失早到的 pet:voice', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'pet.js'), 'utf8');
  const listener = src.search(/window\s*\.\s*pet\s*\.\s*onVoice\s*\(/);
  assert.ok(listener >= 0, '找不到语音状态监听器');
  const syncOffset = src.slice(listener).search(/window\s*\.\s*pet\s*\.\s*getVoice\s*\(/);
  assert.ok(syncOffset > 0, 'renderer 必须在注册监听器后主动读取共享开关');
  const sync = listener + syncOffset;
  assert.match(src.slice(listener, sync + 240), /voiceStateRevision/);
  assert.match(src.slice(sync, sync + 420), /voiceEnabled = settings\?\.enabled === true/);
});

test('桌宠 renderer 先停止旧音频再写入新 playback token，避免新 token 被误报 cancelled', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'pet.js'), 'utf8');
  const start = src.indexOf('function playVoice(payload)');
  assert.ok(start >= 0, '找不到 playVoice');
  const body = src.slice(start, src.indexOf('\n  window.pet.onVoice(', start));
  assert.ok(
    body.indexOf('stopVoiceAudio();') < body.indexOf('voicePlaybackToken = typeof payload.playbackToken'),
    '停止旧音频必须先于写入新 token'
  );
});

test('桌宠 renderer 回报实际引擎与实际音色，便于区分 Edge 和浏览器降级', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'pet.js'), 'utf8');
  assert.match(src, /engine:\s*'edge'/);
  assert.match(src, /engine:\s*'browser'/);
  assert.match(src, /voice:\s*voice\?\.voiceURI \|\| voice\?\.name \|\| utter\.lang/);
});

// 纯模块的单元测试保证不了「调用方真的把内容传进来了」——main.js 漏传 bubble
// 时，cueForState 会判定 no-content 一声不吭，进程不报错、日志一片安静，
// 只能靠人耳朵发现。这条源码契约把它变回红灯。
test('main.js 的 maybeSpeakState 把 bubble 传进 cueForState（漏传则内容播报彻底失效）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  const start = src.indexOf('async function maybeSpeakState');
  assert.ok(start > 0, '找不到 maybeSpeakState');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(body, /cueForState\(/, '没调用 cueForState');
  assert.match(
    body,
    /current:\s*(?:session|event\s*\?\s*\{\s*\.\.\.session)/,
    '必须把每个 session 传进去，不能只读首个会话'
  );
  assert.match(body, /voice:\s*petState\?\.voice/, '单会话回退路径必须把 voice 传进去');
});
