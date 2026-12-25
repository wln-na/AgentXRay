const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const _fsp = require('node:fs/promises');
const os = require('node:os');
const { createRequire } = require('node:module');

const { sweepOnce } = require(path.join(__dirname, 'support', 'stale-home'));

// Sweep leftover scratch dirs from killed runs before creating this run's fresh
// axr-home-* dir (which is seconds old, so the age rule never targets it).
sweepOnce();

// Hermetic HOME bootstrap: must run before the lib/ requires below, because
// lib/config.js captures process.env.HOME at module load. Keeps the codex
// scratch dir (makeTempCodexDir) under os.tmpdir() instead of the real $HOME.
const __axrHome = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-home-'));
process.env.HOME = __axrHome;
process.on('exit', () => fs.rmSync(__axrHome, { recursive: true, force: true }));

const ROOT = path.join(__dirname, '..');
const textUtils = require(path.join(ROOT, 'lib', 'text-utils'));
const llmJson = require(path.join(ROOT, 'lib', 'llm-json'));
const pure = require(path.join(ROOT, 'public', 'js', 'pure.js'));
const config = require(path.join(ROOT, 'lib', 'config'));
const codex = require(path.join(ROOT, 'lib', 'platforms', 'codex'));
const sessionTasks = require(path.join(ROOT, 'lib', 'session-tasks'));
const sessionPagination = require(path.join(ROOT, 'lib', 'session-pagination'));
const fsUtils = require(path.join(ROOT, 'lib', 'fs-utils'));

function sessionTaskPayload(messages, filePath) {
  return {
    session: { filePath: filePath || `/tmp/agentxray-task-${process.pid}-${Date.now()}-${Math.random()}.jsonl` },
    messages,
  };
}

