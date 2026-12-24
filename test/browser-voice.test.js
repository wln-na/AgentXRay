// 浏览器兜底音色的选择规则。
//
// 这条链路上原来的 bug 是「兜底完全不挑音色」：只设 utter.lang='zh-CN'，于是
// macOS 用系统默认的 Tingting 念——几十年前的拼接音色，实测比 Sandy 慢约 30%、
// 24 段对数谱失真 0.336 vs 0.269。用户听到的「语调僵硬」主要来自这里。
//
// 同一套规则有两份实现，必须逐条对齐：
//   · frontend/src/lib/browserVoice.ts（浏览器 UI）
//   · desktop/lib/browser-voice.js（桌宠渲染进程是 classic script，没有 import）
// 所以每例都对两个实现跑同一个断言，改规则时漏改一边会当场红。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const pure = require('../public/js/pure.js');
const petVoice = require('../desktop/lib/browser-voice.js');

// [标签, 实现]：两个实现都导出了同名函数，用例体可以完全共用。
const IMPLEMENTATIONS = [
  ['frontend', pure],
  ['desktop', petVoice],
];

function voice(name, lang, localService = true) {
  return { name, lang, localService };
}

// macOS 上真实存在的一组音色（名字按 WebKit 的写法，带括号后缀）。
const MAC_ZH = [
  voice('Tingting (Chinese (China mainland))', 'zh-CN'),
  voice('Meijia (Chinese (Taiwan))', 'zh-TW'),
  voice('Sandy (Chinese (China mainland))', 'zh-CN'),
  voice('Flo (Chinese (China mainland))', 'zh-CN'),
];
const MAC_EN = [voice('Samantha (English (US))', 'en-US'), voice('Alex (English (US))', 'en-US')];

for (const [label, mod] of IMPLEMENTATIONS) {
  test(`${label}: 中文文本挑 Sandy 而不是系统默认的 Tingting`, () => {
    const picked = mod.pickBrowserVoice(MAC_ZH, '任务已经跑完了');
    assert.ok(picked, '应该选中一个音色');
    assert.match(picked.name, /Sandy/, 'Sandy 在优先名单最前面');
    assert.doesNotMatch(picked.name, /Tingting/, 'Tingting 是必须避开的那个');
  });

  test(`${label}: 名单外的音色也不选被屏蔽的那批`, () => {
    // 只剩 Tingting / Meijia 时宁可不选（交给系统），也不能主动选它们。
    const only = [voice('Tingting', 'zh-CN'), voice('Meijia', 'zh-TW')];
    assert.equal(mod.pickBrowserVoice(only, '你好'), null);
  });

  test(`${label}: 带 locale 后缀的名字也能识别（Electron/WebKit 会加括号）`, () => {
    assert.ok(mod.pickBrowserVoice([voice('Sandy (Chinese (China mainland))', 'zh-CN')], '你好'));
    assert.ok(mod.pickBrowserVoice([voice('Sandy', 'zh-CN')], '你好'), 'Chromium 报纯名字');
  });

  test(`${label}: 名字大小写不敏感`, () => {
    assert.match(mod.pickBrowserVoice([voice('SANDY', 'zh-CN')], '你好').name, /SANDY/i);
    assert.match(mod.pickBrowserVoice([voice('sandy', 'zh-CN')], '你好').name, /sandy/i);
  });

  test(`${label}: 英文文本走英文名单，不会选中中文音色`, () => {
    const picked = mod.pickBrowserVoice([...MAC_ZH, ...MAC_EN], 'the task is done');
    assert.ok(picked);
    assert.match(picked.name, /Samantha/, '英文优先名单第一位');
  });

  test(`${label}: 没有同语族的音色时返回 null，而不是塞一个错语言的`, () => {
    assert.equal(mod.pickBrowserVoice(MAC_EN, '任务已经跑完了'), null);
    assert.equal(mod.pickBrowserVoice(MAC_ZH, 'the task is done'), null);
  });

  test(`${label}: 空列表返回 null（引擎还没枚举完）`, () => {
    assert.equal(mod.pickBrowserVoice([], '你好'), null);
    assert.equal(mod.pickBrowserVoice(null, '你好'), null);
    assert.equal(mod.pickBrowserVoice(undefined, '你好'), null);
  });

  test(`${label}: 名单外时优先本地音色（离线可用、延迟低）`, () => {
    // 三个都不在名单里，所以走到 localService 那一层。
    const picked = mod.pickBrowserVoice(
      [
        voice('Zulu Remote', 'en-US', false),
        voice('Yankee Remote', 'en-US', false),
        voice('Xray Local', 'en-US', true),
      ],
      'hello'
    );
    assert.equal(picked.name, 'Xray Local');
    assert.equal(picked.localService, true);
  });

  test(`${label}: isChineseText 认得中英文`, () => {
    assert.equal(mod.isChineseText('任务完成'), true);
    assert.equal(mod.isChineseText('任务 done'), true);
    assert.equal(mod.isChineseText('task done'), false);
    assert.equal(mod.isChineseText(''), false);
    assert.equal(mod.isChineseText(null), false);
  });

  test(`${label}: rateToMultiplier 把 ±N% 换成 speechSynthesis 的倍率`, () => {
    assert.equal(mod.rateToMultiplier('+0%'), 1);
    assert.equal(mod.rateToMultiplier('-25%'), 0.75);
    assert.equal(mod.rateToMultiplier('+50%'), 1.5);
    // 越界要夹住：speechSynthesis 收到 0 或负数会静音。
    assert.equal(mod.rateToMultiplier('-100%'), 0.5);
    assert.equal(mod.rateToMultiplier('+500%'), 2);
    // 认不出来的输入退回 1，不能把一句话变成静音。
    assert.equal(mod.rateToMultiplier(undefined), 1);
    assert.equal(mod.rateToMultiplier('fast'), 1);
  });

  test(`${label}: pitchToMultiplier 把 ±N Hz 换成倍率，并夹在 0.5–2`, () => {
    assert.equal(mod.pitchToMultiplier('+0Hz'), 1);
    assert.equal(mod.pitchToMultiplier('-10Hz'), 0.95);
    assert.equal(mod.pitchToMultiplier('+20Hz'), 1.1);
    // 3 位以内但已经越界，靠 clamp 收回来。
    assert.equal(mod.pitchToMultiplier('+300Hz'), 2);
    assert.equal(mod.pitchToMultiplier('-300Hz'), 0.5);
    // 超出形状（4 位数字）当非法输入，退回 1 而不是静音。
    assert.equal(mod.pitchToMultiplier('+1000Hz'), 1);
    assert.equal(mod.pitchToMultiplier(undefined), 1);
    assert.equal(mod.pitchToMultiplier('high'), 1);
  });

  test(`${label}: 两个实现导出的名单是同一份`, () => {
    assert.deepEqual(mod.PREFERRED_ZH, ['sandy', 'flo', 'shelley', 'eddy']);
    assert.deepEqual(mod.BLOCKED, ['tingting', 'meijia']);
    assert.ok(mod.PREFERRED_EN.includes('samantha'));
  });
}

