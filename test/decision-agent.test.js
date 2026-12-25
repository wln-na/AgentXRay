const test = require('node:test');
const assert = require('node:assert/strict');

const {
  composeDecisionContext,
  evaluateApprovalGate,
  normalizeDecisionAgentResult,
  requestDecisionAgent,
  decisionEvidence,
} = require('../lib/decision-agent');

function workItem(overrides = {}) {
  return {
    work_item_id: 'work-item-test',
    title: '修复测试',
    objective: '完成当前任务',
    kind: 'unfinished_task',
    progress: 'running',
    current_state: '已有实现，测试失败',
    recommended_action: '修复失败测试',
    completed: ['实现基础逻辑'],
    pending: ['修复测试'],
    blockers: [],
    confidence: 'high',
    session_refs: [{ platform: 'codex', session_id: 'session-1', agent: null, lifecycle: 'active' }],
    ...overrides,
  };
}

function target() {
  return {
    platform: 'codex',
    agent: null,
    session_id: 'session-1',
    title: '测试会话',
    cwd: '/repo',
  };
}

test('approval gate auto-approves only verified ordinary implementation decisions', () => {
  const decision = normalizeDecisionAgentResult({
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '运行测试并修复失败',
    recommended_next_step: { title: '修复测试' },
  });
  const gate = evaluateApprovalGate(decision, workItem());
  assert.equal(gate.approval_required, false);
  assert.equal(gate.risk_level, 'low');
  assert.deepEqual(gate.reasons, []);
});

test('approval gate requires a human for protected decisions, uncertainty and risky prompts', () => {
  const cases = [
    {
      decision: { status: 'ready', decision_type: 'production_or_destructive', final_prompt: '部署到生产' },
      reason: 'decision_type:production_or_destructive',
    },
    {
      decision: { status: 'needs_user_decision', decision_type: 'explicit_human_gate', final_prompt: '继续' },
      reason: 'status:needs_user_decision',
    },
    {
      decision: { status: 'ready', decision_type: 'ordinary_implementation', final_prompt: 'git push origin main' },
      reason: 'prompt_git_remote_write',
    },
    {
      decision: {
        status: 'ready',
        decision_type: 'ordinary_implementation',
        final_prompt: '继续实现',
        needs_user_confirmation: ['确认是否扩大范围'],
      },
      reason: 'needs_user_confirmation',
    },
    {
      decision: {
        status: 'ready',
        decision_type: 'ordinary_implementation',
        final_prompt: '继续实现',
        context_available: false,
      },
      reason: 'decision_context_incomplete',
    },
  ];
  for (const entry of cases) {
    const gate = evaluateApprovalGate(normalizeDecisionAgentResult(entry.decision), workItem());
    assert.equal(gate.approval_required, true, entry.reason);
    assert.ok(gate.reasons.includes(entry.reason), `${entry.reason} missing from ${gate.reasons.join(',')}`);
  }
});

test('completed decisions without a follow-up prompt terminate without approval', () => {
  const decision = normalizeDecisionAgentResult({
    status: 'completed',
    decision_type: 'ordinary_implementation',
    final_prompt: '',
  });
  const gate = evaluateApprovalGate(decision, workItem({ progress: 'completed' }));
  assert.equal(gate.terminal, true);
  assert.equal(gate.approval_required, false);
});

test('decision context contains both Work Item and Executor session evidence', () => {
  const context = composeDecisionContext({
    workItem: workItem(),
    target: target(),
    sessionContext: 'assistant: tests are failing',
  });
  assert.match(context, /WORK_ITEM/);
  assert.match(context, /work-item-test/);
  assert.match(context, /EXECUTOR_SESSION/);
  assert.match(context, /session-1/);
  assert.match(context, /tests are failing/);
});