function loadSessionsLib() {
  const { buildSync } = createRequire(path.join(ROOT, 'frontend', 'package.json'))('esbuild');
  const output = buildSync({
    entryPoints: [path.join(ROOT, 'frontend', 'src', 'views', 'sessions', 'lib.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: { '@': path.join(ROOT, 'frontend', 'src') },
  }).outputFiles[0].text;
  const compiled = { exports: {} };
  new Function('module', 'exports', 'require', output)(compiled, compiled.exports, require);
  return compiled.exports;
}

// --- lib/text-utils ---

test('normalizePromptText collapses whitespace and trims', () => {
  assert.equal(textUtils.normalizePromptText('  a\n\t b   c  '), 'a b c');
  assert.equal(textUtils.normalizePromptText(''), '');
  assert.equal(textUtils.normalizePromptText(null), '');
  assert.equal(textUtils.normalizePromptText(undefined), '');
});

test('hashPromptText is stable and normalization-insensitive', () => {
  const a = textUtils.hashPromptText(textUtils.normalizePromptText('fix the   bug\nin auth'));
  const b = textUtils.hashPromptText(textUtils.normalizePromptText('fix the bug in auth'));
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
  // Same input always hashes identically
  assert.equal(textUtils.hashPromptText('hello'), textUtils.hashPromptText('hello'));
  // Different input differs
  assert.notEqual(textUtils.hashPromptText('hello'), textUtils.hashPromptText('hello!'));
});

test('extractErrorSnippet skips trivial structural lines including lone {', () => {
  // Historical case: JSON-body error whose first line is a lone brace
  const snippet = textUtils.extractErrorSnippet([{ type: 'text', text: '{\n  "error": "rate limit exceeded"\n}' }]);
  assert.equal(snippet, '"error": "rate limit exceeded"');
});

test('extractErrorSnippet handles string content, arrays of strings, and empty', () => {
  assert.equal(textUtils.extractErrorSnippet('boom happened\nsecond line'), 'boom happened');
  assert.equal(textUtils.extractErrorSnippet(['```', 'ENOENT: no such file']), 'ENOENT: no such file');
  // Purely structural input falls back to the collapsed joined text
  assert.equal(textUtils.extractErrorSnippet('{ }\n[ ]'), '{ } [ ]');
  assert.equal(textUtils.extractErrorSnippet(null), '');
});

test('extractErrorSnippet truncates to 200 chars', () => {
  const long = 'x'.repeat(500);
  assert.equal(textUtils.extractErrorSnippet(long).length, 200);
});

test('normalizeErrorPattern lowercases, strips paths and hex ids', () => {
  assert.equal(textUtils.normalizeErrorPattern(''), '(empty)');
  assert.equal(textUtils.normalizeErrorPattern(null), '(empty)');
  const out = textUtils.normalizeErrorPattern('ENOENT /Users/me/project/file.txt not found');
  assert.equal(out, 'enoent /… not found');
  const hex = textUtils.normalizeErrorPattern('session deadbeef01234567 crashed');
  assert.equal(hex, 'session … crashed');
  // Only first line is used, capped at 120
  assert.equal(textUtils.normalizeErrorPattern('first\nsecond'), 'first');
  assert.ok(textUtils.normalizeErrorPattern('z'.repeat(300)).length <= 120);
});

// --- lib/llm-json ---

test('parseLlmJson parses plain JSON', () => {
  assert.deepEqual(llmJson.parseLlmJson('{"a": 1, "b": [2, 3]}'), { a: 1, b: [2, 3] });
  assert.deepEqual(llmJson.parseLlmJson('[1, 2]'), [1, 2]);
});

test('parseLlmJson extracts fenced JSON', () => {
  assert.deepEqual(llmJson.parseLlmJson('Here you go:\n```json\n{"ok": true}\n```\nDone.'), { ok: true });
  assert.deepEqual(llmJson.parseLlmJson('```\n{"ok": 2}\n```'), { ok: 2 });
});

test('parseLlmJson handles anchored fence containing inner fences', () => {
  const raw = '```json\n{"suggestions": [{"content": "use ```bash\\n...\\n``` blocks"}]}\n```';
  const parsed = llmJson.parseLlmJson(raw);
  assert.ok(parsed && Array.isArray(parsed.suggestions));
});

test('parseLlmJson repairs unescaped inner quotes (real failure shape)', () => {
  // Derived from the real failure: LLM quotes Chinese terms with literal "
  const raw = '```json\n{"overall": ["用户常说 "帮我修复" 这类模板", "第二条"], "suggestions": []}\n```';
  const parsed = llmJson.parseLlmJson(raw);
  assert.ok(parsed, 'expected repaired parse, got null');
  assert.equal(parsed.overall[0], '用户常说 "帮我修复" 这类模板');
  assert.equal(parsed.overall[1], '第二条');
  assert.deepEqual(parsed.suggestions, []);
});

test('parseLlmJson returns null on garbage', () => {
  assert.equal(llmJson.parseLlmJson('no json here at all'), null);
  assert.equal(llmJson.parseLlmJson(''), null);
  assert.equal(llmJson.parseLlmJson(null), null);
});

test('repairLlmJsonQuotes escapes content quotes, keeps terminators', () => {
  assert.equal(llmJson.repairLlmJsonQuotes('{"a": "x "y" z"}'), '{"a": "x \\"y\\" z"}');
  // Already-valid JSON passes through unchanged
  const valid = '{"a": "clean", "b": 1}';
  assert.equal(llmJson.repairLlmJsonQuotes(valid), valid);
});

// --- public/js/pure.js ---

test('pure.js exports the moved helpers via require', () => {
  for (const name of [
    'firstInformativeLine',
    'formatDurationCompact',
    'formatBytes',
    'formatCost',
    'buildTraceTurns',
    'parseTimestampMs',
    'getTextContent',
    'clusterPrefillContent',
  ]) {
    assert.equal(typeof pure[name], 'function', `${name} missing`);
  }
});

test('firstInformativeLine skips structural lines', () => {
  assert.equal(pure.firstInformativeLine('{\n[\n```\nActual error text\nmore'), 'Actual error text');
  assert.equal(pure.firstInformativeLine(''), '');
  assert.equal(pure.firstInformativeLine('plain'), 'plain');
  // All-structural falls back to collapsed whole text
  assert.equal(pure.firstInformativeLine('{}\n[]'), '{} []');
});

test('formatDurationCompact edge cases', () => {
  assert.equal(pure.formatDurationCompact(0), '0s');
  assert.equal(pure.formatDurationCompact(-5), '0s');
  assert.equal(pure.formatDurationCompact(NaN), '0s');
  assert.equal(pure.formatDurationCompact(Infinity), '0s');
  assert.equal(pure.formatDurationCompact(1234), '1.2s'); // sub-10s: one decimal
  assert.equal(pure.formatDurationCompact(9990), '10s'); // rounds to 10 at the boundary
  assert.equal(pure.formatDurationCompact(45000), '45s');
  assert.equal(pure.formatDurationCompact(60000), '1m');
  assert.equal(pure.formatDurationCompact(90000), '1m30s');
  assert.equal(pure.formatDurationCompact(3600000), '1h');
  assert.equal(pure.formatDurationCompact(3660000), '1h1m');
  assert.equal(pure.formatDurationCompact(3605000), '1h5s'); // hours + bare seconds
});

test('formatBytes and formatCost', () => {
  assert.equal(pure.formatBytes(0), '0 B');
  assert.equal(pure.formatBytes(512), '512 B');
  assert.equal(pure.formatBytes(2048), '2.0 KB');
  assert.equal(pure.formatBytes(10 * 1024 * 1024), '10 MB');
  assert.equal(pure.formatCost(1.234), '$1.23');
  assert.equal(pure.formatCost(0.0012), '$0.0012');
  assert.equal(pure.formatCost(0.01), '$0.01');
});

test('parseTimestampMs', () => {
  assert.equal(pure.parseTimestampMs(null), null);
  assert.equal(pure.parseTimestampMs('not a date'), null);
  assert.equal(pure.parseTimestampMs('2026-01-01T00:00:00.000Z'), 1767225600000);
});

test('getTextContent joins text parts only', () => {
  assert.equal(
    pure.getTextContent([
      { type: 'text', text: 'a' },
      { type: 'toolCall', id: 'x' },
      { type: 'text', text: 'b' },
    ]),
    'a\n\nb'
  );
  assert.equal(pure.getTextContent(null), '');
});

test('clusterPrefillContent uses LCP with $ARGUMENTS for real templates', () => {
  const prefix = 'Please review the following pull request carefully: ';
  const c = { samples: [`${prefix}auth changes`, `${prefix}billing refactor`] };
  assert.equal(pure.clusterPrefillContent(c), `${prefix.trimEnd()} $ARGUMENTS`);
  // Short common prefix → first example verbatim
  assert.equal(pure.clusterPrefillContent({ samples: ['ab one', 'ab two'] }), 'ab one');
  // No examples → pattern fallback
  assert.equal(pure.clusterPrefillContent({ pattern: 'p' }), 'p');
});

test('pickAutoPlatform picks the first platform with sessions, in order', () => {
  const order = ['openclaw', 'codex', 'claude-code'];
  assert.equal(pure.pickAutoPlatform({ openclaw: 0, codex: 3, 'claude-code': 5 }, order), 'codex');
  assert.equal(pure.pickAutoPlatform({ openclaw: 1, codex: 3 }, order), 'openclaw');
  // Missing counts are treated as empty
  assert.equal(pure.pickAutoPlatform({ 'claude-code': 2 }, order), 'claude-code');
  // All empty / probe not done yet → null (guided empty state)
  assert.equal(pure.pickAutoPlatform({ openclaw: 0, codex: 0, 'claude-code': 0 }, order), null);
  assert.equal(pure.pickAutoPlatform(null, order), null);
  assert.equal(pure.pickAutoPlatform(undefined, order), null);
});

// --- buildTraceTurns on a synthetic session ---

const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const iso = (offsetMs) => new Date(T0 + offsetMs).toISOString();

function syntheticMessages() {
  return [
    { id: 'u1', role: 'user', timestamp: iso(0), content: [{ type: 'text', text: 'first question' }] },
    // Reasoning between user and assistant must NOT advance the clock:
    // the chat span still starts at the user message.
    { id: 'r1', role: 'reasoning', timestamp: iso(2000), content: [{ type: 'text', text: 'thinking' }] },
    {
      id: 'a1',
      role: 'assistant',
      timestamp: iso(5000),
      model: 'vendor/model-x',
      content: [{ type: 'text', text: 'answer' }],
    },
    // Standalone toolCall→toolResult pair (error)
    { id: 'tc1', role: 'toolCall', timestamp: iso(6000), toolCallId: 'call-1', toolName: 'bash' },
    { id: 'tr1', role: 'toolResult', timestamp: iso(8000), toolCallId: 'call-1', isError: true },
    // Second turn
    { id: 'u2', role: 'user', timestamp: iso(20000), content: [{ type: 'text', text: 'second question' }] },
    // Content-part tool_use / tool_result pairing (claude-code shape)
    {
      id: 'a2',
      role: 'assistant',
      timestamp: iso(23000),
      content: [
        { type: 'text', text: 'using a tool' },
        { type: 'tool_use', id: 'call-2', name: 'Read' },
      ],
    },
    {
      id: 'u3',
      role: 'user',
      timestamp: iso(25000),
      content: [{ type: 'tool_result', tool_use_id: 'call-2', is_error: false }],
    },
  ];
}

test('buildTraceTurns splits turns on user messages', () => {
  const turns = pure.buildTraceTurns(syntheticMessages());
  assert.equal(turns.length, 2);
  assert.equal(turns[0].text, 'first question');
  assert.equal(turns[1].text, 'second question');
  assert.equal(turns[0].start, T0);
  assert.equal(turns[1].start, T0 + 20000);
});

test('buildTraceTurns: reasoning does not advance the clock', () => {
  const turns = pure.buildTraceTurns(syntheticMessages());
  const chat = turns[0].spans.find((s) => s.kind === 'chat');
  assert.ok(chat, 'expected a chat span in turn 1');
  // Span starts at the user timestamp (T0), NOT the reasoning timestamp (T0+2000)
  assert.equal(chat.start, T0);
  assert.equal(chat.end, T0 + 5000);
  assert.equal(chat.label, 'model-x'); // vendor prefix stripped
  assert.equal(chat.msgId, 'a1');
});

test('buildTraceTurns pairs standalone toolCall→toolResult and flags errors', () => {
  const messages = syntheticMessages();
  messages.find((message) => message.toolCallId === 'call-1' && message.role === 'toolCall').details = {
    estimatedDurationMs: 9000,
  };
  const turns = pure.buildTraceTurns(messages);
  const tool = pure.flattenSpans(turns[0].spans).find((s) => s.toolCallId === 'call-1');
  assert.ok(tool, 'expected tool span for call-1');
  assert.equal(tool.kind, 'tool-error');
  assert.equal(tool.label, 'bash');
  assert.equal(tool.start, T0 + 6000);
  assert.equal(tool.end, T0 + 8000);
  assert.equal(tool.durationSource, 'measured');
});

test('buildTraceTurns pairs content-part tool_use→tool_result in the owning turn', () => {
  const turns = pure.buildTraceTurns(syntheticMessages());
  const tool = pure.flattenSpans(turns[1].spans).find((s) => s.toolCallId === 'call-2');
  assert.ok(tool, 'expected tool span for call-2');
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.label, 'Read');
  assert.equal(tool.start, T0 + 23000);
  assert.equal(tool.end, T0 + 25000);
  assert.equal(tool.durationSource, 'measured');
});

test('buildTraceTurns uses explicit estimates only when no measured tool result exists', () => {
  const msgs = [
    { id: 'u1', role: 'user', timestamp: iso(0), content: [{ type: 'text', text: 'q' }] },
    {
      id: 'a1',
      role: 'assistant',
      timestamp: iso(1000),
      content: [{ type: 'toolCall', id: 'estimated', name: 'Bash', estimatedDurationMs: 3000 }],
    },
  ];
  const turns = pure.buildTraceTurns(msgs);
  const span = pure.flattenSpans(turns[0].spans).find((s) => s.toolCallId === 'estimated');
  assert.equal(span.end, T0 + 4000);
  assert.equal(span.durationSource, 'estimated');
});

test('buildTraceTurns: unanswered call gets a 50ms floor span', () => {
  const msgs = [
    { id: 'u1', role: 'user', timestamp: iso(0), content: [{ type: 'text', text: 'q' }] },
    { id: 'tc', role: 'toolCall', timestamp: iso(1000), toolCallId: 'lonely', toolName: 'fetch' },
  ];
  const turns = pure.buildTraceTurns(msgs);
  assert.equal(turns.length, 1);
  const span = turns[0].spans.find((s) => s.toolCallId === 'lonely');
  assert.equal(span.end, T0 + 1000 + 50);
  assert.equal(span.kind, 'tool');
  assert.equal(span.durationSource, 'unknown');
});

test('buildTraceTurns attaches agentSpans to the turn they started in', () => {
  const spans = [
    { name: 'Child1', label: 'scout child', start: T0 + 7000, end: T0 + 15000 },
    { name: 'Child2', start: T0 + 21000, end: null }, // no end → 50ms floor; label falls back to name
  ];
  const turns = pure.buildTraceTurns(syntheticMessages(), spans);
  const a1 = pure.flattenSpans(turns[0].spans).find((s) => s.kind === 'agent');
  assert.ok(a1, 'agent span in turn 1');
  assert.equal(a1.label, 'scout child');
  assert.equal(a1.agentName, 'Child1');
  assert.equal(turns[0].end, T0 + 15000); // turn end extended by the agent span
  const a2 = pure.flattenSpans(turns[1].spans).find((s) => s.kind === 'agent');
  assert.equal(a2.label, 'Child2');
  assert.equal(a2.end, T0 + 21000 + 50);
});

test('buildTraceTurns drops turns without spans and sorts spans by start', () => {
  // A lone user message with no activity yields no turns
  assert.deepEqual(
    pure.buildTraceTurns([{ id: 'u', role: 'user', timestamp: iso(0), content: [{ type: 'text', text: 'hi' }] }]),
    []
  );
  // Messages without timestamps are ignored entirely
  assert.deepEqual(pure.buildTraceTurns([{ id: 'x', role: 'user', content: [] }]), []);
  const turns = pure.buildTraceTurns(syntheticMessages());
  for (const tn of turns) {
    const starts = tn.spans.map((s) => s.start);
    assert.deepEqual(
      starts,
      [...starts].sort((a, b) => a - b)
    );
  }
});

test('session stats detect Skill reads from structured tool paths without counting tool output text', () => {
  const { computeSessionStats } = loadSessionsLib();
  const stats = computeSessionStats([
    {
      id: 'assistant-1',
      role: 'assistant',
      timestamp: '2026-09-07T00:00:00.000Z',
      content: [
        {
          type: 'toolCall',
          id: 'read-skill',
          name: 'file_operation',
          path: '/Users/example/.skills/browser-use-automation-mac/SKILL.md',
          content: 'Documentation mentions /tmp/not-loaded/SKILL.md',
        },
      ],
    },
  ]);
  assert.deepEqual(stats.skillNames, { 'browser-use-automation-mac': 1 });
  assert.deepEqual(stats.skillFileReads, {});
});

test('session stats detect Claude native Skill tool calls without counting the available Skill list', () => {
  const { computeSessionStats } = loadSessionsLib();
  const stats = computeSessionStats([
    {
      id: 'user-context',
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<skill-context>{"names":["available-only"]}</skill-context>',
        },
      ],
    },
    {
      id: 'assistant-skill',
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'skill-call',
          name: 'Skill',
          arguments: { skill: 'frontend-design' },
        },
      ],
    },
    {
      id: 'standalone-skill',
      role: 'toolCall',
      toolName: 'Skill',
      details: { skill_name: 'pdf' },
      content: [],
    },
  ]);
  assert.equal(stats.toolCallCount, 2);
  assert.deepEqual(stats.toolNames, { Skill: 2 });
  assert.deepEqual(stats.skillNames, { 'frontend-design': 1, pdf: 1 });
  assert.deepEqual(stats.skillFileReads, {});
});

