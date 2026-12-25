// 共享语音开关的持久化单测。
//
// 这个文件是「浏览器导航栏那枚语音药丸」和「桌宠喇叭按钮」共用的唯一数据源，
// 所以重点覆盖：默认值、部分更新、关掉时连带清掉自动播报、以及磁盘文件被写坏
// 时不能把每个调用方都炸掉（normalizeVoice/normalizeRate 是抛错的）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 这些函数读的是模块级配置（~/.agentxray/voice.json），不能用路径参数注入，
// 所以每例都换一个 AGENTXRAY_VOICE_SETTINGS_FILE，并清掉 require 缓存重新加载。
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-voice-settings-'));
  const file = path.join(dir, 'voice.json');
  const prev = process.env.AGENTXRAY_VOICE_SETTINGS_FILE;
  process.env.AGENTXRAY_VOICE_SETTINGS_FILE = file;
  delete require.cache[require.resolve('../lib/voice-settings.js')];
  delete require.cache[require.resolve('../lib/config.js')];
  try {
    return await fn(file, require('../lib/voice-settings.js'));
  } finally {
    if (prev === undefined) delete process.env.AGENTXRAY_VOICE_SETTINGS_FILE;
    else process.env.AGENTXRAY_VOICE_SETTINGS_FILE = prev;
    delete require.cache[require.resolve('../lib/voice-settings.js')];
    delete require.cache[require.resolve('../lib/config.js')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const { normalizeVoiceSettings, EMPTY_SETTINGS } = require('../lib/voice-settings.js');

test('文件不存在时返回默认值，不抛错', async () => {
  await withTempDir(async (_file, api) => {
    assert.deepEqual(await api.loadVoiceSettings(), EMPTY_SETTINGS);
  });
});

test('旧配置和无效策略默认固定 Edge，允许降级需显式选择', () => {
  assert.equal(normalizeVoiceSettings({ enabled: true }).fallbackPolicy, 'edge-only');
  assert.equal(normalizeVoiceSettings({ fallbackPolicy: 'invalid' }).fallbackPolicy, 'edge-only');
  assert.equal(normalizeVoiceSettings({ fallbackPolicy: 'allow-browser' }).fallbackPolicy, 'allow-browser');
});

test('降级策略持久化并在模块重载后保留，局部更新不改动音色', async () => {
  await withTempDir(async (file, api) => {
    await api.saveVoiceSettings({ enabled: true, name: 'zh-CN-YunxiNeural' });
    const next = await api.patchVoiceSettings({ fallbackPolicy: 'allow-browser' });
    assert.equal(next.fallbackPolicy, 'allow-browser');
    assert.equal(next.name, 'zh-CN-YunxiNeural');
    delete require.cache[require.resolve('../lib/voice-settings.js')];
    const reloaded = require('../lib/voice-settings.js');
    assert.equal((await reloaded.loadVoiceSettings()).fallbackPolicy, 'allow-browser');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fallbackPolicy, 'allow-browser');
    assert.equal((await reloaded.patchVoiceSettings({ enabled: false })).fallbackPolicy, 'allow-browser');
    assert.equal((await reloaded.patchVoiceSettings({ fallbackPolicy: 'invalid' })).fallbackPolicy, 'allow-browser');
    assert.equal((await reloaded.patchVoiceSettings({ fallbackPolicy: 'edge-only' })).fallbackPolicy, 'edge-only');
  });
});

test('保存后能原样读回', async () => {
  await withTempDir(async (_file, api) => {
    const saved = await api.saveVoiceSettings({
      enabled: true,
      auto: true,
      name: 'zh-CN-YunxiNeural',
      rate: '+20%',
      pitch: '-10Hz',
    });
    assert.deepEqual(await api.loadVoiceSettings(), saved);
    assert.equal(saved.enabled, true);
    assert.equal(saved.rate, '+20%');
    assert.equal(saved.pitch, '-10Hz');
  });
});

test('部分更新只改传入的字段', async () => {
  await withTempDir(async (_file, api) => {
    await api.saveVoiceSettings({ enabled: true, auto: true, name: 'zh-CN-YunxiNeural', rate: '+20%' });
    const next = await api.patchVoiceSettings({ rate: '-10%' });
    assert.equal(next.rate, '-10%');
    assert.equal(next.name, 'zh-CN-YunxiNeural', '没传的字段必须保留');
    assert.equal(next.enabled, true);
    assert.equal((await api.loadVoiceSettings()).rate, '-10%', '改动要落盘');
    // 语调单独可改，不带动别的字段。
    const pitched = await api.patchVoiceSettings({ pitch: '+10Hz' });
    assert.equal(pitched.pitch, '+10Hz');
    assert.equal(pitched.rate, '-10%');
    assert.equal(pitched.name, 'zh-CN-YunxiNeural');
  });
});

test('关掉总开关时连带清掉自动播报（否则下次开启会意外开始播）', async () => {
  await withTempDir(async (_file, api) => {
    await api.saveVoiceSettings({ enabled: true, auto: true });
    const next = await api.patchVoiceSettings({ enabled: false });
    assert.equal(next.enabled, false);
    assert.equal(next.auto, false);
  });
});

test('并发部分更新按请求顺序合并，不丢音色和韵律设置', async () => {
  await withTempDir(async (_file, api) => {
    await api.saveVoiceSettings({ enabled: true, auto: true });
    await Promise.all([
      api.patchVoiceSettings({ name: 'zh-CN-YunxiNeural' }),
      api.patchVoiceSettings({ rate: '+10%' }),
      api.patchVoiceSettings({ pitch: '-8Hz' }),
    ]);
    assert.deepEqual(await api.loadVoiceSettings(), {
      version: 1,
      enabled: true,
      auto: true,
      name: 'zh-CN-YunxiNeural',
      rate: '+10%',
      pitch: '-8Hz',
      fallbackPolicy: 'edge-only',
    });
  });
});

test('磁盘文件损坏时退化成默认值，而不是让每个请求都 500', async () => {
  await withTempDir(async (file, api) => {
    fs.writeFileSync(file, '{ 这不是 JSON');
    assert.deepEqual(await api.loadVoiceSettings(), EMPTY_SETTINGS);
  });
});

test('文件里存了非法音色/语速/语调时按默认值处理，不抛 VoiceError', async () => {
  await withTempDir(async (file, api) => {
    fs.writeFileSync(file, JSON.stringify({ enabled: true, name: '不存在的音色', rate: '很快', pitch: '高一点' }));
    const settings = await api.loadVoiceSettings();
    assert.equal(settings.enabled, true, '合法字段要保留');
    assert.equal(settings.name, EMPTY_SETTINGS.name);
    assert.equal(settings.rate, EMPTY_SETTINGS.rate);
    assert.equal(settings.pitch, EMPTY_SETTINGS.pitch);
  });
});

test('语调越界时被夹到 ±50Hz 而不是原样落盘', async () => {
  await withTempDir(async (_file, api) => {
    const saved = await api.saveVoiceSettings({ pitch: '+999Hz' });
    assert.equal(saved.pitch, '+50Hz');
  });
});

test('normalizeVoiceSettings 对非对象输入也稳住', () => {
  assert.deepEqual(normalizeVoiceSettings(null), EMPTY_SETTINGS);
  assert.deepEqual(normalizeVoiceSettings('enabled'), EMPTY_SETTINGS);
});

test('落盘是原子的：写一半就崩不会留下半个 JSON', async () => {
  await withTempDir(async (file, api) => {
    await api.saveVoiceSettings({ enabled: true });
    // 目录里不应残留临时文件。
    const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n !== 'voice.json');
    assert.deepEqual(leftovers, []);
  });
});

test('读取 I/O 错误必须显式失败，不能伪装成默认音色再覆盖配置', async () => {
  await withTempDir(async (file, api) => {
    fs.mkdirSync(file);
    await assert.rejects(api.loadVoiceSettings(), { code: 'EISDIR' });
    await assert.rejects(api.patchVoiceSettings({ enabled: true }), { code: 'EISDIR' });
    assert.equal(fs.statSync(file).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['voice.json']);
  });
});
