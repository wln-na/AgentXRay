const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');
const { renderToStaticMarkup } = require('../frontend/node_modules/react-dom/server');
const frontend = path.resolve(__dirname, '../frontend');
const bundle = buildSync({
  absWorkingDir: frontend,
  stdin: {
    contents: `export { ComposerSurface } from './src/views/sessions/SessionComposer';
    export * from './src/views/sessions/composerState'; export { ApiError } from './src/api/client';`,
    resolveDir: frontend,
    loader: 'tsx',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
}).outputFiles[0].text;
const previousWindow = global.window;
global.window = { matchMedia: () => ({ matches: false }) };
const filename = path.join(frontend, 'composer-test.cjs');
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded.paths = Module._nodeModulePaths(frontend);
try {
  loaded._compile(bundle, filename);
} finally {
  if (previousWindow) global.window = previousWindow;
  else delete global.window;
}
const { ComposerSurface, composerKey, composerEntry, setComposerDraft, submitComposer, useComposerStore, ApiError } =
  loaded.exports;
const { enhanceComposer, undoComposerDraft, redoComposerDraft, cancelComposerEnhancement } = loaded.exports;
function all(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(all)];
}
function surface(extra = {}) {
  return ComposerSurface({
    value: '继续处理',
    onChange() {},
    onSend() {},
    canSend: true,
    phase: 'idle',
    reason: '',
    notice: '',
    platformLabel: 'Codex',
    model: '沿用会话模型',
    reference: '会话：a',
    contextText: '上下文用量未记录',
    loadedUserCount: 1,
    ...extra,
  });
}

describe('session composer controls', () => {
  it('enhances via a non-submit button and supports undo/redo without sending', () => {
    const calls = [];
    const tree = surface({
      onEnhance: () => calls.push('enhance'),
      canEnhance: true,
      onUndo: () => calls.push('undo'),
      onRedo: () => calls.push('redo'),
    });
    const button = all(tree).find((n) => n.props['aria-label'] === '增强提示词');
    assert.ok(button);
    assert.equal(button.props.type, 'button');
    button.props.onClick();
    const input = all(tree).find((n) => n.type === 'textarea');
    for (const extra of [
      { metaKey: true },
      { ctrlKey: true, shiftKey: true },
      { ctrlKey: true, nativeEvent: { isComposing: true } },
    ]) {
      input.props.onKeyDown({ key: 'z', nativeEvent: {}, preventDefault() {}, ...extra });
    }
    assert.deepEqual(calls, ['enhance', 'undo', 'redo']);
    const busy = all(surface({ onEnhance() {}, canEnhance: true, enhancing: true }));
    assert.equal(busy.find((n) => n.props['aria-label'] === '增强提示词').props.disabled, true);
  });
  it('renders the input, target, actual metadata, and disabled fallback without fake selectors', () => {
    const html = renderToStaticMarkup(surface({ canSend: false, reason: '该平台暂不支持续聊', onOpen() {} }));
    assert.match(html, /textarea/);
    assert.match(html, /继续当前会话/);
    assert.match(html, /该平台暂不支持续聊/);
    assert.match(html, /在原应用中打开/);
    assert.match(html, /上下文用量未记录/);
    assert.doesNotMatch(html, /glm-5|55 tok|361K/);
    const button = all(surface({ canSend: false })).find((n) => n.props.type === 'submit');
    assert.equal(button.props.disabled, true);
  });
  it('supports Enter send while preserving Shift+Enter and Chinese composition', () => {
    let count = 0;
    const input = all(surface({ onSend: () => count++ })).find((n) => n.type === 'textarea');
    const key = (extra) => input.props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {}, ...extra });
    key({ shiftKey: true });
    key({ nativeEvent: { isComposing: true } });
    key({ keyCode: 229 });
    assert.equal(count, 0);
    key({});
    assert.equal(count, 1);
    const disabled = all(surface({ canSend: false, onSend: () => count++ })).find((n) => n.type === 'form');
    disabled.props.onSubmit({ preventDefault() {} });
    assert.equal(count, 1);
  });
  it('offers recovery for unknown delivery and keeps child transcripts read-only', () => {
    const unknown = all(surface({ phase: 'unknown' }));
    assert.equal(unknown.find((n) => n.type === 'textarea').props.disabled, true);
    assert.equal(unknown.find((n) => n.props.type === 'submit').props['aria-label'], '检查发送结果');
    const child = renderToStaticMarkup(surface({ readOnly: true, canSend: false }));
    assert.match(child, /请返回主会话继续/);
  });
});

