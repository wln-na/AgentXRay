// AgentXRay 桌面宠物壳 —— Electron 主进程入口（唯一 require('electron') 的地方之一）。
//
// 职责：单实例锁、建透明置顶窗、托盘、IPC、click-through 仲裁、SSE 状态消费、
// 看门狗、全屏轮询、皮肤装配、退出清理。所有「可判定的逻辑」都下沉到 desktop/lib/*
// 纯模块，这里只做「依赖注入装配」（注入真实 http/spawn/osascript/screen）。
//
// 日志前缀统一 [pet:main] / [pet:state] / [pet:watchdog] / [pet:fullscreen] / [pet:launchagent] / [pet:sprite]。

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  clipboard,
  nativeImage,
  globalShortcut,
  Notification,
  shell,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');

const config = require('./lib/config');
const { createStateClient } = require('./lib/sse');
const { decideWatchdog } = require('./lib/watchdog');
const { createFullscreenProbe, decideHidden } = require('./lib/fullscreen');
const { clampAcrossDisplays, clampToDisplay } = require('./lib/window-geometry');
const {
  buildPlist,
  resolveProgramArgs,
  install: installAgent,
  uninstall: uninstallAgent,
} = require('./lib/launchagent');
const { createOpenClient } = require('./lib/open-client');
const { createVoiceClient } = require('./lib/voice-client');
const { cueForState, previewText, textForClaim } = require('./lib/voice-cue');
const { LEASE_TTL_MS } = require('../lib/voice-playback');
const { scanPacks, selectPack, listStateFrames } = require('./lib/sprite');
const { resolveNodeExec } = require('./lib/node-exec');
const { expandedWindowHeight } = require('./lib/bubble-layout');
const { resolveVisibility, nextUserHidden, needsApply } = require('./lib/visibility');
const { notificationForWorkItemEvent, workItemUrl } = require('./lib/work-item-notification');
const { createWorkItemNotificationClient } = require('./lib/work-item-notification-client');
const { createWorkItemBubbles } = require('./lib/work-item-bubbles');
const { shouldNotify } = require('../lib/work-item-notification-settings');

// 平台门控：点击穿透（forward:true 的 mousemove 转发）是 macOS 特有语义。
const IS_MAC = process.platform === 'darwin';

// 托盘图标：内联 16×16 PNG（amber 圆点 + 两只眼睛）。
// 说明：PRD 的「零图片资源」只约束**宠物动画**（renderer 用 lib/pixel.js 现画）；托盘图标
// 是唯一嵌入式小图标，避免运行时读额外资源文件、保证托盘在首帧即有线。
const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAASUlEQVR4nGNgoAX4c9n3BDZMtOav87j/Y8MEDcGlER2TbDNBl5CiGashVDegwpQfjHHxae8C+htAcTRSJSER4xKS8gPZmYlUAADdNJ0UTEgmWAAAAABJRU5ErkJggg==';

// 窗口几何：16×16 逻辑格、每格 6px → 96px 精灵。窗口比正方形宽（300×128）：
// 吉祥物按 min(w,h)/160 等比缩放并以 w/2 居中，所以加宽只给顶部气泡让出长度，
// 宠物本身大小不变；非热区全程鼠标穿透，多出来的透明区域不影响交互。
const WINDOW = { w: 300, h: 128 };
// 展开态窗口高度：由气泡布局推导，保证放大后的 5 张卡片不裁切。
const WINDOW_EXPANDED_H = expandedWindowHeight({ petHeight: WINDOW.h });
const GRID = 16;
const CELL = 6;

// petH = 宠物壳基准高度（始终为收起高度，不随展开态变化）——渲染端用它锁定宠物缩放。
const GEOM = { w: WINDOW.w, h: WINDOW.h, cell: CELL, petH: WINDOW.h };

// 轮询参数（AGENTXRAY_PET_DEBUG=1 时调快全屏轮询便于调试）。
const FULLSCREEN_POLL_MS = config.DEBUG ? 500 : 1000;
const WATCHDOG_POLL_MS = 2000;
const LIVENESS_PROBE_MS = 5000;
const POINTER_IDLE_MS = 5000;
const WINDOW_STATE_SAVE_MS = 300;
// 被监督 server 的 stdout/stderr 落盘 + 前若干行打日志（避免刷屏，文件仍全量）。
const SERVER_LOG_TAIL_LINES = 40;

