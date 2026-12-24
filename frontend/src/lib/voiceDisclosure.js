export const VOICE_DISCLOSURE_KEY = 'axr-voice-disclosure-v1';

export const VOICE_DISCLOSURE_TEXT =
  '开启语音播报后，待读文本会发送到 Microsoft Edge 在线 TTS 合成。\n\n' +
  '生成的 MP3 会缓存在本机 ~/.agentxray/voice-cache，最多 20 MiB / 200 个文件，旧文件会优先淘汰；关闭语音不会自动删除缓存。浏览器回退语音是否联网取决于系统音色。';

export function hasVoiceDisclosureAcknowledgement(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(VOICE_DISCLOSURE_KEY) === 'acknowledged';
  } catch {
    return false;
  }
}

export function confirmVoiceDisclosure(
  confirmFn = typeof window === 'undefined' ? null : window.confirm,
  storage = globalThis.localStorage
) {
  if (hasVoiceDisclosureAcknowledgement(storage)) return true;
  if (typeof confirmFn !== 'function' || !confirmFn(VOICE_DISCLOSURE_TEXT)) return false;
  try {
    storage?.setItem(VOICE_DISCLOSURE_KEY, 'acknowledged');
  } catch {
    // A private browsing context may reject localStorage; the current action
    // still remains valid and the confirmation will be shown next time.
  }
  return true;
}