test('两个实现的行为完全一致（同一组输入逐例比对）', () => {
  const cases = [
    [[], '你好'],
    [[voice('Tingting', 'zh-CN')], '你好'],
    [MAC_ZH, '你好'],
    [MAC_EN, 'hello'],
    [[...MAC_ZH, ...MAC_EN], '混合 text'],
  ];
  for (const [voices, text] of cases) {
    const a = pure.pickBrowserVoice(voices, text);
    const b = petVoice.pickBrowserVoice(voices, text);
    assert.equal(a?.name ?? null, b?.name ?? null, `输入 ${text} 时两个实现必须选中同一个`);
  }
});

// 源码契约：渲染层真的把 voice/rate/pitch 写到了 utterance 上。
// 这些是 DOM API，node 里跑不了，只能守住「代码还在」。
test('桌宠渲染层把选中的音色和韵律写到 utterance 上', () => {
  const source = require('node:fs').readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'pet.js'), 'utf8');
  assert.match(source, /pickBrowserVoice\(voices, text\)/, '必须调用音色选择');
  assert.match(source, /utter\.voice = voice/, '必须真的设置 voice');
  assert.match(source, /utter\.rate = .*rateToMultiplier/, '必须把语速传下去');
  assert.match(source, /utter\.pitch = .*pitchToMultiplier/, '必须把语调传下去');
  assert.doesNotMatch(source, /utter\.lang = 'zh-CN';\s*\n\s*window\.speechSynthesis\.speak/, '旧写法必须消失');
});

test('桌宠渲染层的脚本按顺序加载了音色模块', () => {
  const html = require('node:fs').readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'index.html'), 'utf8');
  const voiceAt = html.indexOf('browser-voice.js');
  const petAt = html.indexOf('pet.js');
  assert.ok(voiceAt > -1, 'index.html 必须加载 browser-voice.js');
  assert.ok(petAt > -1, 'index.html 必须加载 pet.js');
  assert.ok(voiceAt < petAt, 'browser-voice.js 必须在 pet.js 之前，否则运行时拿不到函数');
});

test('浏览器端 speakText 把音色和韵律交给兜底', () => {
  const source = require('node:fs').readFileSync(
    path.join(__dirname, '..', 'frontend', 'src', 'lib', 'voice.ts'),
    'utf8'
  );
  assert.match(source, /pickBrowserVoice\(/, '必须调用音色选择');
  assert.match(source, /utterance\.voice = /, '必须真的设置 voice');
  assert.match(source, /utterance\.rate = rateToMultiplier/, '必须把语速传下去');
  assert.match(source, /utterance\.pitch = pitchToMultiplier/, '必须把语调传下去');
});