function log(scope, ...args) {
  console.log(`[pet:${scope}]`, ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- 模块级状态 ----------
let mainWindow = null;
let tray = null;
let stateClient = null;
let workItemEventClient = null;
let workItemNotificationClient = null;
let workItemNotificationSettings = null;
const workItemBubbles = createWorkItemBubbles({
  loadItems: () => workItemNotificationClient.listBubbleItems(),
  onChange: (snapshot) => send('pet:work-items', snapshot),
  onError: (error) => log('bubble', '事项刷新失败：', error?.message || error),
});
let workItemRefreshInFlight = null;
let workItemRefreshAgain = false;
let trayWorkItems = [];
let workItemStateRefreshTimer = null;
let workItemStatePollTimer = null;
const notifiedWorkItemEvents = new Set();
let openClient = null;
let serverChild = null;
let mode = 'external-server'; // 'own-server' | 'external-server'

let startedAt = null;
let lastLivenessAt = null;
let restartCount = 0;
let watchdogTimer = null;
let livenessTimer = null;
let fullscreenTimer = null;
let interactiveTimer = null;
let watchdogStopped = false;

let interactive = false;
let lastPointerAt = 0;
// 可见性：windowHidden 是**实际应用**到窗口的隐藏态；userHidden / fullscreenHidden 是两个
// 独立来源（见 lib/visibility.js），任一为真即隐藏，某个来源解除不会抢回另一个来源的隐藏。
let windowHidden = false;
let userHidden = false;
let fullscreenHidden = false;
let lastFullscreenAt = null;
let warnedProbeError = false;
// 截屏内容保护：true = 窗口不进系统截屏/录屏（NSWindowSharingNone）。
let screenshotProtect = config.SCREENSHOT_PROTECT;

// 语音总开关：真值在服务端（~/.agentxray/voice.json），这里只是缓存副本，
// 让渲染层每帧不用先问一次服务端。启动时 hydrateVoice() 拉一次。
let voiceEnabled = false;
// 共享音色、语速和降级策略随每条队列快照固定，切换引擎不改写选中的 Edge 音色。
let voiceProsody = { voice: '', rate: '', pitch: '', fallbackPolicy: 'edge-only' };
let voiceReady = false;
let voiceHydratePromise = null;
const voiceSpokenKeys = new Set();
const voiceSpokenOrder = [];
const MAX_VOICE_SPOKEN_KEYS = 1024;
const voiceClaimedKeys = new Set();
const voiceQueue = [];
let voiceQueueRunning = false;
const VOICE_STATE_PRIORITY = Object.freeze({
  idle: 0,
  done: 10,
  thinking: 20,
  working: 30,
  error: 40,
  waiting_input: 50,
});
// 浏览器 UI 也写同一个开关。桌宠只在启动时拉一次的话，浏览器改完桌宠永远显示旧值，
// 所以定期对账；间隔与前端 useVoiceSettingsSync 保持一致。
const VOICE_SYNC_MS = 15_000;
let voiceClient = null;
let voiceSyncTimer = null;
let voiceSpeakGeneration = 0;
const voicePlaybackOwner = `desktop-${process.pid}-${Date.now()}`;
const voicePlaybackWaiters = new Map();
const VOICE_PLAYBACK_ACK_MS = 90_000;
const VOICE_STOP_ACK_MS = 2_000;
const VOICE_CLAIM_WAIT_MS = 180_000;
// 对账失败只在第一次出声，服务端没起来时不至于每 15 秒刷一行日志。
let voiceSyncWarned = false;
// 本地正在写开关时跳过对账，避免刚点完就被一次陈旧的 GET 覆盖回去。
let voiceWriteInFlight = false;

let serverOutStream = null;
let serverErrStream = null;
let serverLogLines = 0;

let dragTimer = null;
let dragStartCursor = null;
let dragStartBounds = null;
// 拖动开始时的显示器快照：16ms/tick 的夹紧不必每次都同步查询显示器（跨屏拖动仍按并集仲裁）。
let dragDisplays = null;
// 当前长高方向：false = 向上生长（默认，宠物贴窗口底部），true = 向下生长（宠物贴屏幕顶时）。
let tallBelow = false;
let windowStateSaveTimer = null;

const fullscreenProbe = createFullscreenProbe({});

// ---------- 语音（共享开关 + 状态播报） ----------
function ensureVoiceClient() {
  if (!voiceClient) {
    voiceClient = createVoiceClient({
      host: config.HOST,
      port: config.PORT,
      log: (line) => log('voice', line),
    });
  }
  return voiceClient;
}

// 把开关广播给渲染层：渲染层据此画喇叭按钮的填充态。
function broadcastVoice() {
  send('pet:voice', { enabled: voiceEnabled });
}

function updateVoiceProsody(settings) {
  if (!settings || typeof settings !== 'object') return;
  voiceProsody = {
    voice: typeof settings.name === 'string' ? settings.name : voiceProsody.voice,
    rate: typeof settings.rate === 'string' ? settings.rate : voiceProsody.rate,
    pitch: typeof settings.pitch === 'string' ? settings.pitch : voiceProsody.pitch,
    fallbackPolicy: settings.fallbackPolicy === 'allow-browser' ? 'allow-browser' : 'edge-only',
  };
}

function applyVoiceEnabled(enabled, opts = {}) {
  voiceEnabled = !!enabled;
  voiceSpeakGeneration += 1;
  if (!voiceEnabled) {
    clearVoiceQueue();
    for (const token of voicePlaybackWaiters.keys()) requestVoicePlaybackStop(token, 'disabled');
  }
  if (!opts.silent) log('voice', voiceEnabled ? '语音播报：开' : '语音播报：关');
  broadcastVoice();
  return voiceEnabled;
}

function rememberVoiceSpoken(key) {
  if (voiceSpokenKeys.has(key)) return;
  voiceSpokenKeys.add(key);
  voiceSpokenOrder.push(key);
  while (voiceSpokenOrder.length > MAX_VOICE_SPOKEN_KEYS) {
    voiceSpokenKeys.delete(voiceSpokenOrder.shift());
  }
}

// 启动时从服务端拉一次：桌宠和浏览器共用一个开关，谁改都算数。
async function hydrateVoice() {
  const res = await ensureVoiceClient().getSettings();
  if (res.ok) {
    voiceReady = true;
    voiceSyncWarned = false;
    updateVoiceProsody(res.settings);
    applyVoiceEnabled(res.settings?.enabled === true, { silent: true });
  } else {
    log('voice', '读取共享开关失败（稍后重试）：', res.error);
  }
}

function waitForVoiceReady() {
  if (voiceReady) return Promise.resolve(true);
  if (!voiceHydratePromise) {
    voiceHydratePromise = hydrateVoice()
      .then(() => voiceReady)
      .catch(() => false)
      .finally(() => {
        voiceHydratePromise = null;
      });
  }
  return voiceHydratePromise;
}

// 定期对账：浏览器 UI 改了开关，桌宠这边不重启也要跟上。只在值真的变了时
// 才动状态，否则每 15 秒都会重画按钮、多推一帧。
async function syncVoice() {
  // 本地刚点了按钮、PUT 还没回来时，服务端可能还是旧值；这次对账直接放弃，
  // 下一轮（15 秒后）拿到的一定是已落盘的结果。
  if (voiceWriteInFlight) return;
  const res = await ensureVoiceClient().getSettings();
  if (!res.ok) {
    if (!voiceSyncWarned) {
      voiceSyncWarned = true;
      log('voice', '同步共享开关失败（会继续重试）：', res.error);
    }
    return;
  }
  if (voiceWriteInFlight) return;
  voiceSyncWarned = false;
  voiceReady = true;
  updateVoiceProsody(res.settings);
  const next = res.settings?.enabled === true;
  if (next !== voiceEnabled) applyVoiceEnabled(next);
}

function startVoiceSync() {
  if (voiceSyncTimer) return;
  voiceSyncTimer = setInterval(() => {
    void syncVoice();
  }, VOICE_SYNC_MS);
  // 桌面壳不该因为这个心跳而无法退出。
  if (typeof voiceSyncTimer.unref === 'function') voiceSyncTimer.unref();
}

function stopVoiceSync() {
  if (!voiceSyncTimer) return;
  clearInterval(voiceSyncTimer);
  voiceSyncTimer = null;
}

// 合成在服务端（Edge 神经音色），播放在渲染层（只有页面里有 <audio>）。
// 仅显式允许降级时，服务端失败才交给 renderer 的系统语音。
async function pushUtterance(text, event, snapshot) {
  if (!text) return { ok: false };
  if (!(await waitForVoiceReady())) return { ok: false, unavailable: true };
  const effectiveSnapshot = snapshot ?? voiceProsody;
  const claimGeneration = voiceSpeakGeneration;
  let playbackToken = null;
  if (event) {
    let claim = null;
    const deadline = Date.now() + VOICE_CLAIM_WAIT_MS;
    while (voiceEnabled && claimGeneration === voiceSpeakGeneration && Date.now() < deadline) {
      claim = await ensureVoiceClient().claim(event, voicePlaybackOwner);
      if (!claim.ok || claim.claimed || claim.reason !== 'global-busy') break;
      if (!voiceEnabled || claimGeneration !== voiceSpeakGeneration || Date.now() >= deadline) break;
      await sleep(Math.min(250, deadline - Date.now()));
    }
    if (!voiceEnabled || claimGeneration !== voiceSpeakGeneration) {
      if (claim?.claimed) void ensureVoiceClient().playback(claim.token, 'cancelled');
      log('voice', 'claim cancelled: voice disabled or generation changed');
      return { ok: false, stale: true };
    }
    if (Date.now() >= deadline) {
      if (claim?.claimed) void ensureVoiceClient().playback(claim.token, 'cancelled');
      log('voice', 'claim skipped: global-busy-timeout (180s)');
      return { ok: false, skipped: true, reason: 'global-busy-timeout' };
    }
    if (!claim?.ok || !claim.claimed) {
      const reason = claim?.error || claim?.reason || 'claim-failed';
      log('voice', 'claim skipped:', reason);
      return { ok: false, skipped: true, reason };
    }
    playbackToken = claim.token;
    if (claim.acceptedMessageIds !== undefined) {
      text = textForClaim(event, claim.acceptedMessageIds);
      if (!text) {
        await ensureVoiceClient().playback(playbackToken, 'cancelled');
        log('voice', 'claim has no matching speakable fragments');
        return { ok: false, skipped: true, reason: 'unmapped-fragments' };
      }
    }
  }
  if (!voiceEnabled || claimGeneration !== voiceSpeakGeneration) {
    if (playbackToken) void ensureVoiceClient().playback(playbackToken, 'cancelled');
    return { ok: false, stale: true };
  }
  const generation = ++voiceSpeakGeneration;
  const prosodySnapshot = Object.freeze({
    voice: typeof effectiveSnapshot?.voice === 'string' ? effectiveSnapshot.voice : voiceProsody.voice,
    rate: typeof effectiveSnapshot?.rate === 'string' ? effectiveSnapshot.rate : voiceProsody.rate,
    pitch: typeof effectiveSnapshot?.pitch === 'string' ? effectiveSnapshot.pitch : voiceProsody.pitch,
    engine: effectiveSnapshot?.engine || 'edge',
    fallbackPolicy: effectiveSnapshot?.fallbackPolicy === 'allow-browser' ? 'allow-browser' : 'edge-only',
  });
  let spoken;
  try {
    spoken = await ensureVoiceClient().speak(text, prosodySnapshot);
  } catch {
    spoken = { ok: false };
  }
  if (!voiceEnabled || generation !== voiceSpeakGeneration) {
    if (playbackToken) void ensureVoiceClient().playback(playbackToken, 'cancelled');
    return { ok: false, stale: true };
  }
  if (!spoken.ok && prosodySnapshot.fallbackPolicy === 'edge-only') {
    send('pet:voice', { enabled: voiceEnabled, notice: { kind: 'edge-unavailable' } });
    if (playbackToken) await ensureVoiceClient().playback(playbackToken, 'failed');
    return { ok: false, reason: 'edge-unavailable' };
  }
  // 允许降级时仍沿用语速/语调，并保留原 Edge 音色配置。
  const prosody = {
    voice: prosodySnapshot.voice,
    rate: prosodySnapshot.rate,
    pitch: prosodySnapshot.pitch,
    engine: spoken.ok ? 'edge' : 'browser',
    fallbackPolicy: prosodySnapshot.fallbackPolicy,
  };
  const playback = playbackToken ? waitForVoicePlayback(playbackToken) : null;
  if (spoken.ok) {
    send('pet:voice-speak', { audio: spoken.audio, text, ...prosody, playbackToken });
  } else {
    send('pet:voice-speak', { text, ...prosody, playbackToken });
  }
  if (!playback) return { ok: true, engine: spoken.ok ? 'server' : 'browser' };
  return playback;
}

function waitForVoicePlayback(token) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => requestVoicePlaybackStop(token, 'timeout'), VOICE_PLAYBACK_ACK_MS);
    voicePlaybackWaiters.set(token, { resolve, timer, expiresAt: Date.now() + LEASE_TTL_MS });
  });
}