test('session stats aggregate MCP calls by server and keep dependent Skill file reads separate', () => {
  const { computeSessionStats } = loadSessionsLib();
  const stats = computeSessionStats([
    {
      id: 'assistant-mcp',
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'mcp-1',
          name: 'mcp__workspace__bash',
          arguments: { command: 'pwd' },
        },
        {
          type: 'toolCall',
          id: 'mcp-2',
          name: 'mcp__aws__aws___list_regions',
          arguments: {},
        },
        {
          type: 'toolCall',
          id: 'read-reference',
          name: 'Read',
          arguments: { file_path: '/Users/example/.claude/skills/aws-expert/references/iam.md' },
        },
      ],
    },
  ]);
  assert.deepEqual(stats.mcpServers, { workspace: 1, aws: 1 });
  assert.deepEqual(stats.skillNames, {});
  assert.deepEqual(stats.skillFileReads, { 'aws-expert': 1 });
});

test('session stats only count actual Skill file reads in shell commands', () => {
  const { computeSessionStats } = loadSessionsLib();
  const stats = computeSessionStats([
    {
      id: 'call-heredoc',
      role: 'toolCall',
      toolName: 'exec_command',
      details: {
        cmd: "cat > report.md <<'MD'\nExample: <name>/SKILL.md and token-optimizer/SKILL.md\nMD",
      },
    },
    {
      id: 'call-read',
      role: 'toolCall',
      toolName: 'exec_command',
      details: {
        cmd: "sed -n '1,120p' ~/.agents/skills/token-optimizer/SKILL.md",
      },
    },
    {
      id: 'call-loop',
      role: 'toolCall',
      toolName: 'exec_command',
      details: {
        cmd: "for d in agent-reach api-mock; do sed -n '1,30p' ~/.agents/skills-archive/$d/SKILL.md; done",
      },
    },
  ]);
  assert.deepEqual(stats.skillNames, {
    'token-optimizer': 1,
    'agent-reach': 1,
    'api-mock': 1,
  });
  assert.deepEqual(stats.skillFileReads, {});
});

test('same-timestamp user context fragments merge with the actual user input', () => {
  const { compactUserContextFragments, splitUserMessageContext } = loadSessionsLib();
  const messages = compactUserContextFragments([
    {
      id: '',
      role: 'user',
      timestamp: '2026-09-07T00:00:00.000Z',
      content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }],
    },
    {
      id: 'user-1',
      role: 'user',
      timestamp: '2026-09-07T00:00:00.000Z',
      content: [{ type: 'text', text: 'actual question' }],
    },
  ]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 'user-1');
  assert.deepEqual(splitUserMessageContext(pure.getTextContent(messages[0].content)), {
    input: 'actual question',
    contexts: [{ label: '系统附带上下文', text: '<system-reminder>context</system-reminder>' }],
  });
});

