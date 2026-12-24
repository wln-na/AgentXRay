const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('../frontend/node_modules/esbuild');

const file = path.join(__dirname, '../frontend/src/views/attention/sessionIdentity.ts');
const compiled = esbuild.transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' });
const loaded = new Module(file, module);
loaded._compile(compiled.code, file);
const { sessionIdentity } = loaded.exports;

const ref = {
  title: '修复发送失败',
  session_id: 'session-1',
  platform: 'codex',
  cwd: '/projects/sidecar',
  project_path: '/projects/sidecar',
};
const item = {
  title: '阻塞：修复发送失败',
  platform: 'codex',
  project_path: '/projects/sidecar',
  session_refs: [ref],
};

test('single-session identity omits only text already shown in the overview', () => {
  for (const title of ['修复发送失败', '阻塞：修复发送失败', '阻塞: 修复发送失败', ' 阻塞 ： 修复发送失败 ']) {
    assert.deepEqual(sessionIdentity({ ...item, title }, ref, '阻塞'), {
      title: null,
      platform: null,
      directory: null,
    });
  }
});

test('different titles and another kind or interior prefix remain visible', () => {
  for (const title of ['待跟进：修复发送失败', '请检查阻塞：修复发送失败', '修复发送失败及其他问题']) {
    assert.equal(sessionIdentity({ ...item, title }, ref, '阻塞').title, ref.title);
  }
  const spaced = { ...ref, title: '  修复\n发送失败  ' };
  assert.equal(sessionIdentity({ ...item, title: '阻塞：修复 发送失败' }, spaced, '阻塞').title, null);
  assert.equal(sessionIdentity(item, { ...ref, title: '  另一标题  ' }, '阻塞').title, '  另一标题  ');
});

test('different platform and full directory paths are preserved independently', () => {
  assert.deepEqual(sessionIdentity(item, { ...ref, platform: 'claude-code', cwd: '/other/sidecar' }, '阻塞'), {
    title: null,
    platform: 'claude-code',
    directory: '/other/sidecar',
  });
  for (const cwd of ['/projects/Sidecar', '/projects/side  car', '/projects/sidecar/']) {
    assert.equal(sessionIdentity(item, { ...ref, cwd }, '阻塞').directory, cwd);
  }
});

test('directory uses cwd first, then project path, and retains unknown information', () => {
  assert.equal(sessionIdentity(item, { ...ref, cwd: null }, '阻塞').directory, null);
  assert.equal(sessionIdentity(item, { ...ref, cwd: null, project_path: null }, '阻塞').directory, '目录未知');
  assert.equal(sessionIdentity({ ...item, project_path: null }, ref, '阻塞').directory, ref.cwd);
});

test('missing titles retain the session id fallback even when the parent title matches', () => {
  for (const title of [null, '', '   ']) {
    assert.equal(sessionIdentity({ ...item, title: ref.session_id }, { ...ref, title }, '阻塞').title, ref.session_id);
  }
});

test('multi-session evidence always retains each session identity', () => {
  assert.deepEqual(
    sessionIdentity({ ...item, session_refs: [ref, { ...ref, session_id: 'session-2' }] }, ref, '阻塞'),
    {
      title: ref.title,
      platform: ref.platform,
      directory: ref.cwd,
    }
  );
});