function requestVoicePlaybackStop(token, reason) {
  const waiter = voicePlaybackWaiters.get(token);
  if (!waiter || waiter.stopping) return;
  clearTimeout(waiter.timer);
  waiter.stopping = true;
  waiter.timeout = reason === 'timeout';
  log('voice', `playback stop requested: ${reason}`);
  waiter.timer = setTimeout(() => {
    // 没有停止证据就不发送 terminal playback；服务端 lease 只能等原有 TTL 到期。
    log('voice', 'renderer stop ack timeout; retaining lease until TTL');
    waiter.resolve({ ok: false, ended: false, timeout: waiter.timeout, leaseRetained: true });
    // Keep the token boundedly so a delayed natural end can still establish
    // completion. The service validates its own original claim deadline.
    waiter.timer = setTimeout(() => voicePlaybackWaiters.delete(token), Math.max(0, waiter.expiresAt - Date.now()));
  }, VOICE_STOP_ACK_MS);
  send('pet:voice-stop', { token });
}

async function handleVoicePlaybackAck(payload) {
  const token = payload?.token;
  const status = payload?.status;
  if (typeof token !== 'string' || !['started', 'ended', 'failed', 'cancelled'].includes(status)) {
    return { ok: false, error: 'invalid playback ack' };
  }
  const waiter = voicePlaybackWaiters.get(token);
  if (!waiter || (waiter.stopping && status !== 'cancelled' && status !== 'ended')) {
    return { ok: false, ignored: true };
  }
  const terminal = ['ended', 'failed', 'cancelled'].includes(status);
  if (terminal) {
    clearTimeout(waiter.timer);
    voicePlaybackWaiters.delete(token);
  }
  const result = await ensureVoiceClient().playback(token, status);
  if (terminal) {
    if (!result.ok) log('voice', 'playback ack failed:', result.error || status);
    waiter.resolve({
      ok: result.ok && status === 'ended',
      ended: status === 'ended',
      status,
      timeout: !!waiter.timeout,
    });
  }
  return result;
}

// 状态变化时按需开口。真正的播放发生在渲染层（主进程没有音频设备也有
// 但 <audio> 在页面里更省事），这里只决定「说不说」和「说什么」。
// 念的是 bubble（服务端 deriveState() 从真实消息里取的最后一条助手回复 /
// 报错文本），不是阶段名——用户要听内容，不要听「正在处理」。
async function maybeSpeakState(petState) {
  const sessions =
    Array.isArray(petState?.sessions) && petState.sessions.length
      ? petState.sessions
      : [
          {
            state: petState?.state,
            sessionId: petState?.sessionId,
            bubble: petState?.bubble,
            voice: petState?.voice,
          },
        ];
  for (const session of sessions) {
    const cue = cueForState({
      enabled: voiceEnabled,
      current: session,
      last: null,
      now: Date.now(),
      lastSpokenAt: 0,
      minGapMs: 0,
    });
    if (!cue.speak || !cue.event || voiceSpokenKeys.has(cue.key) || voiceClaimedKeys.has(cue.key)) continue;
    voiceClaimedKeys.add(cue.key);
    voiceQueue.push({
      key: cue.key,
      text: cue.text,
      event: cue.event,
      snapshot: Object.freeze({ ...voiceProsody, engine: 'edge' }),
      priority: VOICE_STATE_PRIORITY[cue.state] || 0,
    });
  }
  voiceQueue.sort((a, b) => b.priority - a.priority);
  return drainVoiceQueue();
}

async function drainVoiceQueue() {
  if (voiceQueueRunning) return;
  voiceQueueRunning = true;
  try {
    while (voiceQueue.length) {
      const item = voiceQueue.shift();
      if (!voiceEnabled) {
        voiceClaimedKeys.delete(item.key);
        continue;
      }
      let result;
      try {
        result = await pushUtterance(item.text, item.event, item.snapshot);
      } catch (err) {
        log('voice', '自动播报失败：', err?.message || String(err));
      }
      if (result?.ok === true && (result.ended === true || result.status === 'ended')) {
        rememberVoiceSpoken(item.key);
      }
      voiceClaimedKeys.delete(item.key);
    }
  } finally {
    voiceQueueRunning = false;
  }
}

// 关闭/停用时丢弃尚未开始的自动播报；当前 renderer 播放由 pushUtterance
// 自己根据开关 generation 结束。失败项会从 claim 集合移除，之后可重试。
function clearVoiceQueue() {
  while (voiceQueue.length) voiceClaimedKeys.delete(voiceQueue.shift().key);
}

// ---------- IPC 推送封装 ----------
function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function markLiveness() {
  lastLivenessAt = Date.now();
  trayReachable(true);
}

// ---------- 窗口位置持久化 ----------
// 记录 x/y/h：窗口高度会随气泡内容伸缩（底边锚定），还原时按底边对齐换算回收起态 y。
/** 所有显示器的几何快照，供 lib/window-geometry.js 的纯函数仲裁（不依赖 Electron 全局）。 */
function displayDescriptors() {
  return screen.getAllDisplays().map((d) => ({ bounds: d.bounds, workArea: d.workArea }));
}

// 夹紧到「所有屏」而不是主屏：这样宠物可以被拖到副屏，重开也留在副屏；
// 副屏被拔掉/改分辨率时退回最近的一块屏，不会落到屏幕外「隐身」。
function clampWindowPosition(desired) {
  return clampAcrossDisplays({
    desired,
    windowSize: { w: WINDOW.w, h: WINDOW.h },
    displays: displayDescriptors(),
    // 桌宠窗口是最高层级（screen-saver），允许盖住菜单栏/Dock 贴到屏幕最顶端。
    allowLargerThanScreen: true,
  });
}

