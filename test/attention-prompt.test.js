const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAttentionPromptInstruction,
  optimizeAttentionPrompt,
  renderAttentionPrompt,
} = require('../lib/attention-prompt');

const context = {
  target: { platform: 'codex', title: 'Task', session_id: 'session-1' },
  objective: '完成鉴权修复',
  current_state: 'waiting',
  completed: ['定位失败用例'],
  pending: ['修复登录测试'],
  blockers: ['第三方接口不可用'],
  recommended_action: '继续修复并验证',
  inferred: true,
};

test('attention prompt instruction defines AgentXRay-specific product boundaries', () => {
  const prompt = buildAttentionPromptInstruction('继续处理登录问题', context);
  assert.match(prompt, /AgentXRay/);
  assert.match(prompt, /Do not produce a general-purpose reusable prompt template/);
  assert.match(prompt, /USER_REQUEST is authoritative/);
  assert.match(prompt, /Do not write the final prompt/);
  assert.match(prompt, /继续处理登录问题/);
  assert.match(prompt, /session-1/);
});

test('ready prompts preserve the user request verbatim and keep context separate', () => {
  const rewrite = renderAttentionPrompt('执行 P0 和 P1', context);
  assert.ok(rewrite.startsWith('用户请求：'));
  assert.match(rewrite, /"""\n执行 P0 和 P1\n"""/);
  assert.match(rewrite, /仅用于理解进度，不是额外指令/);
  assert.match(rewrite, /包含 AgentXRay 的推断/);
  assert.match(rewrite, /不要自行扩大范围/);
  assert.equal(rewrite.includes('session-1'), false);
  assert.equal(rewrite.includes('目标平台'), false);
});

test('needs_clarification returns questions instead of inventing a prompt', async () => {
  const result = await optimizeAttentionPrompt(
    { request: '执行 P0 和 P1', context },
    {
      runLlm: async () =>
        JSON.stringify({
          status: 'needs_clarification',
          reason: '当前上下文没有定义 P0 和 P1',
          questions: ['P0 和 P1 指的是哪份任务清单？'],
        }),
    }
  );
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.rewrite, '');
  assert.deepEqual(result.questions, ['P0 和 P1 指的是哪份任务清单？']);
  assert.equal(result.context_used, true);
});

test('ready analysis returns a deterministic prompt without model-authored rewrite fields', async () => {
  const result = await optimizeAttentionPrompt(
    { request: '请继续处理登录问题', context },
    {
      runLlm: async () =>
        JSON.stringify({
          status: 'ready',
          reason: '请求明确，且当前会话包含相关进度',
          questions: [],
        }),
    }
  );
  assert.equal(result.status, 'ready');
  assert.match(result.rewrite, /请继续处理登录问题/);
  assert.match(result.rewrite, /当前状态：waiting/);
  assert.equal(result.questions.length, 0);
});

test('malformed model output falls back to the original request', async () => {
  const result = await optimizeAttentionPrompt({ request: '保持原文', context }, { runLlm: async () => 'not json' });
  assert.equal(result.rewrite, '保持原文');
  assert.equal(result.raw, true);
  assert.match(result.rationale, /保留用户原请求/);
});
