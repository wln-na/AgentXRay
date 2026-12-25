const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { clampToDisplay } = require('../desktop/lib/window-geometry');
const { expandedWindowHeight } = require('../desktop/lib/bubble-layout');

function createHarness(y, workArea) {
  const source = fs.readFileSync(path.join(__dirname, '../desktop/main.js'), 'utf8');
  const start = source.indexOf("  ipcMain.handle('pet:set-expanded'");
  const end = source.indexOf('\n  });', start) + '\n  });'.length;
  let handler;
  let bounds = { x: 100, y, width: 300, height: 128 };
  const changes = [];
  const sends = [];
  vm.runInNewContext(`let tallBelow = false;\n${source.slice(start, end)}`, {
    WINDOW: { w: 300, h: 128 },
    WINDOW_EXPANDED_H: expandedWindowHeight({ petHeight: 128 }),
    CELL: 6,
    clampToDisplay,
    ipcMain: {
      handle: (_channel, callback) => {
        handler = callback;
      },
    },
    screen: { getDisplayMatching: () => ({ bounds: workArea, workArea }) },
    mainWindow: {
      getBounds: () => ({ ...bounds }),
      setBounds: (next) => {
        bounds = { ...next };
        changes.push(bounds);
      },
    },
    send: (channel, payload) => sends.push({ channel, payload }),
  });
  return { resize: (expanded) => handler({}, expanded), bounds: () => bounds, changes, sends };
}

test('屏幕中央展开五卡时，窗口完整落在工作区内', () => {
  const wa = { x: 0, y: 0, width: 1366, height: 768 };
  const h = createHarness(320, wa);
  h.resize(true);
  assert.equal(h.bounds().height, 562);
  assert.ok(h.bounds().y >= wa.y);
  assert.ok(h.bounds().y + h.bounds().height <= wa.y + wa.height);
  const count = h.changes.length;
  h.resize(true);
  assert.equal(h.changes.length, count, '已展开时不重复移动窗口');
});

test('顶部和底部有足够空间时保留宠物位置，收起也不跳动', () => {
  const wa = { x: 0, y: 38, width: 1470, height: 866 };
  for (const y of [38, 776]) {
    const h = createHarness(y, wa);
    h.resize(true);
    const below = h.sends.at(-1).payload.bubbleBelow;
    assert.equal(below ? h.bounds().y : h.bounds().y + h.bounds().height - 128, y);
    h.resize(false);
    assert.equal(h.bounds().y, y);
    assert.equal(h.bounds().height, 128);
  }
});

test('较矮屏幕和负坐标副屏展开时不越出工作区', () => {
  for (const wa of [
    { x: 0, y: 0, width: 1024, height: 480 },
    { x: -1366, y: -768, width: 1366, height: 730 },
  ]) {
    const h = createHarness(wa.y + 200, wa);
    h.resize(true);
    const b = h.bounds();
    assert.ok(b.height <= wa.height);
    assert.ok(b.y >= wa.y && b.y + b.height <= wa.y + wa.height);
    assert.ok(b.x >= wa.x && b.x + b.width <= wa.x + wa.width);
  }
});