function loadWindowState() {
  try {
    const raw = require('node:fs').readFileSync(config.WINDOW_STATE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      const savedH = Number.isFinite(parsed.h) ? parsed.h : WINDOW.h;
      // 底边对齐：还原为收起态高度，保证宠物脚底停在用户上次放置的位置。
      // 历史状态可能在展开态保存，底边换算后可能整窗落到屏幕外（宠物“隐身”且无法拖回），
      // 所以统一交给 clampWindowPosition 夹紧。
      return clampWindowPosition({
        x: Math.round(parsed.x),
        y: Math.round(parsed.y + savedH - WINDOW.h),
      });
    }
  } catch {
    // 无状态文件 → 用默认位置。
  }
  const { workArea } = screen.getPrimaryDisplay();
  const margin = 16;
  return { x: workArea.x + workArea.width - WINDOW.w - margin, y: workArea.y + workArea.height - WINDOW.h - margin };
}

function scheduleWindowStateSave() {
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(async () => {
    windowStateSaveTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { x, y, height } = mainWindow.getBounds();
    try {
      await fsp.mkdir(config.PET_DIR, { recursive: true });
      await fsp.writeFile(config.WINDOW_STATE, JSON.stringify({ x, y, h: height }, null, 2), 'utf8');
      log('main', '已保存窗口位置', x, y, height);
    } catch (err) {
      log('main', '保存窗口位置失败：', err?.message ? err.message : err);
    }
  }, WINDOW_STATE_SAVE_MS);
}

// ---------- 点击穿透仲裁（唯一调用 setIgnoreMouseEvents 处） ----------
// 语义（设计 §5）：**值没变 → 忽略；值变了 → 必须立即生效**。绝不做「距上次变化不足 N ms
// 就丢弃」的节流——那会把真实的 true→false 跳变吞掉，让窗口卡在可交互态。
// 平台门控：forward:true 的 mousemove 转发是 macOS 特有语义；非 macOS 一律不调用（窗口保持可交互），
// 否则 renderer 收不到 pointer → 热区永不触发 → 宠物永久点不动。
let warnedNonMacPassthrough = false;

function setPassthrough(on) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (on) mainWindow.setIgnoreMouseEvents(true, { forward: true });
  else mainWindow.setIgnoreMouseEvents(false);
}

function applyInteractive(value) {
  if (!IS_MAC) {
    if (!warnedNonMacPassthrough) {
      warnedNonMacPassthrough = true;
      log('main', '非 macOS：不做点击穿透（forward 语义不可用），窗口保持可交互');
    }
    return;
  }
  const next = !!value;
  if (next === interactive) return; // 值没变 → 忽略
  if (windowHidden) return; // 隐藏期间不处理 pointer（与全屏隐藏互斥）
  interactive = next;
  setPassthrough(!next);
}

function forcePassThrough(reason) {
  if (!IS_MAC || !mainWindow || mainWindow.isDestroyed()) return;
  if (interactive) {
    interactive = false;
    setPassthrough(true);
    log('main', '强制恢复穿透：', reason);
  } else {
    setPassthrough(true);
  }
}

function startInteractiveSafety() {
  interactiveTimer = setInterval(() => {
    if (interactive && Date.now() - lastPointerAt > POINTER_IDLE_MS) {
      forcePassThrough('idle-timeout');
    }
  }, 1000);
}

// ---------- 显示 / 隐藏（用户主动） + 截屏保护 ----------
// 窗口的实际可见性由 lib/visibility.js 仲裁（用户隐藏 × 全屏自动隐藏），这里只做应用。
function syncWindowVisibility(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { hidden, visible } = resolveVisibility({ userHidden, fullscreenHidden });
  if (!needsApply(windowHidden, hidden)) return;
  windowHidden = hidden;
  if (visible) {
    mainWindow.showInactive();
    log('main', `显示宠物（${reason}）`);
  } else {
    forcePassThrough(reason); // 收起前把窗口恢复穿透，避免下次显示时卡在可交互态
    mainWindow.hide();
    log('main', `隐藏宠物（${reason}）`);
  }
  send('pet:visible', { visible, reason });
  refreshTrayMenu();
}

/**
 * 用户态显示/隐藏：由宠物上的按钮、托盘菜单、全局快捷键共用。
 *
 * @param {boolean} [explicitVisible] true = 显示，false = 隐藏；省略 = 取反
 * @returns {{visible: boolean, userHidden: boolean}} visible 为**实际**可见性
 */
function setUserVisible(explicitVisible) {
  userHidden = nextUserHidden(userHidden, explicitVisible);
  syncWindowVisibility('user'); // 可见性真的变化时，内部会重建托盘菜单（标签跟着改）
  return { visible: !windowHidden, userHidden };
}

function toggleWindow(source = 'tray') {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 以「实际可见性」决定方向：可见 → 收起；已隐藏 → 显示。
  // 全屏自动隐藏期间「显示」不会生效（别人正在全屏，宠物不该跳出来），属预期行为。
  log('main', `切换可见性（${source}）`);
  setUserVisible(windowHidden);
}

/**
 * 截屏内容保护：win.setContentProtection(true) 在 macOS 上等价 NSWindowSharingNone，
 * 窗口不进系统截屏（⌘⇧3/4/5）、录屏与屏幕共享画面——下层桌面照常被拍到。
 *
 * @param {boolean} on
 * @param {{silent?: boolean}} [opts]
 */
function applyContentProtection(on, opts = {}) {
  screenshotProtect = !!on;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setContentProtection(screenshotProtect);
    } catch (err) {
      log('main', '截屏保护设置失败：', err?.message ? err.message : err);
    }
  }
  if (!opts.silent) {
    log('main', screenshotProtect ? '截屏保护：开（截屏/录屏里看不到宠物）' : '截屏保护：关（宠物会被截到）');
  }
  return screenshotProtect;
}

// 全局快捷键：宠物被收起后窗口点不到，除托盘外再留一条键盘通道。
// 注册失败（常被其他 App 占用）只打日志，托盘菜单仍然可用。
function setupHotkey() {
  if (!config.HOTKEY) {
    log('main', '未启用显示/隐藏快捷键（AGENTXRAY_PET_HOTKEY 为空或 off）');
    return;
  }
  try {
    const ok = globalShortcut.register(config.HOTKEY, () => toggleWindow('hotkey'));
    if (ok) log('main', `显示/隐藏快捷键：${config.HOTKEY}`);
    else log('main', `快捷键 ${config.HOTKEY} 注册失败（可能被其他 App 占用），请改用托盘菜单`);
  } catch (err) {
    log('main', '快捷键注册异常：', err?.message ? err.message : err);
  }
}

// ---------- 拖拽移动（⌘ / 右键）：用屏幕光标增量移动窗口 ----------
// 拖动期间的落点 = 拖拽起点 + 光标位移，再交给 lib/window-geometry.js 做**跨屏**仲裁：
// 允许骑在两块屏中间（所以跨副屏拖动是连续的），但窗口过半面积必须落在某块屏上，
// 否则吸附回最近的屏——不会出现「拖到 L 形空隙里看不见也拖不回来」。
// enableLargerThanScreen 开启后允许窗口覆盖菜单栏区域，顶边可落到 display.bounds.y。
function dragTargetPosition() {
  if (!dragStartBounds || !dragStartCursor) return null;
  const cur = screen.getCursorScreenPoint();
  return {
    x: dragStartBounds.x + (cur.x - dragStartCursor.x),
    y: dragStartBounds.y + (cur.y - dragStartCursor.y),
  };
}

function applyDragPosition(desired) {
  if (!mainWindow || mainWindow.isDestroyed() || !desired) return;
  const clamped = clampAcrossDisplays({
    desired,
    windowSize: { w: WINDOW.w, h: WINDOW.h },
    displays: dragDisplays || displayDescriptors(),
    allowLargerThanScreen: true,
  });
  mainWindow.setBounds({ x: clamped.x, y: clamped.y, width: WINDOW.w, height: WINDOW.h });
}

function finishDrag() {
  if (!mainWindow || mainWindow.isDestroyed() || !dragStartBounds || !dragStartCursor) return;
  applyDragPosition(dragTargetPosition());
}