describe('composer enhancement history and isolation', () => {
  const key = composerKey({ platform: 'codex', sessionId: 'enhance' });
  it('restores exact originals through repeated enhancements, edits, undo and redo', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '  原文\n内容  ');
    await enhanceComposer(key, async (text) => {
      assert.equal(text, '  原文\n内容  ');
      return { rewrite: '润色一' };
    });
    assert.equal(composerEntry(key).draft, '润色一');
    undoComposerDraft(key);
    assert.equal(composerEntry(key).draft, '  原文\n内容  ');
    redoComposerDraft(key);
    setComposerDraft(key, '润色一加编辑');
    await enhanceComposer(key, async () => ({ rewrite: '润色二' }));
    undoComposerDraft(key);
    assert.equal(composerEntry(key).draft, '润色一加编辑');
    undoComposerDraft(key);
    assert.equal(composerEntry(key).draft, '润色一');
    setComposerDraft(key, '新分支');
    redoComposerDraft(key);
    assert.equal(composerEntry(key).draft, '新分支');
  });
  it('discards stale results after edit-and-restore or session cancellation', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '原文');
    let finish;
    const pending = enhanceComposer(
      key,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    assert.equal(composerEntry(key).enhancing, true);
    assert.equal(await enhanceComposer(key, () => assert.fail('duplicate request')), false);
    setComposerDraft(key, '编辑');
    setComposerDraft(key, '原文');
    finish({ rewrite: '旧结果' });
    assert.equal(await pending, false);
    assert.equal(composerEntry(key).draft, '原文');
    const canceled = enhanceComposer(
      key,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    cancelComposerEnhancement(key);
    setComposerDraft('other', '别的会话');
    finish({ rewrite: '不得回填' });
    assert.equal(await canceled, false);
    assert.equal(composerEntry('other').draft, '别的会话');
    assert.equal(composerEntry(key).draft, '原文');
  });
  it('preserves drafts on invalid results, errors, and input beyond API limits', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '保留');
    for (const result of [
      { rewrite: '' },
      { rewrite: '未解析', raw: true },
      { rewrite: 'a'.repeat(32001) },
      { rewrite: 42 },
    ]) {
      assert.equal(await enhanceComposer(key, async () => result), false);
      assert.equal(composerEntry(key).draft, '保留');
      assert.ok(composerEntry(key).enhanceNotice);
    }
    await enhanceComposer(key, async () => {
      throw new Error('服务不可用');
    });
    assert.match(composerEntry(key).enhanceNotice, /服务不可用/);
    setComposerDraft(key, 'x'.repeat(8001));
    await enhanceComposer(key, () => assert.fail('must not truncate input'));
    assert.equal(composerEntry(key).draft.length, 8001);
  });
});

describe('composer request isolation and delivery', () => {
  const target = { platform: 'codex', sessionId: 'a', dir: '/logs', agent: 'main' };
  const key = composerKey(target);
  it('ignores a late enhancement after sending and clears sent draft history', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '发送前的草稿');
    let finish;
    const enhancement = enhanceComposer(
      key,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    assert.equal(
      await submitComposer(target, async (_target, prompt) => {
        assert.equal(prompt, '发送前的草稿');
        return { ok: true, accepted: true };
      }),
      true
    );
    finish({ rewrite: '不得恢复已发送的草稿' });
    assert.equal(await enhancement, false);
    undoComposerDraft(key);
    assert.equal(composerEntry(key).draft, '');
    assert.deepEqual(composerEntry(key).past, []);
  });
  it('separates same ids by platform, agent and log directory', () => {
    assert.notEqual(key, composerKey({ ...target, platform: 'claude-code' }));
    assert.notEqual(key, composerKey({ ...target, agent: 'other' }));
    assert.notEqual(key, composerKey({ ...target, dir: '/other' }));
  });
  it('sends exact input once and keeps another session draft while waiting', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '  中文\n保留空格  ');
    let finish;
    let count = 0;
    const send = async (sentTarget, prompt, requestId) => {
      count++;
      assert.deepEqual(sentTarget, target);
      assert.equal(prompt, '  中文\n保留空格  ');
      assert.ok(requestId);
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const sending = submitComposer(target, send);
    assert.equal(composerEntry(key).phase, 'sending');
    assert.equal(await submitComposer(target, send), false);
    const other = composerKey({ ...target, sessionId: 'b' });
    setComposerDraft(other, '别的会话草稿');
    finish({ ok: true, accepted: true });
    await sending;
    assert.equal(count, 1);
    assert.equal(composerEntry(key).draft, '');
    assert.equal(composerEntry(other).draft, '别的会话草稿');
    assert.equal(composerEntry(key).phase, 'accepted');
    assert.doesNotMatch(composerEntry(key).notice, /已完成/);
  });
  it('retains failed drafts and uses original identity after ambiguous network errors', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '保持原文');
    await submitComposer(target, async () => {
      throw new ApiError('会话忙碌', 409, 'session_busy');
    });
    assert.equal(composerEntry(key).phase, 'failed');
    assert.equal(composerEntry(key).draft, '保持原文');
    let identity;
    await submitComposer(target, async (_t, _p, id) => {
      identity = id;
      throw new TypeError('Failed to fetch');
    });
    assert.equal(composerEntry(key).phase, 'unknown');
    await submitComposer(
      target,
      async () => assert.fail('Recovery must not send'),
      async (_t, id) => {
        assert.equal(id, identity);
        return { supported: true, request: { request_id: id, state: 'accepted', ok: true, accepted: true } };
      }
    );
    assert.equal(composerEntry(key).phase, 'accepted');
  });
  it('keeps the original request through pending, missing, and failed receipt queries', async () => {
    useComposerStore.setState({ entries: {} });
    setComposerDraft(key, '只发送一次');
    await submitComposer(target, async () => {
      throw new ApiError('处理中', 409, 'send_in_progress');
    });
    const id = composerEntry(key).request.id;
    for (const check of [
      async () => ({ supported: true, request: { state: 'pending' } }),
      async () => ({ supported: true, request: null }),
      async () => {
        throw new ApiError('无法读取', 503, 'compose_unavailable');
      },
    ]) {
      await submitComposer(target, async () => assert.fail('Recovery must not send'), check);
      assert.equal(composerEntry(key).phase, 'unknown');
      assert.equal(composerEntry(key).request.id, id);
      assert.equal(composerEntry(key).draft, '只发送一次');
    }
  });
});