test('nearby Codex context merges forward but does not cross the two-second guard', () => {
  const { compactUserContextFragments, splitUserMessageContext } = loadSessionsLib();
  const context = '<environment_context>\n  <cwd>/fixtures/project-alpha</cwd>\n</environment_context>';
  const merged = compactUserContextFragments([
    {
      id: 'context-1',
      role: 'user',
      timestamp: '2026-09-07T00:00:00.000Z',
      content: [{ type: 'text', text: context }],
    },
    {
      id: 'user-1',
      role: 'user',
      timestamp: '2026-09-07T00:00:01.030Z',
      content: [{ type: 'text', text: 'actual Codex question' }],
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'user-1');
  assert.equal(merged[0].timestamp, '2026-09-07T00:00:01.030Z');
  assert.deepEqual(splitUserMessageContext(pure.getTextContent(merged[0].content)), {
    input: 'actual Codex question',
    contexts: [{ label: '运行环境上下文', text: context }],
  });

  const separated = compactUserContextFragments([
    {
      id: 'context-2',
      role: 'user',
      timestamp: '2026-09-07T00:00:00.000Z',
      content: [{ type: 'text', text: context }],
    },
    {
      id: 'user-2',
      role: 'user',
      timestamp: '2026-09-07T00:00:02.001Z',
      content: [{ type: 'text', text: 'later question' }],
    },
  ]);
  assert.equal(separated.length, 2);
});

test('Claude bridge tags and OpenClaw metadata split from actual user input', () => {
  const { splitUserMessageContext } = loadSessionsLib();
  const claude = splitUserMessageContext(
    '<bridge_context>fixture bridge state</bridge_context>\n<user_message>actual Claude question</user_message>'
  );
  assert.equal(claude.input, 'actual Claude question');
  assert.deepEqual(claude.contexts, [
    { label: '桥接上下文', text: '<bridge_context>fixture bridge state</bridge_context>' },
  ]);

  const claudeSelfClosing = splitUserMessageContext(
    '<sender type="user" />\n<agent-context>fixture agent state</agent-context>\n<user_message>actual self-closing question</user_message>'
  );
  assert.equal(claudeSelfClosing.input, 'actual self-closing question');
  assert.deepEqual(claudeSelfClosing.contexts.map((item) => item.label).sort(), ['Agent 上下文', '发送者上下文']);

  const openclaw = splitUserMessageContext(
    'Conversation info (untrusted metadata):\n```json\n{"chat_type":"fixture"}\n```\n\nactual OpenClaw question'
  );
  assert.equal(openclaw.input, 'actual OpenClaw question');
  assert.equal(openclaw.contexts.length, 1);
  assert.equal(openclaw.contexts[0].label, '会话元数据');
});

// --- markdown/escape pipeline (single definition site: frontend/src/lib/markdown.ts,
// bundled into public/js/pure.js for the legacy UI and these tests) ---

test('pure.js exposes the markdown pipeline', () => {
  for (const name of ['escapeHtml', 'renderMarkdownHtml', 'renderMarkdown']) {
    assert.equal(typeof pure[name], 'function', `${name} missing`);
  }
});

test('escapeHtml neutralizes all five HTML metacharacters', () => {
  assert.equal(
    pure.escapeHtml(`<img src=x onerror='a' "b" & c>`),
    '&lt;img src=x onerror=&#39;a&#39; &quot;b&quot; &amp; c&gt;'
  );
  assert.equal(pure.escapeHtml(null), 'null');
});

test('renderMarkdown escapes first, then transforms (XSS-safe)', () => {
  // Raw HTML in the input must never survive as markup
  const html = pure.renderMarkdown('<script>alert(1)</script> **bold**');
  assert.ok(!/<script\b/i.test(html));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<strong>bold</strong>'));
  assert.ok(html.startsWith('<div class="markdown">'));
});

test('renderMarkdownHtml neutralizes dangerous link schemes', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,evil', 'vbscript:x']) {
    const html = pure.renderMarkdownHtml(`[x](${url})`);
    assert.ok(!html.includes(url), `${url} survived: ${html}`);
    assert.ok(html.includes('href="#"'), `${url} not neutralized: ${html}`);
  }
});

test('Markdown keeps raw tags inert and blocks encoded protocols and network-path links', () => {
  const text = '<!-- --!><ScRiPt src=x>bad</ScRiPt>\n\n[x](jav&#x61;script:alert(1)) ![y](//example.test/tracker)';
  const html = pure.renderMarkdownHtml(text);
  assert.doesNotMatch(html, /<script\b|(?:src|href)="(?:javascript:|\/\/)/i);
  assert.match(html, /&lt;ScRiPt/);
  assert.match(html, /href="#"/);
  assert.match(html, /src="#"/);
});

test('renderMarkdownHtml renders GFM tables, quotes, task lists and del', () => {
  const table = pure.renderMarkdownHtml('| A | B |\n| --- | --- |\n| 1 | <2> |');
  assert.ok(table.includes('<table>'), table);
  assert.ok(table.includes('<th>A</th>'));
  assert.ok(table.includes('<td>&lt;2&gt;</td>'), table);
  const quote = pure.renderMarkdownHtml('> 引用 **粗体**\n> 第二行');
  assert.ok(quote.includes('<blockquote>'), quote);
  assert.ok(quote.includes('<strong>粗体</strong>'), quote);
  const tasks = pure.renderMarkdownHtml('- [ ] 待办\n- [x] 完成');
  assert.ok(tasks.includes('type="checkbox"'), tasks);
  assert.ok(tasks.includes('checked=""'), tasks);
  assert.ok(pure.renderMarkdownHtml('~~删除~~').includes('<del>删除</del>'));
  assert.ok(pure.renderMarkdownHtml('a\n\n---\n\nb').includes('<hr>'));
});

test('renderMarkdownHtml renders headings, lists, links and fenced code', () => {
  const html = pure.renderMarkdownHtml(
    '# Title\n\n- item1\n- item2\n\n1. one\n\n[x](https://e.co/a&b)\n\n```js\ncode<>\n```'
  );
  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<li>item1</li>'));
  assert.ok(html.includes('<li>item2</li>'));
  assert.ok(html.includes('<li>one</li>'));
  assert.ok(html.includes('<a href="https://e.co/a&amp;b">x</a>'));
  assert.ok(html.includes('<pre><code class="language-js">code&lt;&gt;\n</code></pre>'));
});

// --- lib/context.js: same-timestamp filtering ---

const { sliceMessagesBeforeTarget, filterMessagesBeforeTimestamp } = require(path.join(ROOT, 'lib', 'context'));

test('sliceMessagesBeforeTarget returns index-based slice including same-timestamp messages', () => {
  const ts = '2026-09-07T00:00:00.000Z';
  const messages = [
    { id: 'u1', role: 'user', timestamp: '2026-09-07T00:00:00.000Z', content: [] },
    { id: 'a1', role: 'assistant', timestamp: ts, content: [] },
    { id: 'u2', role: 'user', timestamp: ts, content: [] }, // same ms as a1
    { id: 'a2', role: 'assistant', timestamp: '2026-09-07T00:00:01.000Z', content: [] },
  ];
  const { priorMessages, targetMessage } = sliceMessagesBeforeTarget(messages, { messageIndex: 2 });
  assert.equal(targetMessage.id, 'u2');
  // Index-based slice includes a1 even though it shares u2's timestamp
  assert.equal(priorMessages.length, 2);
  assert.equal(priorMessages[1].id, 'a1');
});

test('filterMessagesBeforeTimestamp excludes same-timestamp messages from prior history', () => {
  const ts = '2026-09-07T00:00:00.000Z';
  const messages = [
    { id: 'u1', role: 'user', timestamp: '2026-09-06T00:00:00.000Z', content: [] },
    { id: 'a1', role: 'assistant', timestamp: ts, content: [] },
    { id: 'u2', role: 'user', timestamp: ts, content: [] }, // target, same ms as a1
  ];
  const { priorMessages: raw, targetMessage } = sliceMessagesBeforeTarget(messages, { messageIndex: 2 });
  const targetTs = Date.parse(targetMessage.timestamp);
  const filtered = filterMessagesBeforeTimestamp(raw, targetTs);
  // a1 shares the target timestamp and must be excluded
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'u1');
});