function handleDrag(payload) {
  const phase = payload ? payload.phase : null;
  if (phase === 'start') {
    if (dragTimer || !mainWindow || mainWindow.isDestroyed()) return;
    dragStartBounds = mainWindow.getBounds();
    if (dragStartBounds.height !== WINDOW.h) {
      // 拖动统一在宠物壳高度（128）进行：按长高方向锚定宠物那一侧收拢，宠物原地不动，
      // 否则首个拖动 tick 会把窗口顶边压回、宠物从窗口底部跳位 244px，
      // 光标脱离宠物后 mouseup 收不到，拖拽会卡死。
      mainWindow.setBounds({
        x: dragStartBounds.x,
        y: tallBelow ? dragStartBounds.y : dragStartBounds.y + dragStartBounds.height - WINDOW.h,
        width: WINDOW.w,
        height: WINDOW.h,
      });
      dragStartBounds = mainWindow.getBounds();
    }
    dragStartCursor = screen.getCursorScreenPoint();
    dragDisplays = displayDescriptors();
    dragTimer = setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const cur = screen.getCursorScreenPoint();
      // 光标离开窗口 = 用户在夹紧边缘外（菜单栏/Dock 区域）松手，mouseup 落在别的
      // 窗口上、渲染端收不到 mouseup。立即结束拖拽并把宠物留在贴边位置，
      // 否则拖拽定时器继续跟着光标跑，宠物看起来永远“贴不到上/下边缘”。
      const nb = mainWindow.getBounds();
      const cursorInside =
        cur.x >= nb.x - 2 && cur.x <= nb.x + nb.width + 2 && cur.y >= nb.y - 2 && cur.y <= nb.y + nb.height + 2;
      if (!cursorInside) {
        clearInterval(dragTimer);
        dragTimer = null;
        finishDrag();
        dragDisplays = null;
        send('pet:drag-cancel', {});
        scheduleWindowStateSave();
        log('main', '结束拖拽（光标离开窗口）');
        return;
      }
      // 先把窗口移到光标处，再夹紧（跨屏时窗口会跟着光标连续跨过去）。
      // 夹紧规则见 clampWindowPosition：并集内自由移动，过半面积必须在某块屏上。
      applyDragPosition({
        x: dragStartBounds.x + (cur.x - dragStartCursor.x),
        y: dragStartBounds.y + (cur.y - dragStartCursor.y),
      });
    }, 16);
    log('main', '开始拖拽');
  } else if (phase === 'end') {
    if (dragTimer) {
      clearInterval(dragTimer);
      dragTimer = null;
    }
    finishDrag();
    dragDisplays = null;
    scheduleWindowStateSave();
    log('main', '结束拖拽');
  }
}

// ---------- 皮肤装配 ----------
async function buildSkinPayload() {
  try {
    const packs = await scanPacks(config.PETS_DIR);
    const choice = selectPack({ requested: config.PACK, packs });
    if (choice.source === 'builtin' || !choice.pack) {
      return { manifest: null, frames: {}, source: choice.source, name: null };
    }
    const manifest = choice.pack.manifest;
    const frames = {};
    for (const state of config.PET_STATES) {
      const cfg = manifest.states ? manifest.states[state] : null;
      const dir = cfg?.dir ? cfg.dir : path.join(choice.pack.path, 'frames', state);
      const abs = await listStateFrames(dir);
      frames[state] = abs.map((p) => pathToFileURL(p).href);
    }
    log('sprite', `使用皮肤 ${choice.pack.name}（source=${choice.source}）`);
    return { manifest, frames, source: choice.source, name: choice.pack.name };
  } catch (err) {
    log('sprite', '皮肤加载失败，回退内置：', err?.message ? err.message : err);
    return { manifest: null, frames: {}, source: 'builtin', name: null };
  }
}

// ---------- 点击跳回 ----------
async function handleOpenSession(payload) {
  const platform = payload ? payload.platform : null;
  const sessionId = payload ? payload.sessionId : null;
  const agent = payload ? payload.agent : null;
  if (!platform || !sessionId) {
    return { ok: false, error: '缺少 platform/sessionId' };
  }
  const result = await openClient.open({ platform, sessionId, agent, action: 'open' });
  if (!result.ok) {
    const fb = openClient.copyFallback(result);
    if (fb) {
      clipboard.writeText(fb);
      log('main', '跳转失败，已复制 fallback：', fb);
    } else {
      log('main', '跳转失败：', result.error || '未知错误');
    }
  }
  send('pet:open-result', result);
  return result;
}

// The renderer supplies an identity only. URLs are constructed here.
async function handleOpenWorkItem(payload) {
  const workItemId = payload?.workItemId;
  if (!workItemBubbles.snapshot().items.some((item) => item.work_item_id === workItemId)) {
    const result = { ok: false, error: '事项已更新，请重试' };
    send('pet:open-result', result);
    return result;
  }
  try {
    await shell.openExternal(workItemUrl({ host: config.HOST, port: config.PORT, workItemId }));
    return { ok: true };
  } catch (error) {
    const result = { ok: false, error: error?.message || '打开事项失败' };
    send('pet:open-result', result);
    return result;
  }
}

// ---------- 忽略会话（dismiss，气泡不再提醒） ----------
async function handleIgnoreSession(payload) {
  const platform = payload ? payload.platform : null;
  const sessionId = payload ? payload.sessionId : null;
  if (!platform || !sessionId) {
    return { ok: false, error: '缺少 platform/sessionId' };
  }
  const result = await openClient.ignoreSession({
    platform,
    sessionId,
    agent: payload.agent || undefined,
    durationMs: payload.durationMs,
  });
  // 复用 open-result 通道给渲染层 toast 反馈（已是同一套气泡提示）。
  send('pet:open-result', {
    ok: result.ok,
    detail: result.ok ? '已忽略该会话' : result.error || '忽略失败',
  });
  return result;
}

// ---------- SSE 状态客户端 ----------
function startStateClient() {
  stateClient = createStateClient({
    host: config.HOST,
    port: config.PORT,
    httpGet: http.get,
    onState: (petState) => {
      markLiveness();
      send('pet:state', petState);
      void maybeSpeakState(petState);
    },
    onStatus: ({ connected }) => {
      if (connected) markLiveness();
      else trayReachable(false);
      send('pet:status', { connected });
    },
    onError: (err) => log('state', '错误：', err?.message ? err.message : err),
  });
  stateClient.start();
}

function showWorkItemNotification(event) {
  const spec = notificationForWorkItemEvent(event);
  if (!spec) return null;
  if (notifiedWorkItemEvents.has(spec.tag)) return null;
  notifiedWorkItemEvents.add(spec.tag);
  if (notifiedWorkItemEvents.size > 1000) notifiedWorkItemEvents.clear();
  if (typeof Notification?.isSupported === 'function' && !Notification.isSupported()) {
    log('notify', '当前系统不支持 Notification，已忽略：', spec.title);
    return null;
  }
  try {
    const notification = new Notification({ title: spec.title, body: spec.body });
    notification.on('click', () => {
      const url = workItemUrl({
        host: config.HOST,
        port: config.PORT,
        workItemId: spec.workItemId,
      });
      if (url) {
        void shell.openExternal(url).catch((error) => {
          log('notify', '打开 Work Item 失败：', error?.message ? error.message : error);
        });
        return;
      }
      if (mainWindow) {
        setUserVisible(true);
        mainWindow.showInactive();
        mainWindow.focus();
      }
    });
    notification.show();
    log('notify', spec.title, spec.body);
    return notification;
  } catch (error) {
    log('notify', '系统通知失败：', error?.message ? error.message : error);
    return null;
  }
}