test('unknown Decision Agent status fails closed into a human gate', () => {
  const decision = normalizeDecisionAgentResult({ status: 'mystery', decision_type: 'ordinary_implementation' });
  const gate = evaluateApprovalGate(decision, workItem());
  assert.equal(decision.invalid, true);
  assert.equal(decision.status, 'insufficient_context');
  assert.equal(gate.approval_required, true);
  assert.ok(gate.reasons.includes('invalid_decision_response'));
});

const input = {
  target: { ...target(), platform: 'claude-code', cwd: '/Users/example/private' },
  workItem: workItem({
    title: 'password=synthetic-value',
    session_refs: [{ platform: 'codex', session_id: 'unrelated-session' }],
  }),
  sessionContext: decisionEvidence([
    { role: 'user', content: [{ type: 'text', text: 'Fix the parser' }] },
    { role: 'assistant', phase: 'analysis', content: [{ type: 'text', text: 'private reasoning' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'raw tool output' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Tests failed. api_key=synthetic-value' }] },
  ]),
};
const loadConfig = async () => ({
  routes: { sessionTasks: 'analysis' },
  profiles: { analysis: { type: 'openai-compatible', baseUrl: 'http://localhost/v1', model: 'fixture' } },
});
const valid = {
  status: 'ready',
  decision_type: 'ordinary_implementation',
  final_prompt: '修复失败测试',
  recommendation_reason: '测试失败',
  evidence: [0, 3],
  missing: [],
  conflicts: [],
  needs_user_confirmation: [],
  clarifying_questions: [],
  out_of_scope_suggestions: [],
};

test('local decision binds sanitized executor evidence and work state to the configured analysis model', async () => {
  const calls = [];
  const result = await requestDecisionAgent(input, {
    loadConfig,
    runModel: async (...args) => {
      calls.push(args);
      return { content: JSON.stringify(valid) };
    },
    timeoutMs: 1234,
  });
  assert.equal(calls.length, 1);
  const [profile, prompt, timeout, options] = calls[0];
  assert.equal(profile.model, 'fixture');
  assert.equal(timeout, 1234);
  assert.equal(options.redirect, 'error');
  assert.match(prompt, /claude-code/);
  assert.match(prompt, /完成当前任务/);
  assert.match(prompt, /Fix the parser/);
  assert.doesNotMatch(prompt, /private|synthetic-value|raw tool output|unrelated-session/);
  assert.equal(result.ok, true);
  assert.equal(result.context_available, true);
  assert.deepEqual(result.decision.evidence, ['message:0', 'message:3']);
  assert.equal(
    evaluateApprovalGate(normalizeDecisionAgentResult(result.decision), workItem()).approval_required,
    false
  );
});

test('empty evidence, invalid output, invented citations and authority fields never supply an executable prompt', async () => {
  const noContext = await requestDecisionAgent({ ...input, sessionContext: [] }, { loadConfig: assert.fail });
  assert.equal(noContext.context_available, false);
  for (const content of [
    'broken',
    JSON.stringify({ ...valid, evidence: [42] }),
    JSON.stringify({ ...valid, approval_required: false }),
    JSON.stringify({ ...valid, needs_user_confirmation: true }),
    JSON.stringify({ ...valid, final_prompt: 'password=synthetic-value' }),
    JSON.stringify({ ...valid, target: { platform: 'codex' } }),
  ]) {
    const result = await requestDecisionAgent(input, { loadConfig, runModel: async () => ({ content }) });
    assert.equal(result.context_available, false);
    assert.equal(result.decision.final_prompt, '');
    assert.equal(
      evaluateApprovalGate(normalizeDecisionAgentResult(result.decision), workItem()).approval_required,
      true
    );
  }
  const oldShape = normalizeDecisionAgentResult({
    status: 'ready',
    decision_type: 'ordinary_implementation',
    recommended_next_step: { prompt: 'continue' },
  });
  assert.equal(oldShape.final_prompt, '');
  assert.equal(evaluateApprovalGate(oldShape, workItem()).approval_required, true);
});

test('missing model, timeout and backend errors stop without leaking upstream details or falling back', async () => {
  for (const activeProfile of ['', 'claude-cli']) {
    const result = await requestDecisionAgent(input, {
      loadConfig: async () => ({ activeProfile }),
      runModel: assert.fail,
    });
    assert.equal(result.code, 'decision_agent_unavailable');
  }
  for (const [name, code] of [
    ['AbortError', 'decision_agent_timeout'],
    ['Error', 'decision_agent_failed'],
  ]) {
    const result = await requestDecisionAgent(input, {
      loadConfig,
      runModel: async () => {
        throw Object.assign(new Error('sensitive upstream text'), { name });
      },
    });
    assert.equal(result.code, code);
    assert.doesNotMatch(result.message, /sensitive/);
  }
});

test('server advances from the selected fixture through the configured model to local approval', async (t) => {
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const { startServer, getJson, sendJson } = require('./helpers');
  const model = require('express')();
  model.use(require('express').json());
  const prompts = [];
  model.post('/v1/chat/completions', (req, res) => {
    const prompt = req.body.messages[0].content;
    prompts.push(prompt);
    const context = JSON.parse(prompt.split('\n').at(-1));
    const content = JSON.stringify({
      ...valid,
      evidence: [context.SESSION_CONTEXT.at(-1).ref],
      final_prompt: 'git push origin main',
    });
    res.json({ choices: [{ message: { content } }] });
  });
  const server = model.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const sessionId = '01900000-0000-7000-8000-000000000001';
  const srv = await startServer(
    { AXR_TURN_WATCH: '0', CODEX_APP_SERVER_SOCKET: '/nonexistent/fixture.sock', CODEX_STATE_DB: '' },
    {
      prepareHome: async (home) => {
        const root = path.join(home, '.agentxray');
        await fsp.mkdir(path.join(root, 'analysis'), { recursive: true });
        await fsp.writeFile(
          path.join(root, 'llm.json'),
          JSON.stringify({
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            model: 'fixture',
          })
        );
        await fsp.writeFile(
          path.join(root, 'analysis', `session-tasks-codex-${sessionId}.json`),
          JSON.stringify({
            platform: 'codex',
            sessionId,
            source: 'llm',
            generatedAt: '2026-11-17T08:00:00.000Z',
            tasks: [
              {
                key: 'fixture',
                title: 'Inspect parser',
                status: 'pending',
                source: 'llm',
                confidence: 'high',
                reason: 'Checks pending',
                statusMessageId: 'fixture-user-1',
                evidenceMessageIds: ['fixture-user-1'],
              },
            ],
          })
        );
      },
    }
  );
  t.after(srv.stop);
  const listed = await getJson(srv.base, '/api/work-items');
  const item = listed.items.find(
    (entry) => entry.kind === 'unfinished_task' && entry.session_refs.some((ref) => ref.session_id === sessionId)
  );
  assert.ok(item);
  const url = `/api/work-items/${item.work_item_id}`;
  const body = {
    platform: 'codex',
    session_id: sessionId,
    confirmation: listed.snapshot_version,
    idempotency_key: 'fixture',
  };
  const result = await sendJson(srv.base, 'POST', `${url}/advance`, body);
  assert.equal(result.status, 'awaiting_approval');
  assert.ok(result.approval.approval_reasons.includes('prompt_git_remote_write'));
  assert.equal(result.approval.target.session_id, sessionId);
  assert.equal(result.approval.approval_url, `${url}/approvals/${result.approval.handoff_id}/approve`);
  assert.equal((await sendJson(srv.base, 'POST', `${url}/advance`, body)).idempotent, true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /duplicate handled/);
  assert.doesNotMatch(prompts[0], /fixture-file.txt|zebra-token|project-alpha/);
  const history = await getJson(srv.base, `${url}/history`);
  assert.equal(history.decisions.length, 1);
  assert.doesNotMatch(JSON.stringify(history), /duplicate handled|SESSION_CONTEXT/);
});
