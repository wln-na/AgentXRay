const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const IMPORTER = path.join(ROOT, 'scripts', 'doubao_indexeddb_import.py');
const RECORDS = path.join(__dirname, 'fixtures', 'doubao-indexeddb-records.jsonl');

test('Doubao importer builds a privacy-minimized cache with project, session, messages and model', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const result = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const db = new Database(output, { readonly: true });
  t.after(() => db.close());
  const project = db.prepare('SELECT id, name, root_path FROM projects').get();
  const session = db.prepare('SELECT id, project_id, title, model FROM sessions').get();
  const messages = db.prepare('SELECT role, model, content_json FROM messages ORDER BY timestamp').all();
  const metadata = Object.fromEntries(
    db
      .prepare('SELECT key, value FROM meta')
      .all()
      .map((row) => [row.key, row.value])
  );

  assert.deepEqual(project, {
    id: 'fixture-project',
    name: 'Fixture Project',
    root_path: '/Users/example/Projects/fixture-project',
  });
  assert.deepEqual(session, {
    id: 'fixture-conversation',
    project_id: 'fixture-project',
    title: 'Fixture Session',
    model: 'Fixture Model',
  });
  assert.deepEqual(
    messages.map((message) => [message.role, message.model]),
    [
      ['user', 'Fixture Model'],
      ['assistant', 'Fixture Model'],
    ]
  );
  assert.match(messages[0].content_json, /fixture question/);
  const userContent = JSON.parse(messages[0].content_json);
  const userText = userContent.map((part) => part.text || '').join('\n');
  assert.match(userText, /<agents_md path="\/Users\/example\/Projects\/fixture-project\/AGENTS\.md">/);
  assert.match(userText, /Run tests before delivery\./);
  assert.match(userText, /<in-app-browser-context>/);
  assert.match(userText, /https:\/\/example\.test\/fixture/);
  assert.match(userText, /https:\/\/example\.test\/message/);
  assert.doesNotMatch(userText, /access_token|fixture-secret|#private/);
  assert.match(userText, /<current-state>/);
  assert.match(userText, /Project: Fixture Project/);
  assert.match(messages[1].content_json, /fixture_tool/);
  const assistantContent = JSON.parse(messages[1].content_json);
  const fileOperation = assistantContent.find((part) => part.id === 'fixture-file-tool');
  assert.deepEqual(fileOperation, {
    type: 'toolCall',
    id: 'fixture-file-tool',
    name: 'file_operation',
    arguments: null,
    status: null,
    summary: '已读取 fixture.txt',
    path: '/Users/example/Projects/fixture-project/fixture.txt',
    fileName: 'fixture.txt',
    fileType: 'text',
    content: 'Read fixture.txt:\nfixture file content',
  });
  const bashOperation = assistantContent.find((part) => part.id === 'fixture-bash-tool');
  assert.equal(bashOperation.name, 'Bash');
  assert.equal(bashOperation.summary, '已运行 npm test');
  assert.match(bashOperation.content, /tests passed/);
  assert.equal(metadata.schema_version, '3');
  assert.equal(metadata.session_count, '1');
  assert.equal(metadata.message_count, '2');
  assert.equal(metadata.model_count, '1');

  const adapterProbe = spawnSync(
    process.execPath,
    [
      '-e',
      `process.env.DOUBAO_CACHE_PATH=${JSON.stringify(output)};
       const store=require(${JSON.stringify(path.join(ROOT, 'lib', 'platforms', 'doubao-store.js'))});
       Promise.all([store.listCachedSessions(${JSON.stringify(output)}), store.getCachedSession(${JSON.stringify(output)}, 'fixture-conversation')])
         .then(([sessions, detail])=>process.stdout.write(JSON.stringify({session:sessions[0], detail:detail.session, messages:detail.messages})))
         .catch((error)=>{console.error(error);process.exit(1);});`,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(adapterProbe.status, 0, adapterProbe.stderr || adapterProbe.stdout);
  const adapter = JSON.parse(adapterProbe.stdout);
  assert.equal(adapter.session.projectName, 'Fixture Project');
  assert.equal(adapter.session.projectPath, '/Users/example/Projects/fixture-project');
  assert.equal(adapter.session.cwd, '/Users/example/Projects/fixture-project');
  assert.equal(adapter.detail.projectPath, '/Users/example/Projects/fixture-project');
  const apiUserText = adapter.messages
    .find((message) => message.role === 'user')
    .content.map((part) => part.text || '')
    .join('\n');
  assert.match(apiUserText, /fixture question/);
  assert.match(apiUserText, /<agents_md/);
  assert.match(apiUserText, /<in-app-browser-context>/);
  assert.match(apiUserText, /https:\/\/example\.test\/message/);
  const apiFileOperation = adapter.messages
    .flatMap((message) => message.content || [])
    .find((part) => part.id === 'fixture-file-tool');
  assert.equal(apiFileOperation.summary, '已读取 fixture.txt');
  assert.equal(apiFileOperation.path, '/Users/example/Projects/fixture-project/fixture.txt');
  assert.match(apiFileOperation.content, /fixture file content/);
  assert.equal(apiFileOperation.estimatedDurationMs, 1000);
  assert.equal(apiFileOperation.durationSource, 'estimated');
  const apiBashOperation = adapter.messages
    .flatMap((message) => message.content || [])
    .find((part) => part.id === 'fixture-bash-tool');
  assert.equal(apiBashOperation.estimatedDurationMs, 3000);
  assert.equal(apiBashOperation.durationSource, 'estimated');

  const cacheBytes = fs.readFileSync(output, 'utf8');
  for (const forbidden of [
    'inner_user_ip',
    'local_device_id',
    'trace_id',
    'cookie',
    'authorization',
    'fixture-local-user',
    'fixture-secret',
  ]) {
    assert.equal(cacheBytes.includes(forbidden), false, `cache leaked ${forbidden}`);
  }
});

test('Doubao importer upgrades equal-sequence cached tool summaries with current details', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-tool-upgrade-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const initial = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);

  const db = new Database(output);
  const assistant = db.prepare("SELECT id, content_json FROM messages WHERE role='assistant'").get();
  const legacyContent = JSON.parse(assistant.content_json).map((part) =>
    part.type === 'toolCall'
      ? { type: part.type, id: part.id, name: part.name, arguments: null, status: part.status, summary: part.summary }
      : part
  );
  legacyContent.push({
    type: 'toolCall',
    id: 'historical-tool-pruned-from-current-snapshot',
    name: 'file_operation',
    arguments: null,
    status: null,
    summary: '历史工具摘要',
  });
  db.prepare('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(legacyContent), assistant.id);
  db.close();

  const refresh = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(refresh.status, 0, refresh.stderr || refresh.stdout);

  const refreshed = new Database(output, { readonly: true });
  t.after(() => refreshed.close());
  const content = JSON.parse(
    refreshed.prepare("SELECT content_json FROM messages WHERE role='assistant'").get().content_json
  );
  const fileOperation = content.find((part) => part.id === 'fixture-file-tool');
  assert.equal(fileOperation.path, '/Users/example/Projects/fixture-project/fixture.txt');
  assert.match(fileOperation.content, /fixture file content/);
  assert.equal(
    content.find((part) => part.id === 'historical-tool-pruned-from-current-snapshot').summary,
    '历史工具摘要'
  );
});

test('Doubao importer rebuilds an incomplete cache file', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-empty-cache-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  fs.writeFileSync(output, '');

  const result = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const db = new Database(output, { readonly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT name, root_path FROM projects').get(), {
    name: 'Fixture Project',
    root_path: '/Users/example/Projects/fixture-project',
  });
});