async function refreshWorkItemNotificationState() {
  if (!workItemNotificationClient) return;
  // One shared refresh for bubbles, tray and settings; queue an invalidation
  // arriving mid-flight without allowing older responses to win.
  workItemRefreshAgain = true;
  if (workItemRefreshInFlight) return workItemRefreshInFlight;
  workItemRefreshInFlight = (async () => {
    do {
      workItemRefreshAgain = false;
      const [settingsResult, itemsResult] = await Promise.all([
        workItemNotificationClient.getSettings(),
        workItemNotificationClient.listWorkItems(),
        workItemBubbles.refresh(),
      ]);
      if (settingsResult?.settings) workItemNotificationSettings = settingsResult.settings;
      if (Array.isArray(itemsResult?.items)) trayWorkItems = itemsResult.items;
      refreshTrayMenu();
    } while (workItemRefreshAgain && !watchdogStopped);
  })().finally(() => {
    workItemRefreshInFlight = null;
  });
  return workItemRefreshInFlight;
}

function scheduleWorkItemNotificationRefresh() {
  workItemBubbles.invalidate();
  if (workItemStateRefreshTimer) return;
  workItemStateRefreshTimer = setTimeout(() => {
    workItemStateRefreshTimer = null;
    void refreshWorkItemNotificationState();
  }, 1000);
  if (typeof workItemStateRefreshTimer.unref === 'function') workItemStateRefreshTimer.unref();
}

async function updateWorkItemNotificationSettings(patch) {
  if (!workItemNotificationClient) return null;
  const result = await workItemNotificationClient.updateSettings(patch);
  if (result?.settings) {
    workItemNotificationSettings = result.settings;
    refreshTrayMenu();
    return result.settings;
  }
  log('notify', '更新通知设置失败：', result?.error || 'unknown error');
  return null;
}

function setTrayWorkItemMuted(workItemId, muted) {
  const current = new Set(workItemNotificationSettings?.muted_work_item_ids || []);
  if (muted) current.add(workItemId);
  else current.delete(workItemId);
  void updateWorkItemNotificationSettings({ muted_work_item_ids: [...current] });
}

function startWorkItemEventClient() {
  workItemEventClient = createStateClient({
    host: config.HOST,
    port: config.PORT,
    httpGet: http.get,
    path: '/api/work-items/events',
    onEvent: (event) => {
      if (event.event === 'connected') {
        scheduleWorkItemNotificationRefresh();
        return;
      }
      if (event.event !== 'work-item-event') return;
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === 'notification_settings_updated' && payload.settings) {
          workItemNotificationSettings = payload.settings;
          refreshTrayMenu();
          return;
        }
        const allowed = payload.notification_allowed ?? shouldNotify(payload, workItemNotificationSettings, Date.now());
        if (allowed) showWorkItemNotification(payload);
        scheduleWorkItemNotificationRefresh();
      } catch (error) {
        log('notify', 'work-item 事件解析失败：', error?.message ? error.message : error);
      }
    },
    onError: (err) => log('notify', 'work-item 事件流错误：', err?.message ? err.message : err),
  });
  workItemEventClient.start();
}

// ---------- 后端探测 / spawn ----------
function probeVersion() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const req = http.get({ host: config.HOST, port: config.PORT, path: '/api/version', timeout: 1500 }, (res) => {
        res.resume();
        done(res.statusCode === 200 || res.statusCode === 204);
      });
      req.on('timeout', () => {
        req.destroy();
        done(false);
      });
      req.on('error', () => done(false));
    } catch {
      done(false);
    }
  });
}

async function detectServer() {
  const up = await probeVersion();
  if (up) {
    mode = 'external-server';
    markLiveness();
    log('main', '检测到后端已在运行（external-server 模式）');
    return;
  }
  mode = 'own-server';
  spawnServer();
}

function closeServerStreams() {
  for (const s of [serverOutStream, serverErrStream]) {
    if (s && !s.destroyed) {
      try {
        s.end();
      } catch {
        // 忽略。
      }
    }
  }
  serverOutStream = null;
  serverErrStream = null;
}

function spawnServer() {
  if (watchdogStopped) return; // before-quit 之后不再拉起，避免孤儿进程
  if (serverChild && serverChild.exitCode === null) return;
  const repoRoot = path.join(__dirname, '..');
  const serverPath = path.join(repoRoot, 'server.js');

  // 优先真 node（ABI 安全），回退 Electron 内置 Node（会带 warning）。
  const resolved = resolveNodeExec({ env: process.env, execPath: process.execPath });
  if (resolved.warning) log('main', resolved.warning);
  const env = { ...process.env };
  if (resolved.injectElectronRunAsNode) env.ELECTRON_RUN_AS_NODE = '1';

  // stdout/stderr 接管道：全量追加写盘 + 前若干行打日志（崩溃时不再零线索）。
  try {
    fs.mkdirSync(config.PET_DIR, { recursive: true });
    serverOutStream = fs.createWriteStream(config.PET_LOG, { flags: 'a' });
    serverErrStream = fs.createWriteStream(config.PET_ERR_LOG, { flags: 'a' });
  } catch (err) {
    log('main', '创建 server 日志文件失败：', err?.message ? err.message : err);
    closeServerStreams();
  }
  serverLogLines = 0;

  try {
    serverChild = spawn(resolved.exec, [serverPath], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logLine = (scope) => (chunk) => {
      const lines = String(chunk)
        .split('\n')
        .filter((l) => l.trim() !== '');
      for (const line of lines) {
        if (serverLogLines < SERVER_LOG_TAIL_LINES) log('main', `[server:${scope}] ${line}`);
        serverLogLines += 1;
      }
    };
    if (serverChild.stdout) {
      serverChild.stdout.on('data', logLine('out'));
      // pipe 自带背压（会 pause/resume 源）；无落盘文件时也要 drain 防卡死子进程。
      if (serverOutStream) serverChild.stdout.pipe(serverOutStream);
      else serverChild.stdout.resume();
    }
    if (serverChild.stderr) {
      serverChild.stderr.on('data', logLine('err'));
      if (serverErrStream) serverChild.stderr.pipe(serverErrStream);
      else serverChild.stderr.resume();
    }
    serverChild.on('exit', (code, signal) => {
      log('main', `被监督的 server.js 退出 code=${code} signal=${signal}`);
      closeServerStreams();
    });
    log('main', `已启动被监督的 server.js（${resolved.exec}，source=${resolved.source}，PID ${serverChild.pid}）`);
  } catch (err) {
    log('main', 'spawn server.js 失败：', err?.message ? err.message : err);
    serverChild = null;
    closeServerStreams();
  }
}

function childAlive() {
  if (mode === 'external-server') return true;
  return !!(serverChild && serverChild.exitCode === null);
}

// ---------- 看门狗 ----------
function startWatchdog() {
  if (config.NO_WATCHDOG) {
    log('watchdog', '已通过 AGENTXRAY_PET_NO_WATCHDOG 关闭');
    return;
  }
  startedAt = Date.now();
  watchdogTimer = setInterval(async () => {
    if (watchdogStopped) return;
    // 存活时间取两源最大值：主进程自己的 markLiveness()（SSE state 帧 + 周期 HTTP 探测，
    // 经 onState/onStatus 回调刷新）+ stateClient.lastLiveness()（帧级：state / `: ping` 心跳 /
    // error / 未知事件都能刷新，覆盖主进程 onState 未覆盖到的帧）。二者互补，缺一会误判假死。
    const clientLiveness = stateClient ? stateClient.lastLiveness() : null;
    const effLivenessAt = Math.max(lastLivenessAt ?? 0, clientLiveness ?? 0) || null;
    const decision = decideWatchdog({
      now: Date.now(),
      lastLivenessAt: effLivenessAt,
      childAlive: childAlive(),
      restartCount,
      startedAt,
    });
    if (decision.action === 'ok') {
      if (lastLivenessAt !== null && restartCount !== 0) restartCount = 0;
      if (decision.reason === 'healthy') trayReachable(true);
      return;
    }
    if (decision.action === 'giveup') {
      log('watchdog', `已达重启上限，放弃（${decision.reason}）`);
      trayReachable(false);
      stopWatchdog(); // 停掉定时器，避免每 2s 无限重复告警
      return;
    }
    // action === 'restart'
    restartCount += 1;
    log('watchdog', `重启（${decision.reason}），退避 ${decision.nextBackoffMs}ms`);
    if (decision.nextBackoffMs) await sleep(decision.nextBackoffMs);
    if (watchdogStopped) return; // 退避期间被 before-quit 停掉 → 不再拉起
    await doRestart(decision.reason);
    if (watchdogStopped) return;
    startedAt = Date.now();
    lastLivenessAt = null;
  }, WATCHDOG_POLL_MS);

  // 周期性 HTTP liveness 探测（配合 SSE 帧共同刷新 lastLivenessAt）。
  livenessTimer = setInterval(async () => {
    if (watchdogStopped) return;
    if (await probeVersion()) markLiveness();
  }, LIVENESS_PROBE_MS);
}

function stopWatchdog() {
  watchdogStopped = true;
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  if (livenessTimer) {
    clearInterval(livenessTimer);
    livenessTimer = null;
  }
}

async function doRestart(reason) {
  if (watchdogStopped) return; // before-quit 之后不再重启，避免孤儿 server 进程
  if (mode === 'own-server') {
    if (serverChild && serverChild.exitCode === null) {
      try {
        serverChild.kill('SIGTERM');
      } catch {
        // 子进程可能已退出。
      }
    }
    serverChild = null;
    spawnServer();
  } else {
    // external-server：重启动作退化为「重建 SSE + 重试 HTTP」。
    log('main', `external-server 模式，重建 SSE（${reason}）`);
    if (stateClient) {
      stateClient.stop();
      stateClient.start();
    }
    if (workItemEventClient) {
      workItemEventClient.stop();
      workItemEventClient.start();
    }
    await probeVersion();
    await refreshWorkItemNotificationState();
  }
}

// ---------- 全屏轮询 ----------
function startFullscreenPoll() {
  if (process.platform !== 'darwin') {
    log('fullscreen', '非 macOS，跳过多显示器/全屏隐藏轮询');
    return;
  }
  fullscreenTimer = setInterval(async () => {
    const now = Date.now();
    const pr = await fullscreenProbe();
    if (pr.fullscreen) lastFullscreenAt = now;
    if (pr.error && !warnedProbeError) {
      warnedProbeError = true;
      log('fullscreen', 'probe 不可用（可能未授权「辅助功能」），退化为不隐藏：', pr.error);
    }
    const { hidden } = decideHidden({ probeResult: pr, now, lastFullscreenAt, prevHidden: fullscreenHidden });
    if (hidden !== fullscreenHidden) {
      fullscreenHidden = hidden;
      syncWindowVisibility(hidden ? 'fullscreen' : 'fullscreen-exit');
      // 渲染层据此暂停/恢复动画；窗口是否真的出现仍由 syncWindowVisibility 决定
      // （用户主动隐藏时，退出全屏也不会把宠物放回来）。
      send('pet:fullscreen', { hidden });
      log('fullscreen', hidden ? '进入全屏 → 隐藏宠物' : '退出全屏 → 恢复宠物');
    }
  }, FULLSCREEN_POLL_MS);
}

// ---------- 托盘 ----------
function trayReachable(ok) {
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(ok ? 'AgentXRay Pet · 已连接' : 'AgentXRay Pet · 后端不可达');
  }
}

