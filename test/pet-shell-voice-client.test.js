// 桌宠语音客户端的请求体构造。
//
// 重点是韵律转发：服务端合成用的音色/语速/语调必须和渲染层 speechSynthesis
// 兜底用的一致，否则「服务端一挂就换个人说话」。原来 buildSpeakRequest 只发
// {text}，服务端只能用自己的默认值，兜底分支更是什么都不知道。

const test = require('node:test');
const assert = require('node:assert/strict');

const { MAX_SPEAK_CHARS, buildSpeakRequest, createVoiceClient } = require('../desktop/lib/voice-client.js');

test('只发 text 时不带任何韵律字段，交给服务端默认值', () => {
  const { path, body } = buildSpeakRequest('  你好  ');
  assert.equal(path, '/api/voice/speak');
  assert.equal(body.text, '你好');
  // 三个字段都不该出现：抄一份默认值到客户端就会和服务端各说各话。
  assert.deepEqual(Object.keys(body), ['text']);
});

test('传入的韵律字段原样转发', () => {
  const { body } = buildSpeakRequest('你好', {
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+10%',
    pitch: '-10Hz',
  });
  assert.equal(body.voice, 'zh-CN-XiaoxiaoNeural');
  assert.equal(body.rate, '+10%');
  assert.equal(body.pitch, '-10Hz');
});

test('空串/空白/非字符串的韵律字段被丢掉，不发给服务端', () => {
  // 服务端对非法形状会抛 bad-request，空串必须在这里就拦住。
  const { body } = buildSpeakRequest('你好', { voice: '  ', rate: '', pitch: null });
  assert.deepEqual(Object.keys(body), ['text']);
  const { body: numeric } = buildSpeakRequest('你好', { pitch: 10 });
  assert.equal(numeric.pitch, undefined, '数字不是协议里的写法');
});

test('文本按 MAX_SPEAK_CHARS 截断，韵律不受影响', () => {
  const { body } = buildSpeakRequest('字'.repeat(MAX_SPEAK_CHARS + 50), { pitch: '+10Hz' });
  assert.equal(body.text.length, MAX_SPEAK_CHARS);
  assert.equal(body.pitch, '+10Hz');
});

test('speak() 把韵律一路送到 HTTP 请求体里', async () => {
  const seen = [];
  const httpRequest = (options, onResponse) => {
    // 客户端用 write() 送 body、end() 收尾，假 transport 必须同形。
    const chunks = [];
    const req = {
      on() {
        return req;
      },
      write(chunk) {
        chunks.push(chunk);
        return true;
      },
      end() {
        seen.push({ path: options.path, body: JSON.parse(chunks.join('') || '{}') });
        const res = {
          statusCode: 200,
          headers: { 'content-type': 'audio/mpeg' },
          on(event, handler) {
            if (event === 'data') handler(Buffer.from('mp3'));
            if (event === 'end') handler();
            return res;
          },
        };
        onResponse(res);
      },
      setTimeout() {
        return req;
      },
      destroy() {},
    };
    return req;
  };
  const client = createVoiceClient({ httpRequest });
  const result = await client.speak('你好', { voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%', pitch: '-10Hz' });
  assert.equal(result.ok, true);
  assert.match(result.audio, /^data:audio\/mpeg;base64,/);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body, {
    text: '你好',
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+10%',
    pitch: '-10Hz',
  });
});

test('synthesis timeout covers the server queue and generation budgets without slowing settings failures', async () => {
  const requests = [];
  const httpRequest = (options, onResponse) => {
    const req = {
      on() {
        return req;
      },
      write() {},
      end() {
        requests.push(options);
        const res = {
          statusCode: 200,
          headers: { 'content-type': options.path.endsWith('/speak') ? 'audio/mpeg' : 'application/json' },
          on(event, fn) {
            if (event === 'data') fn(Buffer.from(options.path.endsWith('/speak') ? 'mp3' : '{}'));
            if (event === 'end') fn();
            return res;
          },
        };
        onResponse(res);
      },
    };
    return req;
  };
  const client = createVoiceClient({ httpRequest });
  await client.getSettings();
  await client.speak('测试结果已经整理。');
  assert.equal(requests[0].timeout, 8000);
  assert.ok(requests[1].timeout > 2 * 25000, 'allow queued and active synthesis to finish');
});
