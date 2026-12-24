// LLM backend abstraction (#14): settings API, OpenAI-compatible endpoint
// path, and the explicit no-backend error. The claude CLI is disabled in
// every test via AGENTXRAY_CLAUDE_BIN pointing at a nonexistent binary, so
// results don't depend on the machine running the suite.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startServer, getJson, sendJson } = require('./helpers');

const NO_CLI = { AGENTXRAY_CLAUDE_BIN: '/nonexistent/claude-cli-disabled' };

// Minimal OpenAI-compatible /chat/completions mock. Records requests.
function startMockOpenAi(replyContent) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization || null, body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: replyContent } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('LLM settings API: defaults, save, key redaction and validation', async () => {
  const { base, stop } = await startServer(NO_CLI);
  try {
    // Fresh home: nothing configured, no claude CLI → backend null
    const initial = await getJson(base, '/api/settings/llm');
    assert.equal(initial.version, 2);
    assert.equal(initial.activeProfile, '');
    assert.deepEqual(initial.profiles, {});
    assert.deepEqual(initial.routes, {});
    assert.equal(initial.baseUrl, '');
    assert.equal(initial.model, '');
    assert.equal(initial.hasApiKey, false);
    assert.equal(initial.backend, null);

    // Save an endpoint; the key must never be echoed back
    const saved = await sendJson(base, 'PUT', '/api/settings/llm', {
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'test-model',
      apiKey: 'sk-secret',
    });
    assert.equal(saved.baseUrl, 'http://127.0.0.1:9/v1');
    assert.equal(saved.model, 'test-model');
    assert.equal(saved.hasApiKey, true);
    assert.equal(saved.backend, 'openai');
    assert.equal('apiKey' in saved, false);

    // Omitted apiKey keeps the stored key
    const kept = await sendJson(base, 'PUT', '/api/settings/llm', {
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'other-model',
    });
    assert.equal(kept.hasApiKey, true);

    // Validation: baseUrl without model, non-http baseUrl
    await sendJson(base, 'PUT', '/api/settings/llm', { baseUrl: 'http://x', model: '' }, 400);
    await sendJson(base, 'PUT', '/api/settings/llm', { baseUrl: 'ftp://x', model: 'm' }, 400);

    // Clearing baseUrl also clears the stored key
    const cleared = await sendJson(base, 'PUT', '/api/settings/llm', { baseUrl: '', model: '' });
    assert.equal(cleared.activeProfile, '');
    assert.deepEqual(cleared.profiles, {});
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.backend, null);
  } finally {
    await stop();
  }
});

test('multiple LLM profiles route different features to different endpoints', async () => {
  const cloud = await startMockOpenAi(JSON.stringify({ rewrite: '云端改写', rationale: '云端' }));
  const local = await startMockOpenAi('local-name\n');
  const { base, stop } = await startServer(NO_CLI);
  try {
    await sendJson(base, 'PUT', '/api/settings/llm', {
      activeProfile: 'local',
      profiles: {
        local: { type: 'openai-compatible', baseUrl: local.base, model: 'qwen-local' },
        cloud: { type: 'openai-compatible', baseUrl: `${cloud.base}/v1`, model: 'cloud-model', apiKey: 'sk-cloud' },
      },
      routes: { promptRewrite: 'cloud', libraryName: 'local' },
    });

    const settings = await getJson(base, '/api/settings/llm');
    assert.equal(settings.activeProfile, 'local');
    assert.deepEqual(settings.routes, { promptRewrite: 'cloud', libraryName: 'local' });
    assert.equal(settings.profiles.cloud.hasApiKey, true);
    assert.equal('apiKey' in settings.profiles.cloud, false);
    assert.equal(settings.routeBackends.promptRewrite, 'openai');
    assert.equal(settings.routeBackends.libraryName, 'openai');

    const cloudRewrite = await sendJson(base, 'POST', '/api/prompts/rewrite', { text: 'fix login' });
    assert.equal(cloudRewrite.rewrite, '云端改写');

    const defaulted = await sendJson(base, 'PUT', '/api/settings/llm', {
      activeProfile: 'local',
      profiles: {
        local: { type: 'openai-compatible', baseUrl: local.base, model: 'qwen-local' },
        cloud: { type: 'openai-compatible', baseUrl: `${cloud.base}/v1`, model: 'cloud-model' },
      },
      routes: { promptRewrite: null },
    });
    assert.deepEqual(defaulted.routes, { libraryName: 'local' });

    const rewrite = await sendJson(base, 'POST', '/api/prompts/rewrite', { text: 'fix login' });
    assert.equal(rewrite.rewrite, 'local-name');
    const name = await sendJson(base, 'POST', '/api/library/suggest-name', { text: 'fix login' });
    assert.equal(name.name, 'local-name');

    assert.equal(cloud.requests.length, 1);
    assert.equal(cloud.requests[0].body.model, 'cloud-model');
    assert.equal(cloud.requests[0].auth, 'Bearer sk-cloud');
    assert.equal(local.requests.length, 2);
    assert.equal(local.requests[0].body.model, 'qwen-local');
  } finally {
    await stop();
    await cloud.close();
    await local.close();
  }
});