test('filterMessagesBeforeTimestamp keeps messages without timestamps', () => {
  const messages = [
    { id: 'x', role: 'assistant', content: [] }, // no timestamp
    { id: 'y', role: 'assistant', timestamp: '2026-09-07T00:00:00.000Z', content: [] },
  ];
  const filtered = filterMessagesBeforeTimestamp(messages, Date.parse('2026-09-07T00:00:00.000Z'));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'x');
});

test('filterMessagesBeforeTimestamp returns array unchanged when targetTs is null', () => {
  const messages = [{ id: 'a', role: 'user', timestamp: '2026-09-07T00:00:00.000Z', content: [] }];
  assert.equal(filterMessagesBeforeTimestamp(messages, null), messages);
});

// --- lib/search.js: limit resolution ---

const { resolveSearchLimit } = require(path.join(ROOT, 'lib', 'search'));

test('resolveSearchLimit defaults to 50 for missing, empty and non-numeric values', () => {
  assert.equal(resolveSearchLimit(undefined), 50);
  assert.equal(resolveSearchLimit(''), 50);
  assert.equal(resolveSearchLimit('abc'), 50);
  assert.equal(resolveSearchLimit(NaN), 50);
  // parseInt-based parsing accepts leading digits: '12abc' → 12
  assert.equal(resolveSearchLimit('12abc'), 12);
});

test('resolveSearchLimit rejects zero and negative values', () => {
  assert.equal(resolveSearchLimit('0'), 50);
  assert.equal(resolveSearchLimit('-5'), 50);
  assert.equal(resolveSearchLimit('-100'), 50);
});

test('resolveSearchLimit clamps valid values to [1, 100]', () => {
  assert.equal(resolveSearchLimit('1'), 1);
  assert.equal(resolveSearchLimit('25'), 25);
  assert.equal(resolveSearchLimit('100'), 100);
  assert.equal(resolveSearchLimit('150'), 100); // capped
  assert.equal(resolveSearchLimit('9999'), 100);
});

// --- lib/insights.js: LRU cache eviction ---

const { insightsCache, setInsightsCache, INSIGHTS_CACHE_MAX } = require(path.join(ROOT, 'lib', 'insights'));

test('setInsightsCache evicts oldest keys when exceeding LRU cap', () => {
  insightsCache.clear();
  // Fill to cap
  for (let i = 0; i < INSIGHTS_CACHE_MAX; i++) {
    setInsightsCache(`key-${i}`, { idx: i });
  }
  assert.equal(insightsCache.size, INSIGHTS_CACHE_MAX);
  // Probe via keys(): insightsCache is a true-LRU cache whose has()/get()
  // refresh recency, so a has() here would move key-0 to the most-recent
  // end and change which key the overflow eviction drops below.
  assert.ok([...insightsCache.keys()].includes('key-0'));

  // Insert one more → oldest (key-0) should be evicted
  setInsightsCache(`key-${INSIGHTS_CACHE_MAX}`, { idx: INSIGHTS_CACHE_MAX });
  assert.equal(insightsCache.size, INSIGHTS_CACHE_MAX);
  assert.ok(!insightsCache.has('key-0'), 'oldest key should be evicted');
  assert.ok(insightsCache.has('key-1'), 'second-oldest should remain');
  assert.ok(insightsCache.has(`key-${INSIGHTS_CACHE_MAX}`), 'newest should be present');

  // Re-inserting an existing key moves it to the end (Map re-insert on set),
  // so the next eviction should drop key-1, not the re-inserted key.
  setInsightsCache('key-1', { idx: 1, refreshed: true });
  setInsightsCache('key-overflow', {});
  assert.ok(!insightsCache.has('key-2'), 'key-2 should now be the oldest and evicted');
  assert.ok(insightsCache.has('key-1'), 're-inserted key-1 should survive');

  insightsCache.clear();
});

test('buildInsightsResponse includes cachedAt timestamp', () => {
  const { buildInsightsResponse } = require(path.join(ROOT, 'lib', 'insights'));
  const before = Date.now();
  const resp = buildInsightsResponse(1, 2, 3, 4, 5, 6, 7, 8, 9, {}, [], {});
  const after = Date.now();
  assert.ok(typeof resp.cachedAt === 'number');
  assert.ok(resp.cachedAt >= before && resp.cachedAt <= after);
});

// --- lib/config.js: assertSafePath ---

