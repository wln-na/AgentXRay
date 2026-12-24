// 浏览器兜底音色选择（桌宠侧）。
//
// 与 frontend/src/lib/browserVoice.ts 是同一套规则的两份实现：桌宠渲染进程
// 是 classic script（CSP `script-src 'self'`，没有 import），拿不到 TS 源码，
// 所以逻辑必须在这里再写一遍。两边都靠 test/browser-voice.test.js 的同一组
// 用例校验，改规则时两个文件要一起改。
//
// 为什么要有这份：原来 speakWithBrowser() 只设 utter.lang='zh-CN'，等于把音色
// 交给系统默认——macOS 上就是 Tingting（几十年前的老拼接音色，实测比 Sandy
// 慢约 30%、谱失真 0.336 vs 0.269）。「兜底语音很僵硬」的观感主要来自这里。

((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    for (const key of Object.keys(api)) root[key] = api[key];
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  // 中文优先名单：这些都是 macOS 上较新的普通话音色，都比 Tingting 好。
  const PREFERRED_ZH = ['sandy', 'flo', 'shelley', 'eddy'];
  // 永远不选：前神经网络的系统音色，正好是系统默认会落到的那批。
  const BLOCKED = ['tingting', 'meijia'];
  // 英文优先名单。
  const PREFERRED_EN = ['samantha', 'ava', 'allison', 'karen', 'daniel', 'moira', 'alex'];
  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

  function isChineseText(text) {
    return CJK_RE.test(String(text || ''));
  }

  function normalizeLang(lang) {
    return String(lang || '')
      .replace(/_/g, '-')
      .toLowerCase();
  }

  // Chromium 报纯名字（"Sandy"）；Electron/WebKit 可能带括号后缀
  // （"Sandy (Chinese (China mainland))"）。
  function nameKey(name) {
    return String(name || '')
      .split('(')[0]
      .trim()
      .toLowerCase();
  }

  function isBlocked(voice) {
    const key = nameKey(voice.name);
    return BLOCKED.some((blocked) => key === blocked || key.startsWith(`${blocked} `));
  }

  /** 选一个浏览器音色；没有合适的就返回 null（交给系统决定）。 */
  function pickBrowserVoice(voices, text) {
    if (!voices || voices.length === 0) return null;
    const chinese = isChineseText(text);
    const wanted = chinese ? 'zh' : 'en';
    const usable = voices.filter((voice) => !isBlocked(voice));
    const sameFamily = usable.filter((voice) => normalizeLang(voice.lang).startsWith(wanted));
    if (sameFamily.length === 0) return null;

    const preferred = chinese ? PREFERRED_ZH : PREFERRED_EN;
    for (const want of preferred) {
      const hit = sameFamily.find((voice) => nameKey(voice.name) === want);
      if (hit) return hit;
      const partial = sameFamily.find((voice) => nameKey(voice.name).startsWith(want));
      if (partial) return partial;
    }

    // 名单里都没有：优先本地（离线、即时）音色。
    return sameFamily.find((voice) => voice.localService) || sameFamily[0] || null;
  }

  /** `±N%`（Edge 的语速写法）→ speechSynthesis 的倍率。 */
  function rateToMultiplier(rate) {
    const match = /^([+-]?\d{1,3})%$/.exec(String(rate || '').trim());
    if (!match) return 1;
    const pct = Number(match[1]);
    if (!Number.isFinite(pct)) return 1;
    return Math.min(2, Math.max(0.5, 1 + pct / 100));
  }

  /**
   * `±N Hz`（Edge 的语调写法）→ speechSynthesis 的倍率。
   *
   * Web Speech 的 pitch 是倍率：1 是音色本身的基调，2 是高一个八度。普通话音
   * 色基频约 200 Hz，所以 1 Hz ≈ 基调的 1/200——`-10 Hz` 是「暖一点」而不是
   * 「换个人」。
   */
  function pitchToMultiplier(pitch) {
    const match = /^([+-]?\d{1,3})Hz$/.exec(String(pitch || '').trim());
    if (!match) return 1;
    const hz = Number(match[1]);
    if (!Number.isFinite(hz)) return 1;
    return Math.min(2, Math.max(0.5, 1 + hz / 200));
  }

  return {
    PREFERRED_EN,
    PREFERRED_ZH,
    BLOCKED,
    isChineseText,
    pickBrowserVoice,
    pitchToMultiplier,
    rateToMultiplier,
  };
});