test('Doubao importer preserves cached history when Chromium blobs disappear', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-degraded-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const initial = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);

  const degradedRecords = path.join(tempDir, 'directory-only.jsonl');
  const directoryRecord = fs.readFileSync(RECORDS, 'utf8').split('\n').find(Boolean);
  fs.writeFileSync(degradedRecords, `${directoryRecord}\n`, 'utf8');
  const refresh = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', degradedRecords, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(refresh.status, 0, refresh.stderr || refresh.stdout);

  const db = new Database(output, { readonly: true });
  t.after(() => db.close());
  const project = db.prepare('SELECT root_path FROM projects').get();
  const session = db.prepare('SELECT created_at, updated_at, model, model_key FROM sessions').get();
  const messages = db.prepare('SELECT role, model, content_json FROM messages ORDER BY timestamp').all();
  assert.equal(project.root_path, '/Users/example/Projects/fixture-project');
  assert.equal(session.model, 'Fixture Model');
  assert.equal(session.model_key, 'fixture-model-key');
  assert.ok(session.created_at);
  assert.ok(session.updated_at);
  assert.equal(messages.length, 2);
  assert.match(messages[0].content_json, /fixture question/);
  assert.match(messages[1].content_json, /fixture answer/);
});

test('cachePathFor derives distinct per-source cache paths and respects DOUBAO_CACHE_PATH', () => {
  const store = require('../lib/platforms/doubao-store');
  const original = process.env.DOUBAO_CACHE_PATH;
  delete process.env.DOUBAO_CACHE_PATH;
  try {
    const pathA = store.cachePathFor('/Users/alice/.doubao/agent_mode/workspace');
    const pathB = store.cachePathFor('/Users/bob/.doubao/agent_mode/workspace');
    assert.notEqual(pathA, pathB);
    assert.match(pathA, /doubao-[0-9a-f]{8}\.sqlite$/);
    assert.match(pathB, /doubao-[0-9a-f]{8}\.sqlite$/);
    // Deterministic: same source yields same path
    assert.equal(store.cachePathFor('/Users/alice/.doubao/agent_mode/workspace'), pathA);
    // Explicit env override takes precedence
    process.env.DOUBAO_CACHE_PATH = '/custom/global-cache.sqlite';
    assert.equal(store.cachePathFor('/any/source'), '/custom/global-cache.sqlite');
  } finally {
    if (original === undefined) delete process.env.DOUBAO_CACHE_PATH;
    else process.env.DOUBAO_CACHE_PATH = original;
  }
});