test('assertSafePath accepts a path inside allowedRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-safe-'));
  try {
    const inner = path.join(root, 'sub', 'file.jsonl');
    await config.assertSafePath(path.resolve(inner), root); // should not throw
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertSafePath rejects a path outside allowedRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-safe-'));
  try {
    const outside = path.join(path.dirname(root), 'escape', 'file.jsonl');
    await assert.rejects(() => config.assertSafePath(path.resolve(outside), root), /escapes allowed scope/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertSafePath accepts a non-existent path inside allowedRoot (prefix-only)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-safe-'));
  try {
    const notYet = path.join(root, 'not-yet-created', 'dir');
    await config.assertSafePath(path.resolve(notYet), root); // should not throw
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertSafePath rejects a symlink that escapes allowedRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-safe-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-outside-'));
  try {
    const linkPath = path.join(root, 'escape-link');
    fs.symlinkSync(outside, linkPath);
    await assert.rejects(() => config.assertSafePath(path.resolve(linkPath), root), /escapes allowed scope/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('sanitizeAgentName rejects dot path segments', () => {
  assert.equal(config.sanitizeAgentName('.'), null);
  assert.equal(config.sanitizeAgentName('..'), null);
});

test('JSONL readers reject files outside the configured read roots', async () => {
  await assert.rejects(async () => {
    for await (const _record of fsUtils.iterateJsonlLines(path.join(ROOT, 'package.json'))) {
      // unreachable
    }
  }, /escapes the configured read roots/);
});

test('JSONL readers reject symlinks that escape the configured read roots', async () => {
  const link = path.join(config.HOME, `.agentxray-fs-link-${process.pid}-${Date.now()}`);
  fs.symlinkSync(path.join(ROOT, 'package.json'), link);
  try {
    await assert.rejects(async () => {
      for await (const _record of fsUtils.iterateJsonlLines(link)) {
        // unreachable
      }
    }, /escapes the configured read roots/);
  } finally {
    fs.rmSync(link, { force: true });
  }
});

test('JSONL readers accept files inside the configured read root', async () => {
  const inside = fs.mkdtempSync(path.join(config.HOME, '.agentxray-fs-test-'));
  const filePath = path.join(inside, 'session.jsonl');
  fs.writeFileSync(filePath, '{"ok":true}\n');
  try {
    for await (const record of fsUtils.iterateJsonlLines(filePath)) {
      assert.deepEqual(record, { ok: true });
    }
  } finally {
    fs.rmSync(inside, { recursive: true, force: true });
  }
});

// --- lib/platforms/codex.js: extractCodexUserPromptText ---

test('extractCodexUserPromptText returns null for environment_context injection', () => {
  const payload = {
    role: 'user',
    content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/x</cwd>\n</environment_context>' }],
  };
  assert.equal(codex.extractCodexUserPromptText(payload), null);
});

test('extractCodexUserPromptText returns null for user_instructions injection', () => {
  const payload = {
    role: 'user',
    content: [{ type: 'input_text', text: '<user_instructions>\nBe helpful\n</user_instructions>' }],
  };
  assert.equal(codex.extractCodexUserPromptText(payload), null);
});

test('extractCodexUserPromptText extracts real user text from array content', () => {
  const payload = {
    role: 'user',
    content: [{ type: 'input_text', text: 'Please fix the login bug' }],
  };
  assert.equal(codex.extractCodexUserPromptText(payload), 'Please fix the login bug');
});

test('extractCodexUserPromptText handles string content', () => {
  const payload = { role: 'user', content: 'hello world' };
  assert.equal(codex.extractCodexUserPromptText(payload), 'hello world');
});

test('extractCodexUserPromptText returns null for empty content', () => {
  assert.equal(codex.extractCodexUserPromptText({}), null);
  assert.equal(codex.extractCodexUserPromptText({ content: [] }), null);
  assert.equal(codex.extractCodexUserPromptText({ content: '' }), null);
});

test('normalizeCodexRecord preserves the response turn id for inferred task grouping', () => {
  const message = codex.normalizeCodexRecord({
    timestamp: '2026-01-15T10:00:00.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      id: 'user-1',
      content: [{ type: 'input_text', text: 'inspect the build' }],
      internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
    },
  });
  assert.equal(message.turnId, 'turn-1');
  assert.equal(codex.codexTurnId({ type: 'turn_context', payload: { turn_id: 'turn-2' } }), 'turn-2');
});

test('session task units keep one turn together while allowing LLM to merge multiple turns', () => {
  const messages = [
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [{ text: '先检查构建失败原因' }],
    },
    {
      id: 'a1',
      timestamp: '2026-01-15T10:00:02.000Z',
      role: 'assistant',
      turnId: 'turn-1',
      content: [{ text: '我先查看日志' }],
    },
    {
      id: 'u2',
      timestamp: '2026-01-15T10:02:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '继续检查刚才的 SBOM 错误' }],
    },
  ];
  const units = sessionTasks.buildExecutionUnits(messages);
  assert.deepEqual(
    units.map((unit) => unit.id),
    ['turn-turn-1', 'turn-turn-2']
  );
  assert.deepEqual(units[0].messageIds, ['u1', 'a1']);

  const tasks = sessionTasks.normalizeTasks(
    {
      tasks: [
        {
          title: '排查构建与 SBOM 失败',
          status: 'in_progress',
          confidence: 'high',
          unitIds: ['turn-turn-1', 'turn-turn-2'],
        },
      ],
    },
    units
  );
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].unitIds, ['turn-turn-1', 'turn-turn-2']);
  assert.deepEqual(tasks[0].evidenceMessageIds, ['u1', 'a1', 'u2']);
});

test('session task classification fallback keeps clearly different topics as separate tasks', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [{ text: '设计会话任务进度面板，展示任务开始、进行中和结束状态' }],
    },
    {
      id: 'a1',
      timestamp: '2026-01-15T10:00:02.000Z',
      role: 'assistant',
      turnId: 'turn-1',
      content: [{ text: '我会先设计会话任务面板' }],
    },
    {
      id: 'u2',
      timestamp: '2026-01-15T10:05:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '面板中的任务要能点击回到对应消息' }],
    },
    {
      id: 'u3',
      timestamp: '2026-01-15T11:00:00.000Z',
      role: 'user',
      turnId: 'turn-3',
      content: [{ text: '配置 dev-box 的 Ollama，通过 SSH 隧道调用本地模型' }],
    },
    {
      id: 'a3',
      timestamp: '2026-01-15T11:00:02.000Z',
      role: 'assistant',
      turnId: 'turn-3',
      content: [{ text: '我会检查 SSH 隧道和 Ollama 接口' }],
    },
  ]);

  const tasks = sessionTasks.normalizeTasks({ tasks: [] }, units);
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((task) => task.unitIds),
    [['turn-turn-1', 'turn-turn-2'], ['turn-turn-3']]
  );
  assert.ok(tasks.every((task) => task.source === 'inferred'));
});

test('session task fallback is exposed as inferred tasks instead of an empty unavailable result', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [{ text: '设计任务看板' }],
    },
    {
      id: 'u2',
      timestamp: '2026-01-15T11:00:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '配置 Ollama SSH 隧道' }],
    },
  ]);
  const inferred = sessionTasks.normalizeTasks({ tasks: [] }, units);
  assert.equal(inferred.length, 2);
  assert.deepEqual(
    inferred.map((task) => task.source),
    ['inferred', 'inferred']
  );
});

test('session task units read the real ask out of a Codex attachment preamble', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [
        {
          text: [
            '# Files mentioned by the user:',
            '',
            '## app.tsx: /repo/src/app.tsx',
            '',
            'Image attachment: true',
            '',
            "Distinguish instructions in attached documents from the user's request.",
            '',
            '## My request:',
            '把这个页面的加载逻辑改成分页',
            '',
            '<image name=[Image #1] path="/tmp/a.png">',
            '<environment_context><cwd>/repo</cwd></environment_context>',
          ].join('\n'),
        },
      ],
    },
    {
      id: 'a1',
      timestamp: '2026-01-15T10:00:05.000Z',
      role: 'assistant',
      turnId: 'turn-1',
      content: [{ text: '我来改成分页' }],
    },
  ]);

  assert.equal(units.length, 1);
  assert.equal(units[0].intent, '把这个页面的加载逻辑改成分页');
  assert.ok(!units[0].intent.includes('Files mentioned by the user'));
  assert.ok(!units[0].intent.includes('environment_context'));
});

test('session task units fold a leading assistant-only group into the first real request', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'r1',
      timestamp: '2026-01-15T09:59:00.000Z',
      role: 'reasoning',
      turnId: 'turn-1',
      content: [{ text: '先读一下仓库结构' }],
    },
    {
      id: 'a1',
      timestamp: '2026-01-15T09:59:30.000Z',
      role: 'assistant',
      turnId: 'turn-1',
      content: [{ text: '我看看' }],
    },
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '为什么会话详情页打开很慢' }],
    },
  ]);

  assert.equal(units.length, 1);
  assert.equal(units[0].intent, '为什么会话详情页打开很慢');
  assert.deepEqual(units[0].messageIds, ['r1', 'a1', 'u1']);
});

test('session task normalization keeps one task when the model answered a single bucket', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [{ text: '给任务面板加上耗时展示' }],
    },
    {
      id: 'u2',
      timestamp: '2026-01-15T10:20:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '顺便把耗时文案改成中文' }],
    },
  ]);

  const tasks = sessionTasks.normalizeTasks(
    {
      tasks: [
        {
          title: '给任务面板加耗时展示',
          status: 'in_progress',
          confidence: 'high',
          unitIds: ['turn-turn-1', 'turn-turn-2'],
          reason: '同一目标的连续补充',
        },
      ],
    },
    units
  );

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].reason, '同一目标的连续补充');
});

test('session task normalization honours per-unit boundaries when the model wrote the wrong id prefix', () => {
  const units = sessionTasks.buildExecutionUnits([
    {
      id: 'u1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-1',
      content: [{ text: '修一下详情页崩溃' }],
    },
    {
      id: 'u2',
      timestamp: '2026-01-15T10:05:00.000Z',
      role: 'user',
      turnId: 'turn-2',
      content: [{ text: '再帮我重写中文 README' }],
    },
  ]);

  const tasks = sessionTasks.normalizeTasks(
    {
      units: [
        { id: 'unit-turn-1', intent: '修详情页', startsNewTask: true, boundaryReason: '首个目标' },
        { id: 'unit-turn-2', intent: '重写 README', startsNewTask: true, boundaryReason: '换了交付物' },
      ],
      tasks: [
        {
          title: '修详情页并重写 README',
          status: 'in_progress',
          confidence: 'high',
          unitIds: ['unit-turn-1', 'unit-turn-2'],
        },
      ],
    },
    units
  );

  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((task) => task.unitIds),
    [['turn-turn-1'], ['turn-turn-2']]
  );
  assert.equal(tasks[1].reason, '换了交付物');
});

