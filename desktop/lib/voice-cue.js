// 桌宠语音播报：什么时候开口、以及念什么。
//
// 纯函数 + 无状态机，方便在 root 的 node --test 下直接测；渲染层只负责
// 把返回的文本丢给播放器。设计取舍：
//   - 念「消息内容」而不是「阶段名」：用户想听的是助手说了什么，
//     「开始思考」「正在处理」这种过程播报只有噪音；
//   - done / error / waiting_input 会开口——deriveState() 的 voice 字段保留
//     最后一条真实消息；waiting_input 可以补播错过的 done；
//   - 同一会话念同一句话只念一次（SSE 会重复推同一帧，done → waiting_input
//     的时间冷却也会让同一段文字换个状态再来一遍）；
//   - `idle` 不播：会话结束回到空闲是常态，每次都说话等于噪音；
//   - 用户点语音按钮主动「试听」走 preview()，不占去重名额。

// deriveState() 可能返回的全部状态（lib/pet-state.js）。只用来校验入参，
// 不代表都会出声。
const KNOWN_STATES = Object.freeze(['idle', 'thinking', 'working', 'done', 'waiting_input', 'error']);

// 只有这两种状态的 bubble 是「模型真的说了什么」，值得念出来。
const SPEAK_STATES = Object.freeze(['done', 'error', 'waiting_input']);
const { cleanSpeechText, selectSpeechContent } = require('../../lib/voice-content');

function normalizeState(raw) {
  return typeof raw === 'string' && KNOWN_STATES.includes(raw) ? raw : null;
}

// bubble 是助手的原始回复截断而来，里面可能带 markdown 和代码。念出来
// 「反引号」「三个星号」全是噪音，所以先把标记剥掉，再统一压空白。
function cleanForSpeech(raw) {
  return cleanSpeechText(raw);
}

function voiceEventIdentity(event, fallbackText = '') {
  const platform = event?.platform ? String(event.platform) : '';
  const agent = event?.agent ? String(event.agent) : '';
  const sessionId = event?.sessionId ? String(event.sessionId) : '';
  const messageId = event?.messageId ? String(event.messageId) : '';
  const messageIds = Array.isArray(event?.messageIds) ? event.messageIds.filter(Boolean).map(String) : [];
  if (messageId) return [platform, agent, sessionId, messageId].join(':');
  if (messageIds.length) return [platform, agent, sessionId, `messages:${messageIds.join('|')}`].join(':');
  if (!platform && !agent && sessionId) return `${sessionId}:${fallbackText}`;
  if (platform || agent || sessionId) return [platform, agent, sessionId, `text:${fallbackText}`].join(':');
  return `text:${fallbackText}`;
}

/**
 * Select speech only from messages granted by the playback coordinator.
 * @param {object|null|undefined} event
 * @param {string[]|undefined} acceptedMessageIds Absent for legacy whole-event claims.
 * @returns {string}
 */
function textForClaim(event, acceptedMessageIds) {
  if (acceptedMessageIds === undefined) return selectSpeechContent(event?.text);
  if (!Array.isArray(acceptedMessageIds)) return '';
  if (acceptedMessageIds.some((id) => typeof id !== 'string' || !id)) return '';
  if (event?.fragments != null && !Array.isArray(event.fragments)) return '';
  const accepted = new Set(acceptedMessageIds);
  const messageIds = event?.messageId ? [event.messageId] : Array.isArray(event?.messageIds) ? event.messageIds : [];
  const identities = new Set(messageIds);
  if ([...accepted].some((id) => !identities.has(id))) return '';
  // ID-less legacy events are claimed as a whole using timestamp and text.
  if (!messageIds.length && !accepted.size && !event?.fragments?.some((fragment) => fragment?.messageId)) {
    return selectSpeechContent(event?.text);
  }
  if (Array.isArray(event?.fragments)) {
    const fragments = event.fragments.filter(
      (fragment) =>
        typeof fragment?.messageId === 'string' && accepted.has(fragment.messageId) && typeof fragment.text === 'string'
    );
    if ([...accepted].some((id) => !fragments.some((fragment) => fragment.messageId === id))) return '';
    return selectSpeechContent(fragments);
  }
  // Without a fragment map, only a complete grant can safely use the original text.
  return identities.size && accepted.size === identities.size && [...identities].every((id) => accepted.has(id))
    ? selectSpeechContent(event?.text)
    : '';
}

/**
 * 根据一帧宠物状态决定要不要说话、念什么。
 *
 * @param {object} input
 * @param {{state?: string, sessionId?: string, bubble?: string, voice?: object}|null} input.current 当前状态（pet:state 帧）
 * @param {boolean} [input.enabled] 总开关（关掉时直接不说话）
 * @param {number} [input.now] 当前时间戳（毫秒），用于去抖
 * @param {number} [input.lastSpokenAt] 上一次真正开口的时间戳
 * @param {number} [input.minGapMs] 两次开口的最小间隔
 * @returns {{speak: boolean, text: string, key: string|null, state: string|null, reason?: string}}
 */
function cueForState(input) {
  if (input?.enabled === false) {
    return { speak: false, text: '', key: null, state: null, reason: 'disabled' };
  }

  const state = normalizeState(input?.current?.state);
  if (!state || state === 'idle') {
    return { speak: false, text: '', key: null, state: null, reason: 'ignored-state' };
  }
  if (!SPEAK_STATES.includes(state)) {
    // 过程状态：bubble 是「思考中…」「正在调用 bash」，念了等于报进度。
    return { speak: false, text: '', key: null, state, reason: 'process-only' };
  }

  const event = input?.current?.voice && typeof input.current.voice === 'object' ? input.current.voice : null;
  if (state === 'waiting_input' && !event) {
    return { speak: false, text: '', key: null, state, reason: 'process-only' };
  }
  const rawText = event?.text || input?.current?.bubble;
  const text = selectSpeechContent(rawText);
  const key = voiceEventIdentity(event || { sessionId: input?.current?.sessionId }, rawText);
  if (!text) {
    // done 但助手这轮没输出文字（纯工具调用），没什么可念的。
    return { speak: false, text: '', key: null, state, reason: 'no-content' };
  }
  if (input?.last && input.last.key === key) {
    return { speak: false, text: '', key, state, reason: 'duplicate' };
  }

  const minGapMs = Number.isFinite(input?.minGapMs) ? input.minGapMs : 0;
  const now = Number.isFinite(input?.now) ? input.now : 0;
  const lastSpokenAt = Number.isFinite(input?.lastSpokenAt) ? input.lastSpokenAt : 0;
  if (minGapMs > 0 && lastSpokenAt > 0 && now - lastSpokenAt < minGapMs) {
    return { speak: false, text: '', key, state, reason: 'throttled' };
  }

  return { speak: true, text, key, state, event };
}

/** 主动试听（点语音按钮打开时），与状态播报无关。 */
function previewText(enabled) {
  return enabled ? '语音已开启，助手有新回复时我会读出来。' : '语音已关闭。';
}

module.exports = {
  KNOWN_STATES,
  SPEAK_STATES,
  cleanForSpeech,
  voiceEventIdentity,
  textForClaim,
  cueForState,
  previewText,
};
