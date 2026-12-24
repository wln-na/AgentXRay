// 桌宠气泡布局：纯模块，供 Electron 主进程与 renderer 复用同一套尺寸规则。

((root, factory) => {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.PetBubbleLayout = factory();
  }
})(globalThis, () => {
  const BUBBLE_LAYOUT = Object.freeze({
    titleFontSize: 13,
    subtitleFontSize: 12,
    cardHeight: 76,
    expandedCardGap: 10,
    collapsedStackStep: 24,
    maxCollapsed: 3,
    maxExpanded: 5,
    paddingX: 14,
    titleTextY: 32,
    subtitleTextY: 51,
    subtitleLineHeight: 16,
    badgeRadius: 14,
    badgeOffsetX: 34,
    // 圆形描边与阴影在窗口底边保留 6px 空间。
    badgeFootOffsetY: 20,
    expandButtonRadius: 14,
    badgeButtonGap: 6,
    // 隐藏按钮：与右侧徽标对称挂在宠物左脚边，只在鼠标进入窗口时淡入。
    hideButtonRadius: 14,
    hideButtonOffsetX: 34,
    hideButtonFootOffsetY: 20,
    hideButtonFadeStep: 0.18,
    hideButtonHitAlpha: 0.4,
    // 圆形声音开关与隐藏按钮共用横坐标，纵向对齐。
    voiceButtonRadius: 14,
    voiceButtonOffsetY: 52,
    voiceButtonGapY: 6,
    bubbleAnchorGap: 6,
    bubbleEdgeMargin: 4,
    dismissButtonRadius: 9,
    dismissButtonMargin: 8,
  });

  /**
   * 活跃会话徽标的中心点：固定挂在宠物脚边右侧，向下气泡模式下跟随宠物到窗口顶部。
   *
   * @param {{width: number, petHeight: number, height: number, bubbleBelow?: boolean}} input
   * @returns {{x: number, y: number}}
   */
  function badgeCenter(input) {
    const width = Number.isFinite(input?.width) ? input.width : 300;
    const petHeight = Number.isFinite(input?.petHeight) ? input.petHeight : 128;
    const height = Number.isFinite(input?.height) ? input.height : petHeight;
    const bubbleBelow = input?.bubbleBelow === true;
    const scale = Math.min(width, petHeight) / 160;
    const footY = bubbleBelow ? petHeight : height;
    return {
      x: Math.round(width / 2 + BUBBLE_LAYOUT.badgeOffsetX * scale),
      y: Math.round(footY - BUBBLE_LAYOUT.badgeFootOffsetY),
    };
  }

  /**
   * 展开按钮中心点：紧贴徽标右侧，与徽标同一水平中心。
   *
   * @param {{badgeCenter: {x: number, y: number}}} input
   * @returns {{x: number, y: number}}
   */
  function expandButtonCenter(input) {
    const badge = input?.badgeCenter || { x: 0, y: 0 };
    return {
      x: Math.round(
        badge.x + BUBBLE_LAYOUT.badgeRadius + BUBBLE_LAYOUT.expandButtonRadius + BUBBLE_LAYOUT.badgeButtonGap
      ),
      y: badge.y,
    };
  }

  /**
   * 忽略（dismiss）按钮：卡片右侧边缘垂直居中。返回含中心点的命中矩形。
   *
   * @param {{x:number, y:number, w:number, h:number}} card 卡片命中矩形
   * @returns {{x:number, y:number, w:number, h:number, cx:number, cy:number, r:number}}
   */
  function dismissButtonRect(card) {
    const r = BUBBLE_LAYOUT.dismissButtonRadius;
    const cx = Math.round(card.x + card.w - r - BUBBLE_LAYOUT.dismissButtonMargin);
    const cy = Math.round(card.y + card.h / 2);
    return { x: cx - r, y: cy - r, w: r * 2, h: r * 2, cx, cy, r };
  }

  /**
   * 计算一张气泡卡片的 top y。
   * 向上模式：卡片底边距宠物头顶 6px；向下模式：卡片顶边距宠物脚底 6px。
   * nearOffset = 距宠物最近的一端向外数第几层（0 = 最新会话，离宠物最近）。
   *
   * @param {object} input
   * @returns {number}
   */
  function bubbleStackY(input) {
    const bubbleBelow = input?.bubbleBelow === true;
    const cardHeight = Number.isFinite(input?.cardHeight) ? input.cardHeight : BUBBLE_LAYOUT.cardHeight;
    const step = Number.isFinite(input?.step) ? input.step : BUBBLE_LAYOUT.collapsedStackStep;
    const index = Number.isFinite(input?.index) ? input.index : 0;
    const listLength = Number.isFinite(input?.listLength) ? input.listLength : index + 1;
    const nearOffset = Math.max(0, listLength - 1 - index);
    const gap = BUBBLE_LAYOUT.bubbleAnchorGap;
    const edge = BUBBLE_LAYOUT.bubbleEdgeMargin;

    if (bubbleBelow) {
      const petAnchorBelow = Number.isFinite(input?.petAnchorBelow) ? input.petAnchorBelow : 0;
      const height = Number.isFinite(input?.height) ? input.height : petAnchorBelow + cardHeight;
      return Math.min(height - cardHeight - edge, petAnchorBelow + gap + nearOffset * step);
    }

    const anchorY = Number.isFinite(input?.anchorY) ? input.anchorY : null;
    if (anchorY === null) {
      return Math.max(edge, 8 + index * step);
    }
    return Math.max(edge, anchorY - gap - cardHeight - nearOffset * step);
  }

  /**
   * 展开态窗口高度由卡片尺寸计算，主进程与 renderer 共享。
   *
   * @param {{petHeight: number}} input
   * @returns {number}
   */
  function expandedWindowHeight(input) {
    const petHeight = Number.isFinite(input?.petHeight) ? input.petHeight : 128;
    const cardsHeight = BUBBLE_LAYOUT.maxExpanded * BUBBLE_LAYOUT.cardHeight;
    const gapsHeight = (BUBBLE_LAYOUT.maxExpanded - 1) * BUBBLE_LAYOUT.expandedCardGap;
    return petHeight + 6 + cardsHeight + gapsHeight + 8;
  }

  /**
   * 隐藏按钮中心点：与活跃徽标左右对称，挂在宠物脚边左侧。
   * 向下气泡模式（宠物贴屏幕顶、窗口向下长高）同样跟随宠物到窗口顶部。
   *
   * @param {{width: number, petHeight: number, height: number, bubbleBelow?: boolean}} input
   * @returns {{x: number, y: number}}
   */
  function hideButtonCenter(input) {
    const width = Number.isFinite(input?.width) ? input.width : 300;
    const petHeight = Number.isFinite(input?.petHeight) ? input.petHeight : 128;
    const height = Number.isFinite(input?.height) ? input.height : petHeight;
    const bubbleBelow = input?.bubbleBelow === true;
    const scale = Math.min(width, petHeight) / 160;
    const footY = bubbleBelow ? petHeight : height;
    return {
      x: Math.round(width / 2 - BUBBLE_LAYOUT.hideButtonOffsetX * scale),
      y: Math.round(footY - BUBBLE_LAYOUT.hideButtonFootOffsetY),
    };
  }

  /**
   * 喇叭图标锚点：与隐藏按钮纵向对齐，并在上方保留间距。
   *
   * @param {{width: number, petHeight: number, height: number, bubbleBelow?: boolean}} input
   * @returns {{x: number, y: number}}
   */
  function voiceButtonCenter(input) {
    const width = Number.isFinite(input?.width) ? input.width : 300;
    const petHeight = Number.isFinite(input?.petHeight) ? input.petHeight : 128;
    const height = Number.isFinite(input?.height) ? input.height : petHeight;
    const bubbleBelow = input?.bubbleBelow === true;
    const scale = Math.min(width, petHeight) / 160;
    // 与脚边那排按钮用同一个「身体基线」：向下气泡模式跟随宠物到窗口顶部。
    const footY = bubbleBelow ? petHeight : height;
    // 隐藏按钮的纵向位置是固定像素（不随 scale 缩），所以这里取两者的较大值，
    // 保证任何窗口尺寸下都在它上方留出 gap。
    const clearOfHideButton =
      BUBBLE_LAYOUT.hideButtonFootOffsetY +
      BUBBLE_LAYOUT.voiceButtonRadius +
      BUBBLE_LAYOUT.hideButtonRadius +
      BUBBLE_LAYOUT.voiceButtonGapY;
    return {
      x: hideButtonCenter(input).x,
      y: Math.round(footY - Math.max(BUBBLE_LAYOUT.voiceButtonOffsetY * scale, clearOfHideButton)),
    };
  }

  /**
   * 圆形声音开关的命中区。
   * @param {{width: number, petHeight: number, height: number, bubbleBelow?: boolean}} input
   * @returns {{x: number, y: number, w: number, h: number, cx: number, cy: number}}
   */
  function voiceControlRect(input) {
    const center = voiceButtonCenter(input);
    const r = BUBBLE_LAYOUT.voiceButtonRadius;
    return { ...circleRect(center, r), cx: center.x, cy: center.y };
  }

  /**
   * 圆形按钮的矩形命中区（渲染层与单测共用，避免各处重复 ±r 手算）。
   *
   * @param {{x: number, y: number}} center
   * @param {number} r
   * @returns {{x: number, y: number, w: number, h: number}}
   */
  function circleRect(center, r) {
    const cx = Number.isFinite(center?.x) ? center.x : 0;
    const cy = Number.isFinite(center?.y) ? center.y : 0;
    const radius = Number.isFinite(r) && r > 0 ? r : 0;
    return { x: cx - radius, y: cy - radius, w: radius * 2, h: radius * 2 };
  }

  return {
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
  };
});