// 菜单标签随可见性/截屏保护状态重建（托盘菜单是隐藏后唯一常驻入口，必须反映当前状态）。
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: windowHidden ? '显示宠物' : '隐藏宠物', click: () => toggleWindow('tray') },
    { label: `快捷键：${config.HOTKEY || '未启用'}`, enabled: false },
    { label: '定位当前会话', click: () => locateCurrentSession() },
    {
      label: '自动推进失败通知',
      type: 'checkbox',
      checked: workItemNotificationSettings?.enabled !== false,
      click: (item) => void updateWorkItemNotificationSettings({ enabled: item.checked }),
    },
    {
      label: workItemNotificationSettings?.quiet_hours?.enabled
        ? `静默时段：${workItemNotificationSettings.quiet_hours.start}-${workItemNotificationSettings.quiet_hours.end}`
        : '静默时段：未启用',
      enabled: false,
    },
    {
      label: '静音 Work Item',
      submenu:
        trayWorkItems.length > 0
          ? trayWorkItems.slice(0, 12).map((item) => ({
              label: item.title || item.work_item_id,
              type: 'checkbox',
              checked: (workItemNotificationSettings?.muted_work_item_ids || []).includes(item.work_item_id),
              click: (menuItem) => setTrayWorkItemMuted(item.work_item_id, menuItem.checked),
            }))
          : [{ label: '暂无活跃 Work Item', enabled: false }],
    },
    { type: 'separator' },
    {
      label: '截屏/录屏时不拍到宠物',
      type: 'checkbox',
      checked: screenshotProtect,
      click: (item) => applyContentProtection(item.checked),
    },
    { type: 'separator' },
    { label: '安装开机自启（LaunchAgent）', click: () => trayInstallAgent() },
    { label: '卸载开机自启', click: () => trayUninstallAgent() },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(buildTrayMenu());
}

async function locateCurrentSession() {
  const st = stateClient ? stateClient.last() : null;
  if (!st?.platform || !st.sessionId) {
    log('main', '当前没有可定位的会话');
    return;
  }
  await openClient.locate({
    platform: st.platform,
    sessionId: st.sessionId,
    agent: st.agent || undefined,
  });
}

async function trayInstallAgent() {
  const resolved = resolveProgramArgs({
    mode: app.isPackaged ? 'packaged' : 'dev',
    execPath: process.execPath,
    desktopDir: __dirname,
    override: config.EXEC || undefined,
  });
  if (resolved.warning) {
    log('launchagent', resolved.warning);
    return;
  }
  const plist = buildPlist({
    label: config.LAUNCH_AGENT_LABEL,
    programArgs: resolved.programArgs,
    workingDir: __dirname,
    stdoutPath: config.PET_LOG,
    stderrPath: config.PET_ERR_LOG,
  });
  const result = await installAgent({
    label: config.LAUNCH_AGENT_LABEL,
    plist,
    plistDir: path.dirname(config.PLIST_PATH),
  });
  log('launchagent', result.ok ? `已安装：${result.plistPath}` : `安装失败：${result.error}`);
}

async function trayUninstallAgent() {
  const result = await uninstallAgent({
    label: config.LAUNCH_AGENT_LABEL,
    plistDir: path.dirname(config.PLIST_PATH),
  });
  log('launchagent', result.ok ? `已卸载：${result.plistPath}` : `卸载失败：${result.error}`);
}