test('session task requests return inferred tasks while an LLM classification is in flight', async () => {
  let releaseLlm;
  let llmStarted;
  const llmStartedPromise = new Promise((resolve) => {
    llmStarted = resolve;
  });
  const pendingLlm = new Promise((resolve) => {
    releaseLlm = resolve;
  });
  const payload = {
    session: { filePath: `/tmp/agentxray-inflight-${process.pid}-${Date.now()}.jsonl` },
    messages: [
      {
        id: 'u-inflight',
        timestamp: '2026-01-15T10:00:00.000Z',
        role: 'user',
        turnId: 'turn-inflight',
        content: [{ text: '分析任务分类响应速度' }],
      },
    ],
  };
  const runLlmImpl = async () => {
    llmStarted();
    return pendingLlm;
  };
  const options = {
    platform: 'codex',
    sessionId: `inflight-${process.pid}-${Date.now()}`,
    payload,
    runLlmImpl,
  };

  const first = await sessionTasks.classifySessionTasks(options);
  await llmStartedPromise;
  const second = await Promise.race([
    sessionTasks.classifySessionTasks(options),
    new Promise((_, reject) => setTimeout(() => reject(new Error('second task request waited for LLM')), 100)),
  ]);

  assert.equal(first.classificationPending, true);
  assert.equal(second.classificationPending, true);
  assert.deepEqual(
    second.tasks.map((task) => task.source),
    ['inferred']
  );

  releaseLlm('not-json');
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('empty task analysis is persisted and reading it never invokes a model', async () => {
  let modelCalls = 0;
  const sessionId = `empty-${process.pid}-${Date.now()}`;
  const payload = {
    session: { filePath: `/tmp/agentxray-empty-${process.pid}-${Date.now()}.jsonl` },
    messages: [],
  };
  const result = await sessionTasks.classifySessionTasks({
    platform: 'codex',
    sessionId,
    payload,
    runLlmImpl: async () => {
      modelCalls += 1;
      return '{}';
    },
  });

  assert.deepEqual(result.tasks, []);
  assert.equal(modelCalls, 0);
  delete require.cache[require.resolve('../lib/session-tasks')];
  const freshSessionTasks = require('../lib/session-tasks');
  const persisted = await freshSessionTasks.classifySessionTasks({
    platform: 'codex',
    sessionId,
    payload,
    runLlmImpl: async () => {
      modelCalls += 1;
      return '{}';
    },
  });
  assert.deepEqual(persisted.tasks, []);
  assert.equal(modelCalls, 0);
});

test('llm task analysis records which model produced it', async () => {
  const payload = sessionTaskPayload([
    {
      id: 'u-model-1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-model-1',
      content: [{ text: '为任务面板加一个手动重新分析按钮' }],
    },
    {
      id: 'u-model-2',
      timestamp: '2026-01-15T12:30:00.000Z',
      role: 'user',
      turnId: 'turn-model-2',
      content: [{ text: '再把模型名称展示出来' }],
    },
  ]);
  const options = {
    platform: 'codex',
    sessionId: `model-${process.pid}-${Date.now()}`,
    payload,
    runLlmDetailedImpl: async () => ({
      content: JSON.stringify({
        tasks: [
          { title: '加手动重新分析按钮', unitIds: ['turn-model-1'], status: 'completed' },
          { title: '展示分析所用模型', unitIds: ['turn-model-2'], status: 'in_progress' },
        ],
      }),
      reasoning: null,
      backend: 'openai',
      model: 'deepseek-v4.1-flash',
      profile: 'cloud',
    }),
  };

  // The first call answers immediately with the inferred result while the
  // model runs in the background; poll once to read the settled result.
  await sessionTasks.classifySessionTasks(options);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const result = await sessionTasks.classifySessionTasks(options);

  assert.equal(result.source, 'llm');
  assert.equal(result.method, 'llm');
  assert.deepEqual(result.llm, { backend: 'openai', profile: 'cloud', model: 'deepseek-v4.1-flash' });
  assert.equal(result.tasks.length, 2);
});

test('fallback task analysis is marked as heuristic so the UI can say no model was used', async () => {
  const payload = sessionTaskPayload([
    {
      id: 'u-heur-1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-heur-1',
      content: [{ text: '先修好分页' }],
    },
    {
      id: 'u-heur-2',
      timestamp: '2026-01-15T14:10:00.000Z',
      role: 'user',
      turnId: 'turn-heur-2',
      content: [{ text: '然后写一个完全不同的导出功能' }],
    },
  ]);
  const options = {
    platform: 'codex',
    sessionId: `heur-${process.pid}-${Date.now()}`,
    payload,
    runLlmDetailedImpl: async () => {
      throw new Error('模型不可用');
    },
  };

  await sessionTasks.classifySessionTasks(options);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const result = await sessionTasks.classifySessionTasks(options);

  assert.equal(result.source, 'inferred');
  assert.equal(result.method, 'heuristic');
  assert.equal(result.llm, undefined);
  assert.equal(result.llmError, '模型不可用');
  assert.ok(result.tasks.length >= 1);
});

test('refresh forces a new model call even when the cached fingerprint matches', async () => {
  let calls = 0;
  const payload = sessionTaskPayload([
    {
      id: 'u-refresh-1',
      timestamp: '2026-01-15T10:00:00.000Z',
      role: 'user',
      turnId: 'turn-refresh-1',
      content: [{ text: '重新分析这个会话的任务' }],
    },
  ]);
  const sessionId = `refresh-${process.pid}-${Date.now()}`;
  const runLlmDetailedImpl = async () => {
    calls += 1;
    return {
      content: JSON.stringify({
        tasks: [{ title: `第 ${calls} 次分析`, unitIds: ['turn-refresh-1'], status: 'in_progress' }],
      }),
      backend: 'openai',
      model: 'deepseek-v4.1-flash',
      profile: 'cloud',
    };
  };

  // Warm the background classification, then let it settle.
  await sessionTasks.classifySessionTasks({ platform: 'codex', sessionId, payload, runLlmDetailedImpl });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const cached = await sessionTasks.classifySessionTasks({ platform: 'codex', sessionId, payload, runLlmDetailedImpl });
  assert.equal(calls, 1);
  assert.equal(cached.tasks[0].title, '第 1 次分析');

  await sessionTasks.classifySessionTasks({ platform: 'codex', sessionId, payload, refresh: true, runLlmDetailedImpl });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const refreshed = await sessionTasks.classifySessionTasks({
    platform: 'codex',
    sessionId,
    payload,
    runLlmDetailedImpl,
  });
  assert.equal(calls, 2);
  assert.equal(refreshed.tasks[0].title, '第 2 次分析');
});

test('session message pagination returns the newest page and a before cursor', () => {
  const messages = Array.from({ length: 145 }, (_, index) => ({ id: `m-${index}` }));
  const first = sessionPagination.paginateMessages(messages, { limit: 60 });
  assert.equal(first.messages.length, 60);
  assert.equal(first.messages[0].id, 'm-85');
  assert.equal(first.messages.at(-1).id, 'm-144');
  assert.equal(first.page.hasMoreBefore, true);
  assert.equal(first.page.nextBefore, '85');

  const second = sessionPagination.paginateMessages(messages, { limit: 60, before: first.page.nextBefore });
  assert.equal(second.messages[0].id, 'm-25');
  assert.equal(second.messages.at(-1).id, 'm-84');
  assert.equal(second.page.nextBefore, '25');

  const last = sessionPagination.paginateMessages(messages, { limit: 60, before: second.page.nextBefore });
  assert.equal(last.messages.length, 25);
  assert.equal(last.messages[0].id, 'm-0');
  assert.equal(last.page.hasMoreBefore, false);
});

// --- lib/platforms/codex.js: codexArchivedDir ---

test('codexArchivedDir returns default CODEX_ARCHIVED_DIR for default baseDir', () => {
  assert.equal(codex.codexArchivedDir(config.CODEX_DIR), config.CODEX_ARCHIVED_DIR);
  assert.equal(codex.codexArchivedDir(null), config.CODEX_ARCHIVED_DIR);
  assert.equal(codex.codexArchivedDir(undefined), config.CODEX_ARCHIVED_DIR);
});

test('codexArchivedDir returns archived_sessions child for custom baseDir', () => {
  const custom = path.join(config.HOME, 'my-custom-codex');
  const result = codex.codexArchivedDir(custom);
  assert.equal(result, path.join(custom, 'archived_sessions'));
});

// --- lib/platforms/codex.js: findCodexSessionFileFast ---

function makeTempCodexDir() {
  // Must be under HOME because findCodexSessionFileFast validates against HOME.
  const base = fs.mkdtempSync(path.join(config.HOME, '.agentxray-codextest-'));
  fs.mkdirSync(path.join(base, 'archived_sessions'));
  return base;
}

test('findCodexSessionFileFast matches exact session filename in active dir', async () => {
  const base = makeTempCodexDir();
  try {
    const sessionName = 'rollout-2026-03-31T13-18-02-01900000-0000-7000-8000-000000000050';
    fs.writeFileSync(path.join(base, `${sessionName}.jsonl`), '{}');
    const found = await codex.findCodexSessionFileFast(base, sessionName);
    assert.equal(found, path.join(base, `${sessionName}.jsonl`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('findCodexSessionFileFast matches by uuid suffix', async () => {
  const base = makeTempCodexDir();
  try {
    const uuid = '01900000-0000-7000-8000-000000000050';
    const fullName = `rollout-2026-03-31T13-18-02-${uuid}`;
    fs.writeFileSync(path.join(base, `${fullName}.jsonl`), '{}');
    const found = await codex.findCodexSessionFileFast(base, uuid);
    assert.equal(found, path.join(base, `${fullName}.jsonl`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('findCodexSessionFileFast finds file in archived_sessions dir', async () => {
  const base = makeTempCodexDir();
  try {
    const sessionName = 'rollout-2026-01-01T00-00-00-01900000-0000-7000-8000-000000000053';
    fs.writeFileSync(path.join(base, 'archived_sessions', `${sessionName}.jsonl`), '{}');
    const found = await codex.findCodexSessionFileFast(base, sessionName);
    assert.equal(found, path.join(base, 'archived_sessions', `${sessionName}.jsonl`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('findCodexSessionFileFast returns null for non-existent session', async () => {
  const base = makeTempCodexDir();
  try {
    fs.writeFileSync(path.join(base, 'rollout-other.jsonl'), '{}');
    const found = await codex.findCodexSessionFileFast(base, 'nonexistent-session-id');
    assert.equal(found, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('findCodexSessionFileFast returns null for empty sessionId', async () => {
  const base = makeTempCodexDir();
  try {
    assert.equal(await codex.findCodexSessionFileFast(base, ''), null);
    assert.equal(await codex.findCodexSessionFileFast(base, null), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// --- Tool-call argument rendering helpers (pure.ts) ---

test('parseToolArguments unescapes persisted Codex JSON-string args', () => {
  const details = '{"patch":"*** Update File: src/x.ts\\n@@\\n-old\\n+new"}';
  const parsed = pure.parseToolArguments(details);
  assert.equal(parsed.wasJsonString, true);
  assert.equal(typeof parsed.object, 'object');
  assert.equal(parsed.object.patch, '*** Update File: src/x.ts\n@@\n-old\n+new');
  assert.ok(parsed.text.includes('"patch"'));
  assert.ok(!parsed.text.includes('\\"'), 'text should not carry escaped quotes');
});

test('parseToolArguments keeps objects as pretty JSON', () => {
  const parsed = pure.parseToolArguments({ command: ['ls', '-la'] });
  assert.equal(parsed.wasJsonString, false);
  assert.deepEqual(parsed.object, { command: ['ls', '-la'] });
  assert.ok(parsed.text.includes('"ls"'));
});

test('parseToolArguments keeps non-JSON strings as raw text', () => {
  const parsed = pure.parseToolArguments('text(await tools.apply_patch(patch));');
  assert.equal(parsed.wasJsonString, false);
  assert.equal(parsed.object, null);
  assert.equal(parsed.text, 'text(await tools.apply_patch(patch));');
});

test('parseToolArguments handles null / empty', () => {
  assert.deepEqual(pure.parseToolArguments(null), { object: null, text: '', wasJsonString: false });
  assert.deepEqual(pure.parseToolArguments(undefined), { object: null, text: '', wasJsonString: false });
  assert.equal(pure.parseToolArguments('').text, '');
});

test('detectPatch recognises apply_patch and git diff payloads', () => {
  const applyPatch = '*** Begin Patch\n*** Update File: src/x.ts\n@@\n-old\n+new\n*** End Patch';
  const gitDiff = 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new';
  assert.equal(pure.detectPatch(applyPatch), true);
  assert.equal(pure.detectPatch(gitDiff), true);
  assert.equal(pure.detectPatch('hello world'), false);
  assert.equal(pure.detectPatch(''), false);
  assert.equal(pure.detectPatch('*** Update File: x.ts\nno hunks here'), false);
});

test('extractEmbeddedPatch recovers quoted patch from Codex raw tool code', () => {
  const raw =
    'const patch = "*** Begin Patch\\n*** Update File: /a/b.py\\n@@\\n-    old\\n+    new\\n*** End Patch";\\ntext(await tools.apply_patch(patch));';
  const extracted = pure.extractEmbeddedPatch(raw);
  assert.ok(extracted);
  assert.ok(extracted.startsWith('*** Begin Patch'));
  assert.ok(extracted.includes('\n'), 'embedded patch should be unescaped to real newlines');
  assert.ok(!extracted.includes('\\n'), 'embedded patch should not carry literal \\n');
});

test('extractEmbeddedPatch returns null without a decodable quoted patch', () => {
  assert.equal(pure.extractEmbeddedPatch('text(await tools.apply_patch(patch));'), null);
  assert.equal(pure.extractEmbeddedPatch('just some text'), null);
  assert.equal(pure.extractEmbeddedPatch(''), null);
});

test('diffLineSegments classifies headers, hunks, adds, dels and context', () => {
  const patch = '*** Update File: src/x.ts\n@@ -1,2 +1,2 @@\n context\n-old\n+new\n';
  const segs = pure.diffLineSegments(patch).map((s) => s.type);
  assert.deepEqual(segs, ['file', 'hunk', 'context', 'del', 'add']);
});

test('diffLineSegments treats bare @@ lines as hunk headers', () => {
  const segs = pure.diffLineSegments('@@\n-old\n+new\n');
  assert.equal(segs[0].type, 'hunk');
});

test('diffLineSegments handles git diff file headers', () => {
  const segs = pure.diffLineSegments('diff --git a/x b/x\n--- a/x\n+++ b/x\n');
  assert.equal(segs[0].type, 'file');
  assert.equal(segs[1].type, 'file');
  assert.equal(segs[2].type, 'file');
});
