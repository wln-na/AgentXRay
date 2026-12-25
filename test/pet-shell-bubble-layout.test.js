const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BUBBLE_LAYOUT,
  expandedWindowHeight,
  badgeCenter,
  expandButtonCenter,
  hideButtonCenter,
  voiceButtonCenter,
  voiceControlRect,
  circleRect,
  bubbleStackY,
  dismissButtonRect,
} = require('../desktop/lib/bubble-layout');

test('气泡文字使用易读字号，并同步放大卡片布局', () => {
  assert.equal(BUBBLE_LAYOUT.titleFontSize, 13);
  assert.equal(BUBBLE_LAYOUT.subtitleFontSize, 12);
  assert.ok(BUBBLE_LAYOUT.subtitleTextY + BUBBLE_LAYOUT.subtitleLineHeight < BUBBLE_LAYOUT.cardHeight - 4);
  assert.ok(BUBBLE_LAYOUT.collapsedStackStep > 21, '叠层应露出完整的平台与状态行');
});

test('展开窗口高度可容纳 5 张放大后的卡片', () => {
  const height = expandedWindowHeight({ petHeight: 128 });
  const firstY = bubbleStackY({
    anchorY: height - 112,
    cardHeight: BUBBLE_LAYOUT.cardHeight,
    step: BUBBLE_LAYOUT.cardHeight + BUBBLE_LAYOUT.expandedCardGap,
    index: 0,
    listLength: 5,
  });
  const lastBottom = firstY + 5 * BUBBLE_LAYOUT.cardHeight + 4 * BUBBLE_LAYOUT.expandedCardGap;
  assert.ok(firstY >= BUBBLE_LAYOUT.bubbleEdgeMargin);
  assert.ok(lastBottom <= height - 112 - BUBBLE_LAYOUT.bubbleAnchorGap);
});

test('活跃会话徽标锚定在宠物脚边右侧，且向下气泡模式跟随宠物到窗口顶部', () => {
  assert.deepEqual(badgeCenter({ width: 300, petHeight: 128, height: 128, bubbleBelow: false }), {
    x: 177,
    y: 108,
  });
  assert.deepEqual(badgeCenter({ width: 300, petHeight: 128, height: 430, bubbleBelow: true }), {
    x: 177,
    y: 108,
  });
});

test('展开按钮紧贴在徽标右侧，保持同一水平中心', () => {
  assert.deepEqual(expandButtonCenter({ badgeCenter: { x: 177, y: 114 } }), {
    x: 211,
    y: 114,
  });
});

test('四枚控件尺寸一致，脚边底板保留阴影空间且右侧圆形不重叠', () => {
  for (const radius of [
    BUBBLE_LAYOUT.badgeRadius,
    BUBBLE_LAYOUT.expandButtonRadius,
    BUBBLE_LAYOUT.hideButtonRadius,
    BUBBLE_LAYOUT.voiceButtonRadius,
  ]) {
    assert.equal(radius, 14);
  }
  for (const height of [128, 480, 562]) {
    for (const bubbleBelow of [false, true]) {
      const geom = { width: 300, petHeight: 128, height, bubbleBelow };
      const badge = badgeCenter(geom);
      const expand = expandButtonCenter({ badgeCenter: badge });
      const footY = bubbleBelow ? geom.petHeight : height;
      for (const center of [hideButtonCenter(geom), badge, expand]) {
        assert.ok(center.y + 14 <= footY - 6, '描边和阴影不贴窗口底边');
        assert.ok(center.x - 14 >= 0 && center.x + 14 <= geom.width);
      }
      assert.equal(expand.x - badge.x - 28, 6);
    }
  }
});

test('向下气泡模式的卡片顶端距宠物脚底固定 6px，而不是被卡片高度撑远', () => {
  assert.equal(
    bubbleStackY({
      bubbleBelow: true,
      petAnchorBelow: 116,
      height: 430,
      cardHeight: 48,
      step: 20,
      index: 0,
      listLength: 1,
    }),
    122
  );
});

test('向上气泡模式的卡片底边距宠物头顶固定 6px', () => {
  assert.equal(
    bubbleStackY({
      bubbleBelow: false,
      anchorY: 318,
      height: 430,
      cardHeight: 48,
      step: 20,
      index: 0,
      listLength: 1,
    }),
    264
  );
});