test('rewrite goes through a configured OpenAI-compatible endpoint', async () => {
  const reply = JSON.stringify({ rewrite: '改写后的 prompt 内容', rationale: '更明确' });
  const mock = await startMockOpenAi(reply);
  const { base, stop } = await startServer(NO_CLI);
  try {
    await sendJson(base, 'PUT', '/api/settings/llm', {
      baseUrl: `${mock.base}/v1`,
      model: 'mock-model',
      apiKey: 'fixture-api-key',
    });

    const result = await sendJson(base, 'POST', '/api/prompts/rewrite', { text: 'fix the login bug' });
    assert.equal(result.rewrite, '改写后的 prompt 内容');
    assert.equal(result.rationale, '更明确');

    // The mock actually served the request, with auth + model + prompt wired through
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.auth, 'Bearer fixture-api-key');
    assert.equal(req.body.model, 'mock-model');
    assert.ok(req.body.messages[0].content.includes('fix the login bug'));
  } finally {
    await stop();
    await mock.close();
  }
});

test('attention prompt optimization uses its own structured contract', async () => {
  const reply = JSON.stringify({
    status: 'ready',
    reason: '请求明确，且上下文包含 P0/P1',
    questions: [],
  });
  const mock = await startMockOpenAi(reply);
  const { base, stop } = await startServer(NO_CLI);
  try {
    await sendJson(base, 'PUT', '/api/settings/llm', { baseUrl: mock.base, model: 'mock-model' });
    const result = await sendJson(base, 'POST', '/api/attention/prompt/optimize', {
      request: '执行 P0 和 P1',
      context: {
        target: { platform: 'codex', title: 'Task', session_id: 'session-1' },
        current_state: 'waiting',
        pending: ['P0 修复登录', 'P1 补充测试'],
        completed: [],
        blockers: [],
        recommended_action: '继续执行',
      },
    });
    assert.equal(result.status, 'ready');
    assert.match(result.rewrite, /执行 P0 和 P1/);
    assert.match(result.rewrite, /当前会话参考/);
    assert.equal(result.rewrite.includes('session-1'), false);
    assert.equal(result.context_used, true);

    const prompt = mock.requests[0].body.messages[0].content;
    assert.match(prompt, /AgentXRay/);
    assert.match(prompt, /Do not produce a general-purpose reusable prompt template/);
    assert.match(prompt, /Do not write the final prompt/);
    await sendJson(base, 'POST', '/api/attention/prompt/optimize', { context: {} }, 400);
  } finally {
    await stop();
    await mock.close();
  }
});

test('suggest-name uses the endpoint and shapes the reply into a library name', async () => {
  const mock = await startMockOpenAi('Fix Login Bug\n');
  const { base, stop } = await startServer(NO_CLI);
  try {
    await sendJson(base, 'PUT', '/api/settings/llm', { baseUrl: mock.base, model: 'mock-model' });
    const result = await sendJson(base, 'POST', '/api/library/suggest-name', { text: 'please fix login' });
    assert.equal(result.name, 'fix-login-bug');
    // No apiKey configured → no Authorization header sent
    assert.equal(mock.requests[0].auth, null);
  } finally {
    await stop();
    await mock.close();
  }
});

test('no backend configured: rewrite explains itself, suggest-name degrades to null', async () => {
  const { base, stop } = await startServer(NO_CLI);
  try {
    const res = await fetch(`${base}/api/prompts/rewrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'anything' }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'NO_LLM_BACKEND');
    assert.ok(body.error.includes('设置'), 'error carries setup guidance');
    assert.ok(body.error.includes('claude'), 'error mentions the CLI fallback');

    const attentionRes = await fetch(`${base}/api/attention/prompt/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: '继续处理', context: {} }),
    });
    assert.equal(attentionRes.status, 503);
    const attentionBody = await attentionRes.json();
    assert.equal(attentionBody.code, 'NO_LLM_BACKEND');

    // suggest-name keeps its { name: null } contract
    const suggest = await sendJson(base, 'POST', '/api/library/suggest-name', { text: 'anything' });
    assert.equal(suggest.name, null);
  } finally {
    await stop();
  }
});

test('clustering analysis still works without any LLM backend (skipLlm path intact)', async () => {
  const { base, stop } = await startServer(NO_CLI);
  try {
    const analysis = await getJson(base, '/api/prompts/analyze?platform=codex&refresh=1&skipLlm=1');
    assert.equal(analysis.platform, 'codex');
    assert.ok(Array.isArray(analysis.clusters));
    assert.equal(analysis.llmError, null);
  } finally {
    await stop();
  }
});

test('analysis without skipLlm surfaces the no-backend error as llmError, clusters intact', async () => {
  const { base, stop } = await startServer(NO_CLI);
  try {
    const analysis = await getJson(base, '/api/prompts/analyze?platform=codex&refresh=1');
    assert.equal(analysis.platform, 'codex');
    assert.ok(Array.isArray(analysis.clusters));
    assert.ok(String(analysis.llmError || '').includes('未配置 LLM 后端'));
  } finally {
    await stop();
  }
});