test('listCachedSessions counts tool calls, tool results, and top tools from IndexedDB cache', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-toolstats-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT, display_order INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, section_id TEXT, created_at TEXT, updated_at TEXT, model TEXT, model_key TEXT, source_path TEXT NOT NULL, source_task_id TEXT, source_sequence INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, session_id TEXT, section_id TEXT, role TEXT NOT NULL, timestamp TEXT, model TEXT, model_key TEXT, content_json TEXT NOT NULL, sort_index INTEGER NOT NULL DEFAULT 0, source_sequence INTEGER NOT NULL DEFAULT 0);
  `);
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '3')").run();
  db.prepare("INSERT INTO projects (id, name, root_path) VALUES ('p1', 'Test Project', '/tmp/test')").run();
  db.prepare(
    "INSERT INTO sessions (id, project_id, title, source_path, created_at) VALUES ('s1', 'p1', 'Tool Session', '/fake/source', '2024-01-01T00:00:00Z')"
  ).run();
  db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content_json, timestamp) VALUES ('m1', 's1', 'user', '[{\"type\":\"text\",\"text\":\"hello\"}]', '2024-01-01T00:00:01Z')"
  ).run();
  db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content_json, timestamp) VALUES ('m2', 's1', 'assistant', ?, '2024-01-01T00:00:02Z')"
  ).run(
    JSON.stringify([
      { type: 'text', text: 'running tools' },
      { type: 'toolCall', id: 'tc1', name: 'Bash', arguments: {} },
      { type: 'toolCall', id: 'tc2', name: 'Read', arguments: {} },
      { type: 'toolCall', id: 'tc3', name: 'Bash', arguments: {} },
    ])
  );
  db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content_json, timestamp) VALUES ('m3', 's1', 'tool', '[{\"type\":\"text\",\"text\":\"result 1\"}]', '2024-01-01T00:00:03Z')"
  ).run();
  db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content_json, timestamp) VALUES ('m4', 's1', 'tool', '[{\"type\":\"text\",\"text\":\"result 2\"}]', '2024-01-01T00:00:04Z')"
  ).run();
  db.close();

  const store = require('../lib/platforms/doubao-store');
  const sessions = await store.listCachedSessions(dbPath);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].toolCallCount, 3);
  assert.equal(sessions[0].toolResultCount, 2);
  assert.deepEqual(sessions[0].topTools, [
    { name: 'Bash', count: 2 },
    { name: 'Read', count: 1 },
  ]);
});

test('rowToMessage marks tool messages with error indicators as isError=true', () => {
  const store = require('../lib/platforms/doubao-store');

  // Structured: is_error field
  const msgIsError = store.rowToMessage({
    id: 't1',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'failed', is_error: true }]),
  });
  assert.equal(msgIsError.isError, true);

  // Structured: status=error
  const msgStatusError = store.rowToMessage({
    id: 't2',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'failed', status: 'error' }]),
  });
  assert.equal(msgStatusError.isError, true);

  // Text fallback: non-zero exit code
  const msgExitCode = store.rowToMessage({
    id: 't3',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'Command exited with code 127' }]),
  });
  assert.equal(msgExitCode.isError, true);

  // Text fallback: Error: prefix
  const msgErrorPrefix = store.rowToMessage({
    id: 't4',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'Error: something went wrong' }]),
  });
  assert.equal(msgErrorPrefix.isError, true);

  // Single-object content_json (not array) with isError
  const msgSingleObject = store.rowToMessage({
    id: 't5',
    role: 'tool',
    content_json: JSON.stringify({ type: 'text', text: 'failed', isError: true }),
  });
  assert.equal(msgSingleObject.isError, true);

  // Success tool message → false
  const msgSuccess = store.rowToMessage({
    id: 't6',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'ok', status: 'success' }]),
  });
  assert.equal(msgSuccess.isError, false);

  // status=null must not trigger error (common in toolCall parts)
  const msgNullStatus = store.rowToMessage({
    id: 't7',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'toolCall', name: 'Bash', status: null }]),
  });
  assert.equal(msgNullStatus.isError, false);

  // Zero exit code → not an error
  const msgExitZero = store.rowToMessage({
    id: 't8',
    role: 'tool',
    content_json: JSON.stringify([{ type: 'text', text: 'Command exited with code 0' }]),
  });
  assert.equal(msgExitZero.isError, false);

  // Non-tool message stays false even with error-looking content
  const msgAssistant = store.rowToMessage({
    id: 't9',
    role: 'assistant',
    content_json: JSON.stringify([{ type: 'text', text: 'Error: simulated', is_error: true }]),
  });
  assert.equal(msgAssistant.isError, false);
});

test('searchCachedSessions uses FTS5 to find sessions and matching messages', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-fts-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const result = spawnSync(
    process.env.PYTHON || 'python3',
    [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // Verify FTS table exists and is populated.
  const db = new Database(output, { readonly: true });
  t.after(() => db.close());
  const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM messages_fts').get().c;
  assert.ok(ftsCount >= 2, `expected at least 2 FTS rows, got ${ftsCount}`);

  const store = require('../lib/platforms/doubao-store');

  // Single-term search: "fixture" appears in both user and assistant messages.
  const results = await store.searchCachedSessions(output, 'fixture');
  assert.equal(results.length, 1);
  assert.equal(results[0].sessionId, 'fixture-conversation');
  assert.equal(results[0].platform, 'doubao');
  assert.equal(results[0].project, 'Fixture Project');
  assert.ok(results[0].matches.length >= 1, 'expected at least one message match');
  const matchTexts = results[0].matches.map((m) => m.snippet.toLowerCase());
  assert.ok(
    matchTexts.some((s) => s.includes('fixture question')),
    'user message should match'
  );
  assert.ok(
    matchTexts.some((s) => s.includes('fixture answer')),
    'assistant message should match'
  );

  // Multi-term AND search: both terms must appear in the session.
  const andResults = await store.searchCachedSessions(output, 'fixture question');
  assert.equal(andResults.length, 1);
  assert.equal(andResults[0].sessionId, 'fixture-conversation');

  // Search for a term not present → no results.
  const noResults = await store.searchCachedSessions(output, 'nonexistent-keyword-xyz');
  assert.equal(noResults.length, 0);

  // Empty query → no results.
  const emptyResults = await store.searchCachedSessions(output, '   ');
  assert.equal(emptyResults.length, 0);
});

test('estimateToolDurationMs memoizes by tool name and returns deterministic results', () => {
  const doubao = require('../lib/platforms/doubao');
  const shared = require('../lib/platforms/shared');
  // Clear module-level memo caches for a deterministic baseline.
  shared.toolDurationCache.clear();
  doubao.assistantDurationCache.clear();

  const r1 = shared.estimateToolDurationMs('Bash');
  const r2 = shared.estimateToolDurationMs('bash');
  const r3 = shared.estimateToolDurationMs('BASH');
  assert.equal(r1, 3000);
  assert.equal(r2, 3000);
  assert.equal(r3, 3000);
  // Same lowercased name → single cache entry.
  assert.equal(shared.toolDurationCache.size, 1);

  const readResult = shared.estimateToolDurationMs('Read');
  assert.equal(readResult, 500);
  assert.equal(shared.toolDurationCache.size, 2);

  // Calling again does not grow cache.
  shared.estimateToolDurationMs('Read');
  assert.equal(shared.toolDurationCache.size, 2);

  // estimateAssistantDurationMs memoizes by text length.
  const a1 = doubao.estimateAssistantDurationMs(300);
  const a2 = doubao.estimateAssistantDurationMs(300);
  assert.equal(a1, a2);
  assert.equal(doubao.assistantDurationCache.size, 1);
  doubao.estimateAssistantDurationMs(0);
  assert.equal(doubao.assistantDurationCache.size, 2);
});

test('stripDoubaoNoise removes injected context blocks (current-state, system-reminder, etc.)', () => {
  const doubao = require('../lib/platforms/doubao');
  const cleaned = doubao.stripDoubaoNoise(
    '两项时间校验都通过了，还要修改配置吗？\n' +
      '<current-state>\nProject: fixture-log-collector\nFolders:\n- /Users/example/Projects/fixture-log-collector\n</current-state>'
  );
  assert.equal(cleaned, '两项时间校验都通过了，还要修改配置吗？');
  assert.equal(doubao.stripDoubaoNoise('hello\n<system-reminder>injected</system-reminder> world'), 'hello\n world');
  assert.equal(
    doubao.stripDoubaoNoise('<usage_guide>rules</usage_guide>\n<current-state>state</current-state>task'),
    'task'
  );
  assert.equal(doubao.stripDoubaoNoise(''), '');
});

test('mergeDoubaoMessages dedupes same user message when the cached copy carries injected blocks', () => {
  const doubao = require('../lib/platforms/doubao');
  const make = (role, text, extra = {}) => ({ role, content: [{ type: 'text', text }], ...extra });
  const question = '两项时间校验都通过了，还要修改配置吗？';
  const trajectory = [make('user', question, { timestamp: '2026-10-13T07:53:14.745Z' })];
  const cached = [
    make('user', `${question}\n<current-state>\nProject: fixture-log-collector\n</current-state>`, {
      id: '58404863764344322',
      timestamp: '2026-10-13T07:52:43.403Z',
    }),
  ];
  const merged = doubao.mergeDoubaoMessages(trajectory, cached);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, '58404863764344322');
  assert.equal(merged[0].content[0].text.split('\n')[0], question);
});

test('mergeDoubaoMessages keeps distinct messages from both sources while dropping true duplicates', () => {
  const doubao = require('../lib/platforms/doubao');
  const make = (role, text, ts) => ({ role, content: [{ type: 'text', text }], timestamp: ts });
  const trajectory = [make('user', 'A', '2026-10-13T00:00:01Z'), make('user', 'B', '2026-10-13T00:00:02Z')];
  const cached = [
    make('user', 'A\n<system-reminder>x</system-reminder>', '2026-10-13T00:00:01Z'),
    make('user', 'C', '2026-10-13T00:00:03Z'),
  ];
  const merged = doubao.mergeDoubaoMessages(trajectory, cached);
  assert.equal(merged.length, 3);
  const texts = merged.map((m) => m.content[0].text.split('\n')[0]).sort();
  assert.deepEqual(texts, ['A', 'B', 'C']);
});

test('parseDoubaoSessionFile caches parsed result by mtime+size', async (t) => {
  const doubao = require('../lib/platforms/doubao');
  doubao.clearDoubaoSessionCache();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-sessioncache-'));
  t.after(() => {
    doubao.clearDoubaoSessionCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const trajPath = path.join(tempDir, 'trajectory.jsonl');
  const records = [
    { role: 'user', content: 'hello world' },
    {
      role: 'assistant',
      content: 'hi there',
      tool_calls: [{ id: 'tc1', function: { name: 'Bash', arguments: '{}' } }],
    },
    { role: 'tool', content: 'ok', tool_call_id: 'tc1', name: 'Bash' },
  ];
  fs.writeFileSync(trajPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  assert.equal(doubao.doubaoSessionCache.size, 0);

  const first = await doubao.parseDoubaoSessionFile(trajPath);
  assert.equal(first.messages.length, 3);
  assert.equal(doubao.doubaoSessionCache.size, 1);
  const cacheEntry = doubao.doubaoSessionCache.get(trajPath);
  assert.ok(cacheEntry, 'cache entry should exist');
  assert.ok(typeof cacheEntry.mtimeMs === 'number');
  assert.ok(typeof cacheEntry.size === 'number');
  assert.equal(cacheEntry.result, first);

  // Second call returns the cached object (same reference).
  const second = await doubao.parseDoubaoSessionFile(trajPath);
  assert.strictEqual(second, first, 'second call should return cached result');
  assert.equal(doubao.doubaoSessionCache.size, 1);

  // Modify file → cache invalidated, fresh parse.
  await new Promise((resolve) => setTimeout(resolve, 10));
  fs.writeFileSync(trajPath, `${JSON.stringify({ role: 'user', content: 'changed' })}\n`, 'utf8');
  const third = await doubao.parseDoubaoSessionFile(trajPath);
  assert.notStrictEqual(third, first, 'modified file should produce a new parse result');
  assert.equal(third.messages.length, 1);
  assert.equal(third.messages[0].content[0].text, 'changed');
});

test('Doubao importer orders mixed ISO and epoch timestamps by real time', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-timestamp-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const script = `
import importlib.util
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("doubao_import", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

projects = {
    "fixture-project": {
        "id": "fixture-project",
        "name": "Fixture Project",
        "root_path": "/tmp/fixture-project",
        "display_order": 0,
    }
}
sessions = {
    "fixture-conversation": {
        "project_id": "fixture-project",
        "title": "Fixture Session",
        "sequence": 1,
    }
}
messages = {
    "iso-first": {
        "id": "iso-first",
        "conversation_id": "fixture-conversation",
        "role": "user",
        "timestamp": "2023-11-14T22:13:20Z",
        "model_key": "model-a",
        "content": [{"type": "text", "text": "fixture ISO"}],
        "sort_index": 0,
        "sequence": 1,
    },
    "epoch-second": {
        "id": "epoch-second",
        "conversation_id": "fixture-conversation",
        "role": "assistant",
        "timestamp": 1700000001000,
        "model_key": "model-b",
        "content": [{"type": "text", "text": "fixture epoch"}],
        "sort_index": 1,
        "sequence": 2,
    },
}
models = {"model-a": "Fixture Model A", "model-b": "Fixture Model B"}
module.write_cache(Path(sys.argv[2]), Path(sys.argv[3]), projects, sessions, messages, models, 0)
`;
  const result = spawnSync(process.env.PYTHON || 'python3', ['-c', script, IMPORTER, output, tempDir], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const db = new Database(output, { readonly: true });
  t.after(() => db.close());
  const session = db.prepare('SELECT created_at, updated_at, model, model_key FROM sessions').get();
  assert.deepEqual(session, {
    created_at: '2023-11-14T22:13:20Z',
    updated_at: '1700000001000',
    model: 'Fixture Model B',
    model_key: 'model-b',
  });
});

test('Doubao importer ignores caches written by a different schema version', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentxray-doubao-schema-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const output = path.join(tempDir, 'doubao.sqlite');
  const args = [IMPORTER, '--source', tempDir, '--records', RECORDS, '--output', output];
  const initial = spawnSync(process.env.PYTHON || 'python3', args, { encoding: 'utf8' });
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);

  const db = new Database(output);
  db.prepare("UPDATE meta SET value='2' WHERE key='schema_version'").run();
  db.prepare(
    'INSERT INTO messages (id, conversation_id, role, content_json) VALUES (\'stale-old-schema\', \'fixture-conversation\', \'user\', \'[{"type":"text","text":"stale"}]\')'
  ).run();
  db.close();

  const rebuild = spawnSync(process.env.PYTHON || 'python3', args, { encoding: 'utf8' });
  assert.equal(rebuild.status, 0, rebuild.stderr || rebuild.stdout);

  const rebuilt = new Database(output, { readonly: true });
  t.after(() => rebuilt.close());
  assert.equal(rebuilt.prepare("SELECT COUNT(*) AS count FROM messages WHERE id='stale-old-schema'").get().count, 0);
  const version = rebuilt.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value;
  assert.equal(version, '3');
});