test('忽略按钮锚定卡片右侧边缘垂直居中，并落在卡片命中区内', () => {
  const card = { x: 10, y: 20, w: 280, h: 48 };
  const b = dismissButtonRect(card);
  assert.equal(b.r, BUBBLE_LAYOUT.dismissButtonRadius);
  // 水平中心贴近右边缘（留 margin），垂直中心即卡片中心
  assert.equal(b.cx, card.x + card.w - b.r - BUBBLE_LAYOUT.dismissButtonMargin);
  assert.equal(b.cy, card.y + card.h / 2);
  // 命中矩形完整包住按钮且不越出卡片
  assert.equal(b.x, b.cx - b.r);
  assert.equal(b.w, b.r * 2);
  assert.ok(b.x >= card.x && b.x + b.w <= card.x + card.w, 'button stays inside the card');
  assert.ok(b.y >= card.y && b.y + b.h <= card.y + card.h, 'button stays inside the card vertically');
});

test('隐藏按钮与活跃徽标左右对称挂在宠物脚边', () => {
  const geom = { width: 300, petHeight: 128, height: 128, bubbleBelow: false };
  const badge = badgeCenter(geom);
  const hide = hideButtonCenter(geom);
  assert.equal(hide.y, badge.y);
  assert.equal(hide.x + badge.x, 300, '两侧按钮关于窗口中线对称');
  assert.ok(hide.x < geom.width / 2, '隐藏按钮在宠物左侧');
});

test('向下气泡模式下隐藏按钮跟随宠物贴到窗口顶部', () => {
  const geom = { width: 300, petHeight: 128, height: 430, bubbleBelow: true };
  assert.deepEqual(hideButtonCenter(geom), hideButtonCenter({ ...geom, height: 128, bubbleBelow: false }));
  assert.ok(hideButtonCenter(geom).y < 430 - 100, '按钮贴在宠物脚边，而不是展开窗底部');
});

test('circleRect 生成以中心点为中心的方形命中区，非法半径退化为零面积', () => {
  assert.deepEqual(circleRect({ x: 100, y: 50 }, 11), { x: 89, y: 39, w: 22, h: 22 });
  assert.deepEqual(circleRect({ x: 0, y: 0 }, -3), { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(circleRect(null, 5), { x: -5, y: -5, w: 10, h: 10 });
});

test('语音按钮挂在隐藏按钮正上方，任何窗口尺寸下都不重叠', () => {
  const geoms = [
    { width: 300, petHeight: 430, height: 430 },
    { width: 300, petHeight: 128, height: 128 },
    { width: 300, petHeight: 128, height: 128, bubbleBelow: true },
    { width: 300, petHeight: 300, height: 300 },
  ];
  for (const geom of geoms) {
    const voice = voiceButtonCenter(geom);
    const hide = hideButtonCenter(geom);
    assert.equal(voice.x, hide.x, '两个图标的中心必须纵向对齐');
    const gap = Math.hypot(voice.x - hide.x, voice.y - hide.y);
    assert.ok(
      gap >= BUBBLE_LAYOUT.voiceButtonRadius + BUBBLE_LAYOUT.hideButtonRadius,
      `窗口 ${JSON.stringify(geom)} 下语音按钮与隐藏按钮重叠（距离 ${gap.toFixed(1)}）`
    );
    assert.ok(voice.y < hide.y, '语音按钮应在隐藏按钮上方');
  }
});

test('语音按钮在两种窗口形态下都完整落在窗口内', () => {
  for (const geom of [
    { width: 300, petHeight: 430, height: 430 },
    { width: 300, petHeight: 128, height: 128, bubbleBelow: true },
  ]) {
    const c = voiceButtonCenter(geom);
    const rect = circleRect(c, BUBBLE_LAYOUT.voiceButtonRadius);
    assert.ok(rect.x >= 0 && rect.y >= 0, '不能超出左/上边界');
    assert.ok(rect.x + rect.w <= geom.width, '不能超出右边界');
    assert.ok(rect.y + rect.h <= geom.height, '不能超出下边界');
  }
});

test('圆形声音开关完整落在窗口内，并与隐藏按钮保持间距', () => {
  for (const width of [160, 200, 300]) {
    for (const height of [128, 562]) {
      for (const bubbleBelow of [false, true]) {
        const geom = { width, height, petHeight: 128, bubbleBelow };
        const rect = voiceControlRect(geom);
        const hide = hideButtonCenter(geom);
        assert.equal(rect.cx, hide.x, '收起、展开和向下气泡模式均保持纵向对齐');
        assert.ok(rect.x >= 4 && rect.x + rect.w <= width - 4);
        assert.ok(rect.y >= 0 && rect.y + rect.h <= height);
        assert.ok(rect.y + rect.h < hide.y - BUBBLE_LAYOUT.hideButtonRadius);
        assert.equal(rect.w, rect.h, '移除文字后的按钮为圆形');
        assert.equal(rect.w, BUBBLE_LAYOUT.voiceButtonRadius * 2);
        assert.equal(rect.cx, rect.x + rect.w / 2, '图标位于按钮正中');
        assert.equal(BUBBLE_LAYOUT.hideButtonRadius, BUBBLE_LAYOUT.voiceButtonRadius);
      }
    }
  }
});