function setupTray() {
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_PNG_BASE64}`);
  tray = new Tray(icon);
  tray.setToolTip('AgentXRay Pet');
  refreshTrayMenu();
  tray.on('click', () => toggleWindow('tray-click'));
}

// ---------- IPC ----------
function setupIpc() {
  ipcMain.handle('pet:get-info', async () => ({
    host: config.HOST,
    port: config.PORT,
    geom: { ...GEOM, bubbleBelow: tallBelow },
    grid: GRID,
    states: config.PET_STATES,
    skin: await buildSkinPayload(),
    debug: config.DEBUG,
    workItems: workItemBubbles.snapshot(),
  }));

  // 语音：开关写回服务端（浏览器 UI 也会看到），短语在这里合成后交给渲染层播放。
  ipcMain.handle('pet:voice-get', async () => {
    if (!voiceReady) await hydrateVoice();
    return { enabled: voiceEnabled };
  });

  ipcMain.handle('pet:voice-set', async (_event, value) => {
    const next = !!value;
    // 先本地生效，UI 立刻有反馈；再落盘，失败时把真值回滚回来。
    applyVoiceEnabled(next);
    voiceWriteInFlight = true;
    let res;
    try {
      res = await ensureVoiceClient().setEnabled(next);
    } finally {
      voiceWriteInFlight = false;
    }
    if (!res.ok) {
      log('voice', '保存共享开关失败：', res.error);
      applyVoiceEnabled(!next, { silent: true });
      return { enabled: voiceEnabled, error: res.error };
    }
    voiceReady = true;
    updateVoiceProsody(res.settings);
    applyVoiceEnabled(res.settings?.enabled === true, { silent: true });
    if (voiceEnabled) void pushUtterance(previewText(true));
    return { enabled: voiceEnabled };
  });

  ipcMain.handle('pet:voice-speak', async (_event, text) => pushUtterance(text));
  ipcMain.handle('pet:voice-playback-ack', (_event, payload) => handleVoicePlaybackAck(payload));

  ipcMain.handle('pet:open-work-item', (_event, payload) => handleOpenWorkItem(payload));
  ipcMain.handle('pet:open-session', (_event, payload) => handleOpenSession(payload));
  ipcMain.handle('pet:ignore-session', (_event, payload) => handleIgnoreSession(payload));

  ipcMain.handle('pet:set-interactive', (_event, value) => {
    lastPointerAt = Date.now();
    applyInteractive(!!value);
    return true;
  });

  ipcMain.handle('pet:drag', (_event, payload) => {
    handleDrag(payload);
    return true;
  });

  // 宠物上的「隐藏」按钮：window.pet.toggleVisible()（Toggle）或 toggleVisible(false)（收起）。
  ipcMain.handle('pet:toggle-visible', (_event, value) =>
    setUserVisible(typeof value === 'boolean' ? value : undefined)
  );

  // 展开/收起会话卡片列表：底边锚定，向上生长/收回，并把新几何推给渲染层。
  ipcMain.handle('pet:set-expanded', (_event, value) => {
    const want = !!value;
    const b = mainWindow.getBounds();
    if (want) {
      const display = screen.getDisplayMatching(b);
      const wa = display.workArea;
      const height = Math.min(WINDOW_EXPANDED_H, wa.height);
      if (b.height !== height) {
        // 方向仲裁：哪边剩余空间大就往哪边生长。向上 = 底边锚定（宠物贴窗口底）；
        // 向下 = 顶边锚定（渲染端把宠物画到窗口顶部，宠物屏幕位置不变）。
        const petTop = tallBelow ? b.y : b.y + b.height - WINDOW.h;
        const spaceAbove = petTop - wa.y;
        const spaceBelow = wa.y + wa.height - (petTop + WINDOW.h);
        tallBelow = spaceBelow > spaceAbove;
        const y = tallBelow ? petTop : petTop + WINDOW.h - height;
        const position = clampToDisplay({
          desired: { x: b.x, y },
          windowSize: { w: b.width, h: height },
          displayBounds: display.bounds,
          workArea: wa,
        });
        mainWindow.setBounds({ ...position, width: b.width, height });
      }
    } else if (b.height !== WINDOW.h) {
      // 收拢时按当前方向锚定宠物侧，保证宠物屏幕位置不变。
      const y = tallBelow ? b.y : b.y + b.height - WINDOW.h;
      mainWindow.setBounds({ x: b.x, y, width: b.width, height: WINDOW.h });
    }
    const nb = mainWindow.getBounds();
    send('pet:geom', { w: nb.width, h: nb.height, cell: CELL, petH: WINDOW.h, bubbleBelow: tallBelow });
    return true;
  });
}

// ---------- 窗口 ----------
function createWindow() {
  const bounds = loadWindowState();
  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: WINDOW.w,
    height: WINDOW.h,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  // 截屏/录屏不可见：必须在窗口创建后立即设置（macOS: NSWindowSharingNone）。
  applyContentProtection(screenshotProtect, { silent: true });
  log('main', screenshotProtect ? '截屏保护：开（系统截屏/录屏拍不到宠物）' : '截屏保护：关（宠物会被截到）');
  if (IS_MAC) {
    // 默认穿透；forward:true 让窗口仍能收到 mousemove（热区仍可点的关键）。
    mainWindow.setIgnoreMouseEvents(true, { forward: true });
  } else {
    // 非 macOS 不做穿透：窗口保持可交互（否则 renderer 收不到 pointer → 宠物永久点不动）。
    warnedNonMacPassthrough = true;
    log('main', '非 macOS：不做点击穿透（forward 语义不可用），窗口保持可交互');
  }

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (windowHidden) return; // 用户此前已收起（重建窗口时），不要自己冒出来
    mainWindow.showInactive();
  });

  mainWindow.on('blur', () => forcePassThrough('blur'));
  mainWindow.on('move', scheduleWindowStateSave);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // renderer 崩溃 → 重载窗口（状态由 SSE 重推），不走看门狗。
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log('main', 'renderer 进程消失，重载窗口：', details ? details.reason : 'unknown');
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
  });
}

// ---------- 生命周期 ----------
async function bootstrap() {
  if (app.dock) app.dock.hide(); // 后台应用：只留托盘，不占 Dock。

  setupIpc();
  createWindow();
  setupTray();
  setupHotkey();

  openClient = createOpenClient({ host: config.HOST, port: config.PORT, httpRequest: http.request });
  workItemNotificationClient = createWorkItemNotificationClient({
    host: config.HOST,
    port: config.PORT,
    httpRequest: http.request,
  });

  await detectServer();
  await hydrateVoice();
  startVoiceSync();
  await refreshWorkItemNotificationState();
  startStateClient();
  startWorkItemEventClient();
  workItemStatePollTimer = setInterval(() => {
    void refreshWorkItemNotificationState();
  }, 30000);
  if (typeof workItemStatePollTimer.unref === 'function') workItemStatePollTimer.unref();
  startWatchdog();
  startFullscreenPoll();
  startInteractiveSafety();

  // 安全阀不再用全局快捷键：裸 `Escape` 注册为系统级热键时，macOS 下通常注册不上
  // （register() 返回 false → 阀形同虚设），万一成功又会劫持**全系统** Esc。
  // 改为 renderer 本地响应（点宠物获得焦点后按 Esc → window.pet.setInteractive(false)）；
  // 另两道阀保持：win.on('blur') + POINTER_IDLE_MS 空闲阀（startInteractiveSafety）。
}

function cleanup() {
  stopWatchdog();
  stopVoiceSync();
  clearVoiceQueue();
  if (fullscreenTimer) clearInterval(fullscreenTimer);
  if (interactiveTimer) clearInterval(interactiveTimer);
  if (dragTimer) clearInterval(dragTimer);
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer); // 这个是 setTimeout
  if (workItemStateRefreshTimer) clearTimeout(workItemStateRefreshTimer);
  if (workItemStatePollTimer) clearInterval(workItemStatePollTimer);
  fullscreenTimer = null;
  interactiveTimer = null;
  dragTimer = null;
  windowStateSaveTimer = null;
  workItemStateRefreshTimer = null;
  workItemStatePollTimer = null;
  if (stateClient) stateClient.stop();
  if (workItemEventClient) workItemEventClient.stop();
  workItemBubbles.stop();
  globalShortcut.unregisterAll();
  if (mode === 'own-server' && serverChild && serverChild.exitCode === null) {
    try {
      serverChild.kill('SIGTERM');
    } catch {
      // 忽略。
    }
  }
  closeServerStreams();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      setUserVisible(true); // 再次启动 = 用户想看到宠物（即使之前收起来了）
      mainWindow.showInactive();
      mainWindow.focus();
    }
  });

  app.whenReady().then(bootstrap);
  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else setUserVisible(true);
  });
  app.on('window-all-closed', () => {
    // 托盘常驻，不随窗口关闭退出。
  });
  app.on('before-quit', () => {
    app.isQuitting = true;
    cleanup();
  });
}
