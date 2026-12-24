// 桌面宠物壳渲染入口（renderer）：requestAnimationFrame 循环 + 消费 window.pet 推送。
//
// · 绘制优先级：皮肤帧（PetSpriteRenderer）→ Codex 矢量吉祥物（CodexPet，默认外观）
//   → 内置像素动画（PetPixel，兜底，绝不画空白）。
// · pointer 命中：CodexPet.hotTest()（矢量）或 PetPixel.hotZone()（像素）→ window.pet.setInteractive(bool)。
// · 点击事项卡片 → openWorkItem()；点击宠物 → openSession()（只跳转）。
// · 鼠标左键按住拖拽 → window.pet.drag({phase})（移动窗口由主进程按屏幕光标增量完成；
//   位移超阈值才算拖拽，原地点击仍是「跳回会话」）。
// · 宠物左脚边的「隐藏」按钮（鼠标进入窗口时淡入）→ window.pet.toggleVisible(false)；
//   收起后窗口由主进程隐藏，再用托盘菜单或全局快捷键叫回来。
//
// 无 Node、无 electron、无网络、无 require（只经 window.pet 与 DOM/Canvas）。

(() => {
  const canvas = document.getElementById('pet-canvas');
  const ctx = canvas.getContext('2d');
  // 本地 SVG 只加载一次；帧循环复用已解码图片，避免重复解析路径。
  const controlIcons = {};
  for (const name of ['pet-hide', 'sound-on', 'sound-off']) {
    const image = new Image();
    image.src = `icons/${name}.svg`;
    controlIcons[name] = image;
  }

  const GRID = 16;
  let CELL = 6;
  let GEOM = { w: 160, h: 160, cell: 6 };
  let OFFX = 32;
  let OFFY = 56;

  let dpr = window.devicePixelRatio || 1;
  let running = true;
  // 可见性：visibleState = 用户是否收起了宠物（主进程 pet:visible）；fullscreenPaused = 全屏自动隐藏。
  // 两者任一为真就停掉动画循环，省电也让隐藏真正「安静」。
  let visibleState = true;
  let fullscreenPaused = false;
  let currentState = 'idle';
  let stateChangedAt = performance.now();
  let petState = {
    state: 'idle',
    bubble: '空闲',
    platform: null,
    platformLabel: null,
    sessionId: null,
    title: null,
    agent: null,
    activeCount: 0,
    sessions: [],
  };
  let workItemSnapshot = { revision: -1, items: [] };
  let toast = null;
  let voiceNotice = null;
  let wantInteractive = false;
  let dragging = false;
  let suppressClickUntil = 0;
  const pointer = { x: -9999, y: -9999 };
  // 事项卡片展开态与命中区域（每帧由绘制函数回填）。
  let expanded = false;
  let codexHot = null;
  let winTall = false; // 窗口是否处于加高态（有气泡内容时加高，与 expanded 布局开关解耦）
  let lastTallRequestAt = 0; // 上次窗口高度请求时间（长高失败的冷却重试用）
  let cardRects = []; // { x, y, w, h, item }
  let expandButtonRect = null; // { x, y, w, h }
  // 隐藏按钮：鼠标进入窗口时淡入，命中区随透明度设置（不可见时不可点，避免误触）。
  let hideButtonRect = null; // { x, y, w, h, cx, cy }
  let hideButtonAlpha = 0;
  // 语音总开关常驻显示，圆形背景与图标共用完整命中区。
  let voiceButtonRect = null; // { x, y, w, h, cx, cy }
  let voiceButtonAlpha = 0;
  let voiceEnabled = false;
  let voiceTogglePending = false;
  let geomLockUntil = 0; // 收到 pet:geom 后锁定高度自愈的截止时间（避开 setBounds 后的 innerHeight 滞后）

  function applyGeom(geom, grid) {
    if (geom && geom.w > 0 && geom.h > 0 && geom.cell > 0) {
      // petH：宠物壳基准高度（收起态高度），展开态窗口变高但宠物缩放锁定不变。
      // bubbleBelow：气泡向下模式（宠物贴屏幕顶时主进程把窗口向下生长，宠物画到窗口顶部）。
      GEOM = { w: geom.w, h: geom.h, cell: geom.cell, petH: geom.petH || geom.h, bubbleBelow: !!geom.bubbleBelow };
    }
    const gridSize = Number.isFinite(grid) && grid > 0 ? grid : GRID;
    CELL = GEOM.cell;
    OFFX = Math.round((GEOM.w - gridSize * CELL) / 2);
    OFFY = Math.max(24, GEOM.h - gridSize * CELL - 8);
    resize();
  }

  function resize() {
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(GEOM.w * dpr);
    canvas.height = Math.round(GEOM.h * dpr);
    canvas.style.width = `${GEOM.w}px`;
    canvas.style.height = `${GEOM.h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function roundRect(x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawBuiltin(frameSpec) {
    for (const c of frameSpec.cells) {
      ctx.fillStyle = c.color;
      ctx.fillRect(OFFX + c.x * CELL, OFFY + c.y * CELL + frameSpec.bounceY, c.w * CELL, c.h * CELL);
    }
    if (frameSpec.pulse) {
      const cx = OFFX + 8 * CELL;
      const cy = OFFY + 8 * CELL + frameSpec.bounceY;
      const r = 40 + Math.sin(performance.now() / 200) * 3;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.55)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // 按像素宽度截断文本（超宽补省略号）。调用前 ctx.font 需先设为 font。
  function fitText(text, font, maxWidth) {
    ctx.font = font;
    if (ctx.measureText(text).width <= maxWidth) return text;
    const chars = Array.from(text);
    while (chars.length && ctx.measureText(`${chars.join('')}…`).width > maxWidth) chars.pop();
    return chars.length ? `${chars.join('')}…` : '';
  }

  // 提示文字最多两行，按 Unicode 码点测宽，避免截断代理对。
  /** @param {string} text @param {string} font @param {number} maxWidth @returns {string[]} */
  function wrapText(text, font, maxWidth) {
    const chars = Array.from(String(text).replace(/\s+/g, ' ').trim());
    const lines = [];
    ctx.font = font;
    let line = '';
    while (chars.length) {
      const char = chars[0];
      if (line && ctx.measureText(line + char).width > maxWidth) break;
      line += chars.shift();
    }
    lines.push(line);
    if (chars.length) lines.push(fitText(chars.join(''), font, maxWidth));
    return lines;
  }

  // 平台与状态放在顶部，标题和两行提示分开，避免平台名挤占提示空间。
  const BUBBLE = window.PetBubbleLayout.BUBBLE_LAYOUT;
  const ITEM_KINDS = {
    needs_follow_up: '待跟进',
    unfinished_task: '未完成',
    blocked: '阻塞',
    attention_conflict: '注意力冲突',
  };
  const ITEM_PRIORITIES = {
    critical: { label: '紧急', ink: '#dc2626', tint: '#fef2f2' },
    high: { label: '高', ink: '#a16207', tint: '#fffbeb' },
    medium: { label: '中', ink: '#2563eb', tint: '#eff6ff' },
    low: { label: '低', ink: '#64748b', tint: '#f1f5f9' },
  };

  function drawCard(card, bubbleX, y, opts = {}) {
    const titleFont = `600 ${BUBBLE.titleFontSize}px -apple-system, "PingFang SC", system-ui, sans-serif`;
    const subFont = `${BUBBLE.subtitleFontSize}px -apple-system, "PingFang SC", system-ui, sans-serif`;
    const padX = BUBBLE.paddingX;
    const maxW = GEOM.w - 16;

    const textMaxW = Math.max(40, maxW - padX * 2);
    const titleText = card.title || '提示';
    const subText = String(card.reason || card.bubble || '暂无新消息');
    const state = ITEM_PRIORITIES[card.priority] || { label: '提示', ink: '#64748b', tint: '#f1f5f9' };
    const w = maxW;
    const title = fitText(titleText, titleFont, textMaxW);
    const lines = wrapText(subText, subFont, textMaxW);
    const h = BUBBLE.cardHeight;
    const r = 14;
    const x = Math.max(8, Math.min(GEOM.w - w - 8, bubbleX - w / 2));
    const hovered = !!card.work_item_id && inRect(pointer, { x, y, w, h });

    // 每张卡片都带灰色阴影 + 灰色描边：叠层/展开时相邻气泡边界清晰可辨。
    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.12)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = hovered ? '#f8fafc' : '#ffffff';
    roundRect(x, y, w, h, r);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = hovered ? 'rgba(100, 116, 139, 0.5)' : 'rgba(148, 163, 184, 0.32)';
    ctx.lineWidth = 1;
    roundRect(x + 0.5, y + 0.5, w - 1, h - 1, r - 0.5);
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '500 10px -apple-system, "PingFang SC", system-ui, sans-serif';
    ctx.fillStyle = '#64748b';
    const metaMaxW = Math.max(0, textMaxW - 84);
    const metaY = opts.stackBelow ? h - 13 : 13;
    ctx.fillText(
      fitText(
        card.work_item_id
          ? `${ITEM_KINDS[card.kind] || card.kind} · ${card.platform === 'multi' ? '多平台' : card.platform}`
          : '桌宠提示',
        ctx.font,
        metaMaxW
      ),
      x + padX,
      y + metaY
    );
    const chipW = ctx.measureText(state.label).width + 14;
    const chipX = x + w - padX - chipW;
    ctx.fillStyle = state.tint;
    roundRect(chipX, y + metaY - 8, chipW, 16, 8);
    ctx.fill();
    ctx.fillStyle = state.ink;
    ctx.fillText(state.label, chipX + 7, y + metaY);
    if (!opts.summaryOnly) {
      ctx.font = titleFont;
      ctx.fillStyle = '#1e293b';
      ctx.fillText(title, x + padX, y + BUBBLE.titleTextY);
      ctx.font = subFont;
      ctx.fillStyle = '#475569';
      lines.forEach((line, index) => {
        ctx.fillText(line, x + padX, y + BUBBLE.subtitleTextY + index * BUBBLE.subtitleLineHeight);
      });
    }

    return { x, y, w, h };
  }

  // 叠层气泡（类 Codex 桌宠）：
  //  · 收起：最多 3 张重叠，优先事项在最前。
  //  · 展开：按接口顺序逐张排列，可点击对应事项；下方圆形箭头按钮收起。
  const BUBBLE_STACK_STEP = BUBBLE.collapsedStackStep;
  const BUBBLE_MAX_COLLAPSED = BUBBLE.maxCollapsed;
  const BUBBLE_MAX_EXPANDED = BUBBLE.maxExpanded;
  const CARD_H = BUBBLE.cardHeight;
  const CARD_GAP = BUBBLE.expandedCardGap;

  /** @returns {number} */
  function expandedCardLimit() {
    const available = GEOM.h - GEOM.petH - 14;
    return Math.max(1, Math.min(BUBBLE_MAX_EXPANDED, Math.floor((available + CARD_GAP) / (CARD_H + CARD_GAP))));
  }

  function bubbleList() {
    return workItemSnapshot.items.slice(0, expanded ? expandedCardLimit() : BUBBLE_MAX_COLLAPSED);
  }

  // 向下气泡模式里宠物贴窗口顶部，脚底线（徽标挂点）在窗口内的 y。
  function petAnchorBelow() {
    return GEOM.petH - 12;
  }

  function drawBubbles(bubbleX, anchorY, now) {
    cardRects = [];
    const activeToast = toast && toast.until > now ? toast.text : null;
    const activeVoiceNotice = voiceNotice && voiceNotice.until > now ? voiceNotice.text : null;
    if (!activeToast && !activeVoiceNotice && workItemSnapshot.items.length === 0) return;

    // 窗口还没长高（刚请求长高、等几何同步回来）：先不画卡片，避免闪现在窗口顶部。
    if (GEOM.h <= GEOM.petH + 1) return;

    if (activeToast && !activeVoiceNotice) {
      // toast 锚定在宠物旁边：向上模式贴头顶上方，向下模式贴脚底下方。
      const ty = GEOM.bubbleBelow
        ? Math.min(GEOM.h - CARD_H - 2, petAnchorBelow() + 6)
        : Math.max(4, anchorY != null ? anchorY - 6 - CARD_H : 2);
      const rect = drawCard({ bubble: activeToast }, bubbleX, ty);
      cardRects.push({ ...rect, item: null });
      return;
    }

    const list = bubbleList();
    if (activeVoiceNotice) {
      const notices = [{ title: '语音提示', bubble: activeVoiceNotice }];
      if (activeToast) notices.push({ bubble: activeToast });
      list.unshift(...notices);
      list.splice(expandedCardLimit());
    }
    // Endpoint order is authoritative. Only reverse the collapsed paint order
    // so the first item stays in front; expanded cards read top to bottom.
    if (!expanded && !activeVoiceNotice) list.reverse();
    const step = expanded || activeVoiceNotice ? CARD_H + CARD_GAP : BUBBLE_STACK_STEP;
    list.forEach((card, i) => {
      // 无宠物锚点（像素兜底）时退回顶部排列；有锚点则贴宠物头顶向上生长。
      const y = window.PetBubbleLayout.bubbleStackY({
        bubbleBelow: GEOM.bubbleBelow,
        anchorY,
        petAnchorBelow: petAnchorBelow(),
        height: GEOM.h,
        cardHeight: CARD_H,
        step,
        index: GEOM.bubbleBelow && (expanded || activeVoiceNotice) ? list.length - 1 - i : i,
        listLength: list.length,
      });
      const summaryOnly = !expanded && !activeVoiceNotice && i < list.length - 1;
      const rect = drawCard(card, bubbleX, y, {
        summaryOnly,
        stackBelow: summaryOnly && GEOM.bubbleBelow,
      });
      cardRects.push({ ...rect, item: card.work_item_id ? card : null });
    });
  }

  // 展开/收起按钮：与声音、隐藏按钮共用圆形底板（≥2 个事项时出现）。
  function drawExpandButton() {
    expandButtonRect = null;
    if (workItemSnapshot.items.length < 2) return;
    const r = window.PetBubbleLayout.BUBBLE_LAYOUT.expandButtonRadius;
    const badge = window.PetBubbleLayout.badgeCenter({
      width: GEOM.w,
      petHeight: GEOM.petH || GEOM.h,
      height: GEOM.h,
      bubbleBelow: GEOM.bubbleBelow,
    });
    const center = window.PetBubbleLayout.expandButtonCenter({ badgeCenter: badge });
    const cx = center.x;
    const cy = center.y;

    expandButtonRect = window.PetBubbleLayout.circleRect(center, r);
    const hovered = inRect(pointer, expandButtonRect);
    drawIconButtonSurface(center, r, { active: true, hovered, alpha: 1 });
    if (hovered) canvas.title = expanded ? '收起事项' : '展开事项';

    // 箭头：收起时朝下（点开展开），展开时朝上（点回收起）。
    ctx.strokeStyle = '#047857';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (expanded) {
      ctx.moveTo(cx - 5, cy + 2);
      ctx.lineTo(cx, cy - 3);
      ctx.lineTo(cx + 5, cy + 2);
    } else {
      ctx.moveTo(cx - 5, cy - 2);
      ctx.lineTo(cx, cy + 3);
      ctx.lineTo(cx + 5, cy - 2);
    }
    ctx.stroke();
  }

  function inRect(p, r) {
    return !!r && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  }

  // 四枚控件共用背景、描边和阴影，状态通过颜色与图形共同表达。
  /** @param {{x: number, y: number}} center @param {number} r @param {{active: boolean, hovered: boolean, alpha: number}} options @returns {void} */
  function drawIconButtonSurface(center, r, { active, hovered, alpha }) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = 'rgba(15, 23, 42, 0.12)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.arc(center.x, center.y, r, 0, Math.PI * 2);
    ctx.fillStyle = active ? (hovered ? '#d1fae5' : '#ecfdf5') : hovered ? '#e2e8f0' : '#f1f5f9';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = active ? '#6ee7b7' : '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  /** @param {string} name @param {{x: number, y: number}} center @param {number} alpha @returns {void} */
  function drawControlIcon(name, center, alpha) {
    const image = controlIcons[name];
    // 图片未完成加载或解码失败时不能调用 drawImage；背景和按钮命中保持可用。
    if (!image?.complete || image.naturalWidth === 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(image, center.x - 10, center.y - 10, 20, 20);
    ctx.restore();
  }

  // 隐藏按钮：宠物左脚边的小圆钮，「眼睛 + 斜杠」= 收起宠物。
  // 只在鼠标进入窗口时淡入——常驻会压住宠物身体，也容易误触；淡入期间不给命中区。
  function drawHideButton() {
    hideButtonRect = null;
    const layout = window.PetBubbleLayout;
    const L = layout.BUBBLE_LAYOUT;
    const pointerInside = pointer.x >= 0 && pointer.y >= 0 && pointer.x <= GEOM.w && pointer.y <= GEOM.h;
    hideButtonAlpha = Math.max(
      0,
      Math.min(1, hideButtonAlpha + (pointerInside ? L.hideButtonFadeStep : -L.hideButtonFadeStep))
    );
    if (hideButtonAlpha <= 0.02) return;

    const center = layout.hideButtonCenter({
      width: GEOM.w,
      petHeight: GEOM.petH || GEOM.h,
      height: GEOM.h,
      bubbleBelow: GEOM.bubbleBelow,
    });
    const r = L.hideButtonRadius;
    const cx = center.x;
    const cy = center.y;
    const hovered =
      pointerInside && hideButtonAlpha >= L.hideButtonHitAlpha && inRect(pointer, layout.circleRect(center, r));

    drawIconButtonSurface(center, r, { active: true, hovered, alpha: hideButtonAlpha });

    drawControlIcon('pet-hide', center, hideButtonAlpha);

    if (hideButtonAlpha >= L.hideButtonHitAlpha) {
      hideButtonRect = { ...layout.circleRect(center, r), cx, cy };
      if (hovered) canvas.title = '隐藏宠物';
    }
  }

  // 圆形声音开关：开启画声波，关闭画斜杠，悬停时显示操作提示。
  function drawVoiceButton() {
    const layout = window.PetBubbleLayout;
    const L = layout.BUBBLE_LAYOUT;
    const pointerInside = pointer.x >= 0 && pointer.y >= 0 && pointer.x <= GEOM.w && pointer.y <= GEOM.h;
    voiceButtonAlpha = 1;

    const rect = layout.voiceControlRect({
      width: GEOM.w,
      petHeight: GEOM.petH || GEOM.h,
      height: GEOM.h,
      bubbleBelow: GEOM.bubbleBelow,
    });
    const r = L.voiceButtonRadius;
    const cx = rect.cx;
    const cy = rect.cy;
    const hovered = pointerInside && inRect(pointer, rect);

    drawIconButtonSurface({ x: cx, y: cy }, r, { active: voiceEnabled, hovered, alpha: voiceButtonAlpha });
    drawControlIcon(voiceEnabled ? 'sound-on' : 'sound-off', { x: cx, y: cy }, voiceButtonAlpha);
    if (voiceTogglePending) {
      ctx.save();
      ctx.globalAlpha = voiceButtonAlpha;
      ctx.strokeStyle = voiceEnabled ? '#047857' : '#64748b';
      ctx.lineWidth = 1.4;
      ctx.lineCap = 'round';
      const angle = performance.now() / 180;
      ctx.beginPath();
      ctx.arc(cx, cy, r - 2.5, angle, angle + Math.PI * 1.3);
      ctx.stroke();
      ctx.restore();
    }

    voiceButtonRect = rect;
    if (hovered) {
      canvas.title = voiceTogglePending ? '正在保存声音设置' : voiceEnabled ? '关闭声音播报' : '开启声音播报';
    }
  }

  // 指针是否悬在卡片/按钮上（用于请求鼠标穿透开关）。
  function overBubbleUi() {
    if (cardRects.some((r) => inRect(pointer, r))) return true;
    if (inRect(pointer, expandButtonRect)) return true;
    if (inRect(pointer, voiceButtonRect)) return true;
    return inRect(pointer, hideButtonRect);
  }

  function overPetBody() {
    if (codexHot) return window.CodexPet.hotTest(pointer, codexHot, { pad: 8 });
    const frameSpec = window.PetPixel.buildFrame({
      state: currentState,
      elapsedMs: performance.now() - stateChangedAt,
      geom: GEOM,
      grid: GRID,
    });
    const petDy = GEOM.bubbleBelow ? GEOM.petH - GEOM.h : 0;
    return window.PetPixel.hotZone(frameSpec, {
      pointer: { x: pointer.x - OFFX, y: pointer.y - OFFY - petDy },
      cell: CELL,
      pad: 8,
    });
  }

  // 默认注意力事项数：复用图标底板与绿色前景，保留只读徽标行为。
  function drawBadge(count) {
    if (!Number.isFinite(count) || count < 1) return;
    // 与吉祥物同一缩放基准（petH），保证展开态窗口变高时徽标仍贴着宠物脚边。
    const center = window.PetBubbleLayout.badgeCenter({
      width: GEOM.w,
      petHeight: GEOM.petH || GEOM.h,
      height: GEOM.h,
      bubbleBelow: GEOM.bubbleBelow,
    });
    const cx = center.x;
    const cy = center.y;
    const r = window.PetBubbleLayout.BUBBLE_LAYOUT.badgeRadius;
    const label = count > 99 ? '99+' : String(count);

    drawIconButtonSurface(center, r, { active: true, hovered: false, alpha: 1 });

    ctx.font = `600 ${count > 99 ? 10 : 12}px -apple-system, "PingFang SC", system-ui, sans-serif`;
    ctx.fillStyle = '#047857';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, cy + 0.5);
    ctx.textAlign = 'left';
  }

  // 动画循环开关：用户收起（visibleState=false）或全屏让位（fullscreenPaused）时停掉 RAF。
  // 「重新显示」只启动一次循环（syncRunning 去重），避免重复 requestAnimationFrame 叠加。
  function syncRunning() {
    const shouldRun = visibleState && !fullscreenPaused;
    if (shouldRun === running) return;
    running = shouldRun;
    if (running) requestAnimationFrame(frame);
  }

  function frame(now) {
    if (!running) return;
    const elapsedMs = now - stateChangedAt;

    // 几何自愈：以窗口真实内尺寸为兜底，防 pet:geom 丢失/错序导致 canvas 与窗口尺寸漂移
    // （曾出现 canvas 停在展开态 372 高而窗口已收起 128，宠物被裁剪到窗口外“隐身”）。
    // 但收到 pet:geom 后 200ms 内锁定高度自愈：setBounds 改高后 window.innerHeight 会滞后数帧，
    // 旧值若覆盖了新高度，长高态被拉回收起态、气泡永久不画。宽度自愈不受锁定影响。
    if (
      window.innerWidth > 0 &&
      (window.innerWidth !== GEOM.w || (window.innerHeight !== GEOM.h && performance.now() > geomLockUntil))
    ) {
      applyGeom({
        w: window.innerWidth,
        h: window.innerHeight,
        cell: GEOM.cell,
        petH: GEOM.petH,
        bubbleBelow: GEOM.bubbleBelow,
      });
    }

    // 窗口高度仲裁：只要有内容要显示（卡片/toast），窗口就保持高个，给宠物头顶留出气泡空间；
    // 空闲无内容时缩回宠物壳高度。卡片布局（收起叠层/展开分开）由 expanded 单独控制。
    // 带冷却重试：若长高请求发出后窗口实际仍未变高（setBounds 失败/geom 丢失），
    // 每 500ms 重发一次，否则卡片会因“窗口不够高不画”的守卫永远不显示。
    const hasContent =
      workItemSnapshot.items.length > 0 ||
      (toast != null && toast.until > now) ||
      (voiceNotice != null && voiceNotice.until > now);
    const tallReady = GEOM.h > GEOM.petH + 1;
    // 拖动期间跳过仲裁：主进程拖动会把窗口收拢回宠物壳高度，此时若重发长高请求，
    // 窗口会在 128/372 之间反复跳变（每次 244px），这是拖动卡顿的根源；松手后下一帧自动恢复。
    if (!dragging && (hasContent !== winTall || (hasContent && !tallReady && now - lastTallRequestAt > 500))) {
      winTall = hasContent;
      lastTallRequestAt = now;
      window.pet.setExpanded(winTall);
    }
    // 窗口实际不够高且我们也没在请求长高 → 不可能处于展开态，同步卡片布局，
    // 避免按钮/卡片按展开坐标画到窗口外且无法点击导致状态卡死。
    if (expanded && !winTall) {
      expanded = false;
    }

    ctx.clearRect(0, 0, GEOM.w, GEOM.h);
    canvas.title = '';

    // 绘制优先级：皮肤帧 → Codex 矢量吉祥物 → 内置像素（兜底，绝不画空白）。
    let bubbleX = OFFX + 8 * CELL;
    let bubbleAnchorY = null; // 宠物头顶静态锚点（展开卡片贴它向上生长，不随呼吸抖动）
    let drew = false;
    codexHot = null;

    // 向下气泡模式：整个宠物绘制向上平移到窗口顶部（屏幕上宠物位置不变）。
    const petDy = GEOM.bubbleBelow ? GEOM.petH - GEOM.h : 0;
    let codexInfo = null;
    ctx.save();
    if (petDy) ctx.translate(0, petDy);
    const drewSprite = window.PetSpriteRenderer?.draw(ctx, currentState, elapsedMs, GEOM);
    if (drewSprite) {
      drew = true;
    } else if (window.CodexPet) {
      codexInfo = window.CodexPet.draw(ctx, currentState, elapsedMs, GEOM);
      if (codexInfo) drew = true;
    }

    if (!drew) {
      const frameSpec = window.PetPixel.buildFrame({ state: currentState, elapsedMs, geom: GEOM, grid: GRID });
      drawBuiltin(frameSpec);
      bubbleX = OFFX + frameSpec.bubbleAnchor.x * CELL;
    }
    ctx.restore();

    if (codexInfo) {
      if (petDy) {
        // CodexPet 返回的是平移前坐标，换算回窗口坐标供锚点/热区使用。
        codexInfo.bubblePx = { ...codexInfo.bubblePx, y: codexInfo.bubblePx.y + petDy };
        if (codexInfo.hot) codexInfo.hot = { ...codexInfo.hot, cy: codexInfo.hot.cy + petDy };
      }
      bubbleX = codexInfo.bubblePx.x;
      // 云朵头设计上沿 -132：hot.cy 不含 bobY，锚点静态、卡片不跟着呼吸抖。
      bubbleAnchorY = codexInfo.hot ? codexInfo.hot.cy - 132 * codexInfo.hot.s : null;
      codexHot = codexInfo.hot;
    }

    drawBubbles(bubbleX, bubbleAnchorY, now);
    drawExpandButton();
    drawHideButton();
    drawVoiceButton();
    drawBadge(workItemSnapshot.items.length);
    canvas.style.cursor = dragging ? 'grabbing' : overBubbleUi() ? 'pointer' : 'default';
    if (voiceTogglePending && inRect(pointer, voiceButtonRect)) canvas.style.cursor = 'wait';

    if (!dragging) {
      let inZone = overPetBody();
      // 卡片 / 展开按钮同样是可交互区（需要接收点击）。
      if (!inZone) inZone = overBubbleUi();
      if (inZone !== wantInteractive) {
        wantInteractive = inZone;
        window.pet.setInteractive(inZone);
      }
    }

    requestAnimationFrame(frame);
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    petState = Object.assign({}, petState, next);
    if (next.state && next.state !== currentState) {
      currentState = next.state;
      stateChangedAt = performance.now();
    }
  }

  function applyWorkItems(next) {
    if (!Number.isInteger(next?.revision) || next.revision <= workItemSnapshot.revision) return;
    if (!Array.isArray(next.items)) return;
    workItemSnapshot = next;
    // Old hit areas must disappear before the next animation frame.
    cardRects = [];
    expandButtonRect = null;
    if (next.items.length < 2) expanded = false;
  }

  // ---------- 语音播放 ----------
  // 默认固定 Edge；只有当前队列快照明确允许时才使用系统语音。
  function showVoiceNotice(kind) {
    const text = {
      'edge-unavailable': 'Edge 语音暂不可用，请稍后重试。',
      'browser-fallback': '已改用系统音色，与所选 Edge 不同。',
      'browser-unavailable': '系统语音播放失败，请稍后重试。',
    }[kind];
    if (typeof text === 'string') voiceNotice = { text, until: performance.now() + 8000 };
  }
  let voiceAudio = null;
  let voiceRequestId = 0;
  let voicePlaybackToken = null;
  let voiceStateRevision = 0;
  function reportVoicePlayback(status, token = voicePlaybackToken, evidence = {}) {
    if (!token || typeof window.pet.reportVoicePlayback !== 'function') return;
    void window.pet.reportVoicePlayback({ token, status, ...evidence });
  }
  function stopVoiceAudio() {
    const playbackToken = voicePlaybackToken;
    let stopped = true;
    if (voiceAudio) {
      try {
        voiceAudio.onended = null;
        voiceAudio.onerror = null;
        voiceAudio.pause();
        voiceAudio = null;
      } catch (error) {
        stopped = false;
        console.error('[pet:voice] Audio stop failed:', error?.name || 'unknown');
      }
    }
    try {
      if (window.speechSynthesis) window.speechSynthesis.cancel();
    } catch (error) {
      stopped = false;
      console.error('[pet:voice] Speech stop failed:', error?.name || 'unknown');
    }
    if (!stopped) return false;
    voicePlaybackToken = null;
    reportVoicePlayback('cancelled', playbackToken);
    return true;
  }
  // 音色列表首次读取是空的（引擎异步枚举），等一次再缓存，否则本轮会被系统
  // 默认音色顶上——macOS 中文默认就是 Tingting，正是要避开的那个。
  let voicesPromise = null;
  function loadVoices(synth) {
    if (voicesPromise) return voicesPromise;
    const existing = synth.getVoices();
    if (existing && existing.length > 0) {
      voicesPromise = Promise.resolve(existing);
      return voicesPromise;
    }
    voicesPromise = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (synth.removeEventListener) synth.removeEventListener('voiceschanged', finish);
        resolve(synth.getVoices() || []);
      };
      if (synth.addEventListener) synth.addEventListener('voiceschanged', finish);
      // 浏览器可能永远不触发 voiceschanged，别把播报卡住。
      setTimeout(finish, 1000);
    });
    return voicesPromise;
  }

  function speakWithBrowser(text, prosody, requestId, playbackToken) {
    const isCurrent = () => voiceEnabled && requestId === voiceRequestId && playbackToken === voicePlaybackToken;
    const finish = (status, evidence = {}) => {
      if (!isCurrent()) return;
      if (status === 'failed') showVoiceNotice('browser-unavailable');
      if (status === 'cancelled') voiceNotice = null;
      reportVoicePlayback(status, playbackToken, evidence);
      voicePlaybackToken = null;
      voiceRequestId += 1;
    };
    if (!text || !window.speechSynthesis) {
      finish('failed');
      return;
    }
    const synth = window.speechSynthesis;
    const options = prosody || {};
    let voicesReady;
    try {
      voicesReady = loadVoices(synth);
    } catch {
      finish('failed');
      return;
    }
    voicesReady
      .then((voices) => {
        if (!isCurrent()) return;
        try {
          const utter = new SpeechSynthesisUtterance(text);
          const voice = typeof pickBrowserVoice === 'function' ? pickBrowserVoice(voices, text) : null;
          if (voice) utter.voice = voice;
          utter.lang = voice?.lang || (typeof isChineseText === 'function' && isChineseText(text) ? 'zh-CN' : 'en-US');
          utter.rate = typeof rateToMultiplier === 'function' ? rateToMultiplier(options.rate) : 1;
          utter.pitch = typeof pitchToMultiplier === 'function' ? pitchToMultiplier(options.pitch) : 1;
          utter.onstart = () => {
            if (!isCurrent()) return;
            showVoiceNotice('browser-fallback');
            reportVoicePlayback('started', playbackToken, {
              engine: 'browser',
              voice: voice?.voiceURI || voice?.name || utter.lang,
              rate: utter.rate,
              pitch: utter.pitch,
            });
          };
          utter.onend = () => {
            if (!isCurrent()) return;
            finish('ended', {
              engine: 'browser',
              voice: voice?.voiceURI || voice?.name || utter.lang,
            });
          };
          utter.onerror = (event) => {
            if (!isCurrent()) return;
            const cancelled = event?.error === 'canceled' || event?.error === 'interrupted';
            finish(cancelled ? 'cancelled' : 'failed', {
              engine: 'browser',
              voice: voice?.voiceURI || voice?.name || utter.lang,
            });
          };
          synth.speak(utter);
        } catch {
          finish('failed');
        }
      })
      .catch(() => {
        finish('failed');
      });
  }
  function playVoice(payload) {
    if (!voiceEnabled || !payload) return;
    const requestId = ++voiceRequestId;
    // 单槽播放：先停止旧请求，再绑定新请求的不可变 token。
    const stopped = stopVoiceAudio();
    if (!stopped) return;
    voiceNotice = null;
    voicePlaybackToken = typeof payload.playbackToken === 'string' ? payload.playbackToken : null;
    const playbackToken = voicePlaybackToken;
    const isCurrent = () => voiceEnabled && requestId === voiceRequestId && playbackToken === voicePlaybackToken;
    let fallbackStarted = false;
    const fallback = () => {
      if (fallbackStarted || !isCurrent()) return;
      fallbackStarted = true;
      if (voiceAudio) {
        try {
          voiceAudio.onended = null;
          voiceAudio.onerror = null;
          voiceAudio.pause();
        } catch {
          // 忽略。
        }
        voiceAudio = null;
      }
      if (payload.fallbackPolicy !== 'allow-browser') {
        showVoiceNotice('edge-unavailable');
        reportVoicePlayback('failed', playbackToken, { engine: 'edge' });
        voicePlaybackToken = null;
        voiceRequestId += 1;
        return;
      }
      speakWithBrowser(payload.text, prosody, requestId, playbackToken);
    };
    // 兜底必须和主进程用同一套语速/语调，否则「换了引擎就换了个人」。
    const prosody = { rate: payload.rate, pitch: payload.pitch };
    if (payload.audio) {
      try {
        const audio = new Audio(payload.audio);
        voiceAudio = audio;
        audio.onended = () => {
          if (!isCurrent() || fallbackStarted || voiceAudio !== audio) return;
          reportVoicePlayback('ended', playbackToken, {
            engine: 'edge',
            voice: payload.voice,
            rate: payload.rate,
            pitch: payload.pitch,
          });
          voicePlaybackToken = null;
          voiceAudio = null;
          voiceRequestId += 1;
        };
        audio.onerror = () => {
          fallback();
        };
        audio
          .play()
          .then(() => {
            if (fallbackStarted || !isCurrent()) return;
            reportVoicePlayback('started', playbackToken, {
              engine: 'edge',
              voice: payload.voice,
              rate: payload.rate,
              pitch: payload.pitch,
            });
          })
          .catch((error) => {
            if (fallbackStarted || !isCurrent()) return;
            console.error('[pet:voice] Audio.play failed:', error?.name || 'unknown');
            fallback();
          });
        return;
      } catch (error) {
        console.error('[pet:voice] Audio creation failed:', error?.name || 'unknown');
        fallback();
        return;
      }
    }
    fallback();
  }

  window.pet.onVoice(({ enabled, notice }) => {
    voiceStateRevision += 1;
    voiceEnabled = !!enabled;
    if (!voiceEnabled) {
      voiceNotice = null;
      voiceRequestId += 1;
      stopVoiceAudio();
    } else if (notice) {
      showVoiceNotice(notice.kind);
    }
  });
  window.pet.onVoiceSpeak(playVoice);
  window.pet.onVoiceStop(({ token }) => {
    if (typeof token !== 'string' || token !== voicePlaybackToken) return;
    voiceNotice = null;
    voiceRequestId += 1;
    stopVoiceAudio();
  });
  // 主进程启动时可能在 renderer 注册监听器前就推送过 pet:voice；启动后主动
  // 读取一次共享开关，避免「主进程已开启、renderer 仍默认为关闭」导致所有
  // pet:voice-speak 都在 playVoice() 首行被静默丢弃。版本号防止异步响应覆盖
  // 读取期间用户刚做出的开关变更。
  const voiceSyncRevision = voiceStateRevision;
  window.pet
    .getVoice()
    .then((settings) => {
      if (voiceStateRevision !== voiceSyncRevision) return;
      voiceEnabled = settings?.enabled === true;
    })
    .catch(() => {
      // 主进程会继续通过 pet:voice 推送状态；初始化读取失败不应阻塞页面。
    });

  // ---------- 订阅主进程推送 ----------
  window.pet.onState(applyState);
  window.pet.onWorkItems(applyWorkItems);
  // 主进程检测到光标离开窗口（在贴边外松手）会强制结束拖拽：同步清理本地拖拽状态，
  // 恢复高度仲裁与点击，宠物留在贴边位置。
  window.pet.onDragCancel(() => {
    dragging = false;
    press = null;
    suppressClickUntil = performance.now() + 400;
  });
  window.pet.onGeom((geom) => {
    applyGeom(geom);
    // setBounds 后 window.innerHeight 会滞后数帧（macOS 上尤其明显），期间若让自愈用旧值
    // 覆盖这里推来的新高度，长高态会被拉回收起态、气泡永远不画。锁定窗口跳过这段滞后。
    geomLockUntil = performance.now() + 200;
  });
  window.pet.onFullscreen(({ hidden }) => {
    fullscreenPaused = !!hidden;
    syncRunning();
  });
  // 用户收起/显示宠物：收起后窗口被主进程藏起来，这里停掉动画循环（省电、也不再有 hover 副作用）。
  window.pet.onVisible(({ visible }) => {
    visibleState = visible !== false;
    if (!visibleState) {
      // 清空指针与按压状态：否则重新显示时第一帧会误判 hover，或残留 press 导致误触发拖拽。
      pointer.x = -9999;
      pointer.y = -9999;
      press = null;
      dragging = false;
      wantInteractive = false;
      hideButtonAlpha = 0;
      voiceButtonAlpha = 0;
    }
    syncRunning();
  });
  window.pet.onOpenResult((result) => {
    const text = result?.ok ? result.detail || '已跳转会话' : result?.error || '跳转失败';
    toast = { text, until: performance.now() + 3000 };
  });

  // ---------- 指针 / 命中 ----------
  window.addEventListener('mousemove', (event) => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });
  window.addEventListener('mouseleave', () => {
    pointer.x = -9999;
    pointer.y = -9999;
  });

  // ---------- 拖拽（鼠标左键按住拖动；原地点击 = 跳回会话） ----------
  // 按下时先不进入拖拽：位移超过阈值才真正开始拖（否则松开仍是 click → 打开会话）。
  const DRAG_THRESHOLD = 5; // px
  let press = null; // { x, y, dragging }

  canvas.addEventListener('mousedown', (event) => {
    if (event.button === 1) return; // 中键不参与
    event.preventDefault();
    press = { x: event.clientX, y: event.clientY, dragging: false };
    // 点击宠物即让窗口获得焦点，这样本地 Esc 安全阀才生效。
    window.focus();
  });

  window.addEventListener('mousemove', (event) => {
    if (!press || press.dragging) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) {
      press.dragging = true;
      dragging = true;
      suppressClickUntil = performance.now() + 400;
      window.pet.drag({ phase: 'start' });
    }
  });

  window.addEventListener('mouseup', () => {
    if (!press) return;
    if (press.dragging) {
      dragging = false;
      suppressClickUntil = performance.now() + 400;
      window.pet.drag({ phase: 'end' });
    }
    press = null;
  });
  window.addEventListener('contextmenu', (event) => event.preventDefault());

  // ---------- 本地 Esc 安全阀（不用全局快捷键） ----------
  // 点宠物获得焦点后按 Esc → 立即恢复穿透；复用现有 setInteractive 通道，不新增 IPC。
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      wantInteractive = false;
      window.pet.setInteractive(false);
    }
  });

  // ---------- 点击分发（N1：只跳转，永不回复） ----------
  function openSessionOf(session) {
    if (!session?.platform || !session.sessionId) return;
    window.pet.openSession({
      platform: session.platform,
      sessionId: session.sessionId,
      agent: session.agent || undefined,
    });
  }

  // 保存期间阻止重复提交；失败时回到共享设置，并显示可重试的反馈。
  /** @returns {void} */
  function toggleVoice() {
    if (voiceTogglePending) return;
    const previous = voiceEnabled;
    voiceEnabled = !previous;
    voiceTogglePending = true;
    const revision = ++voiceStateRevision;
    if (!voiceEnabled) {
      voiceNotice = null;
      voiceRequestId += 1;
      stopVoiceAudio();
    }
    window.pet
      .setVoice(voiceEnabled)
      .then((result) => {
        if (voiceStateRevision === revision) {
          voiceEnabled = typeof result?.enabled === 'boolean' ? result.enabled : previous;
        }
        if (result?.error) {
          toast = { text: '声音设置未保存，请重试', until: performance.now() + 3200 };
        }
      })
      .catch(() => {
        if (voiceStateRevision === revision) voiceEnabled = previous;
        toast = { text: '声音设置未保存，请重试', until: performance.now() + 3200 };
      })
      .finally(() => {
        voiceTogglePending = false;
      });
  }

  canvas.addEventListener('click', () => {
    if (performance.now() < suppressClickUntil) return;
    // 隐藏按钮：收起宠物（主进程 hide 窗口；托盘菜单/快捷键可再叫回来）。必须排在最前，
    // 否则这枚按钮落在宠物热区里，点击会变成「跳回会话」。
    if (hideButtonRect && inRect(pointer, hideButtonRect)) {
      hideButtonRect = null;
      hideButtonAlpha = 0;
      window.pet.toggleVisible(false);
      return;
    }
    // 语音按钮：切换共享总开关（浏览器导航栏那枚「语音」会跟着变）。和隐藏按钮一样
    // 必须排在宠物身体热区前面，否则点击会被当成「跳回会话」。
    if (voiceButtonRect && inRect(pointer, voiceButtonRect)) {
      toggleVoice();
      return;
    }
    // 展开按钮：切换展开/收起布局（窗口高度由 frame 仲裁，有内容时保持高个）。
    if (inRect(pointer, expandButtonRect)) {
      expanded = !expanded;
      return;
    }
    if (expanded) {
      const card = cardRects.find((r) => r.item && inRect(pointer, r));
      if (card) {
        void window.pet.openWorkItem({ workItemId: card.item.work_item_id });
        return;
      }
    } else if (cardRects.some((r) => inRect(pointer, r))) {
      // 收起态：点叠层先展开（与 Codex 桌宠一致）。
      expanded = true;
      return;
    }
    // 点宠物本体 → 跳回当前胜出的会话。
    if (overPetBody()) openSessionOf(petState);
  });

  // ---------- 启动 ----------
  window.pet
    .getInfo()
    .then((info) => {
      applyWorkItems(info?.workItems);
      applyGeom(info?.geom, info?.grid);
      if (window.PetSpriteRenderer) window.PetSpriteRenderer.configure(info);
      resize();
      requestAnimationFrame(frame);
    })
    .catch(() => {
      resize();
      requestAnimationFrame(frame);
    });

  window.addEventListener('resize', () => {
    resize();
  });
})();
