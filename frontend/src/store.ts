import { create } from 'zustand';
import type { DirSettings, VoiceFallbackPolicy, VoiceSettings } from '@/api/client';
import { saveVoiceSettings } from '@/api/client';
import type { Platform } from '@/api/types';
import { PLATFORMS } from '@/api/types';
import { DEMO } from '@/demo/flag';
import { DEFAULT_SESSION_SCOPE, type SessionScope } from '@/views/sessions/navigationScope';

// Settings persist to the SAME localStorage key/shape as the legacy app
// (public/js/app.js SETTINGS_KEY) so both UIs share settings:
//   { openclawDir, codexDir, claudeCodeDir, hermesDir, ompDir, platform }
export const SETTINGS_KEY = 'agent-xray-settings';

// Legacy per-view flags, reused as-is ('1'/'0' strings, default true when absent).
export const SUMMARY_COLLAPSED_KEY = 'axr-summary-collapsed';

// Voice playback preferences. Off by default: audio that starts on its own is
// the kind of surprise a local log viewer should never spring on someone.
export const VOICE_ENABLED_KEY = 'axr-voice-enabled';
export const VOICE_AUTO_KEY = 'axr-voice-auto';
export const VOICE_NAME_KEY = 'axr-voice-name';
export const VOICE_RATE_KEY = 'axr-voice-rate';
export const VOICE_PITCH_KEY = 'axr-voice-pitch';
export const VOICE_FALLBACK_POLICY_KEY = 'axr-voice-fallback-policy';
export const DEFAULT_VOICE_NAME = 'zh-CN-XiaoxiaoNeural';
export const DEFAULT_VOICE_RATE = '+0%';
export const DEFAULT_VOICE_PITCH = '+0Hz';

let voiceSettingsRevision = 0;
let voiceSettingsSavesInFlight = 0;
let voiceSettingsWriteQueue: Promise<void> = Promise.resolve();

// A read started during a write cannot represent the latest local settings.
export function getVoiceSettingsSyncRevision(): number | null {
  return voiceSettingsSavesInFlight === 0 ? voiceSettingsRevision : null;
}

function persistVoiceSettings(patch: Parameters<typeof saveVoiceSettings>[0]): void {
  // Count queued writes too: polls must wait for the user's latest selection.
  voiceSettingsSavesInFlight += 1;
  const settled = () => {
    voiceSettingsSavesInFlight -= 1;
    // Invalidate reads issued before completion, including failed saves. A
    // later poll may reconcile with the server again once all saves settle.
    voiceSettingsRevision += 1;
  };
  const failed = (message: string) => {
    settled();
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent('agentxray:voice-notice', {
          detail: { kind: 'settings-failed', message },
        })
      );
    }
  };
  // Preserve selection order at the server, even if an earlier request is slow.
  const save = () => saveVoiceSettings(patch);
  voiceSettingsWriteQueue = voiceSettingsWriteQueue.then(save, save).then(
    (settings) => {
      if (patch.fallbackPolicy !== undefined && settings?.fallbackPolicy !== patch.fallbackPolicy) {
        failed('服务未确认语音策略已保存，请重启服务后重试。');
      } else settled();
    },
    () => failed('语音设置保存失败，桌宠和重启后可能仍使用原设置。请重试。')
  );
}

export function loadStoredString(key: string, fallback: string): string {
  try {
    const raw = localStorage.getItem(key);
    return raw === null || raw === '' ? fallback : raw;
  } catch {
    return fallback;
  }
}

export function saveStoredString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode etc. — non-fatal */
  }
}

export function loadStoredFlag(key: string, fallback = true): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw !== '0';
  } catch {
    return fallback;
  }
}

export function saveStoredFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* private mode etc. — non-fatal */
  }
}

export const EMPTY_SETTINGS: DirSettings = {
  openclawDir: '',
  codexDir: '',
  claudeCodeDir: '',
  claudeDesktopDir: '',
  hermesDir: '',
  ompDir: '',
  dshDir: '',
  geminiDir: '',
  cursorDir: '',
  doubaoDir: '',
  workbuddyDir: '',
  traeDir: '',
  copilotDir: '',
};

export function dirForPlatform(settings: DirSettings, platform: Platform): string {
  switch (platform) {
    case 'openclaw':
      return settings.openclawDir;
    case 'codex':
      return settings.codexDir;
    case 'claude-code':
      return settings.claudeCodeDir;
    case 'claude-desktop':
      return settings.claudeDesktopDir;
    case 'hermes':
      return settings.hermesDir;
    case 'omp':
      return settings.ompDir;
    case 'dsh':
      return settings.dshDir;
    case 'gemini':
      return settings.geminiDir;
    case 'cursor':
      return settings.cursorDir;
    case 'doubao':
      return settings.doubaoDir;
    case 'workbuddy':
      return settings.workbuddyDir;
    case 'trae':
      return settings.traeDir;
    case 'copilot':
      return settings.copilotDir;
  }
}

function loadPersisted(): { settings: DirSettings; platform: Platform; hasStoredPlatform: boolean } {
  // Demo build ships claude-code/codex fixtures only — land on a populated tab.
  const defaultPlatform: Platform = DEMO ? 'claude-code' : 'openclaw';
  const result: { settings: DirSettings; platform: Platform; hasStoredPlatform: boolean } = {
    settings: { ...EMPTY_SETTINGS },
    platform: defaultPlatform,
    hasStoredPlatform: false,
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      result.settings.openclawDir = typeof parsed.openclawDir === 'string' ? parsed.openclawDir : '';
      result.settings.codexDir = typeof parsed.codexDir === 'string' ? parsed.codexDir : '';
      result.settings.claudeCodeDir = typeof parsed.claudeCodeDir === 'string' ? parsed.claudeCodeDir : '';
      result.settings.claudeDesktopDir = typeof parsed.claudeDesktopDir === 'string' ? parsed.claudeDesktopDir : '';
      result.settings.hermesDir = typeof parsed.hermesDir === 'string' ? parsed.hermesDir : '';
      result.settings.ompDir = typeof parsed.ompDir === 'string' ? parsed.ompDir : '';
      result.settings.dshDir = typeof parsed.dshDir === 'string' ? parsed.dshDir : '';
      result.settings.geminiDir = typeof parsed.geminiDir === 'string' ? parsed.geminiDir : '';
      result.settings.cursorDir = typeof parsed.cursorDir === 'string' ? parsed.cursorDir : '';
      result.settings.doubaoDir = typeof parsed.doubaoDir === 'string' ? parsed.doubaoDir : '';
      result.settings.workbuddyDir = typeof parsed.workbuddyDir === 'string' ? parsed.workbuddyDir : '';
      result.settings.traeDir = typeof parsed.traeDir === 'string' ? parsed.traeDir : '';
      result.settings.copilotDir = typeof parsed.copilotDir === 'string' ? parsed.copilotDir : '';
      if (PLATFORMS.includes(parsed.platform as Platform)) {
        result.platform = parsed.platform as Platform;
        result.hasStoredPlatform = true;
      }
    }
  } catch {
    /* corrupted storage — fall back to defaults */
  }
  return result;
}

function persist(settings: DirSettings, platform: Platform): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, platform }));
  } catch {
    /* non-fatal */
  }
}

export type MainView =
  | 'sessions'
  | 'action'
  | 'analysis'
  | 'prompt'
  | 'attention'
  | 'triage'
  | 'insights'
  | 'usage'
  | 'prompts'
  | 'library'
  | 'frameworks';
export type InsightsScope = 'global' | 'session';
export type ActionTab = 'attention' | 'triage' | 'interventions';
export type AnalysisTab = 'insights' | 'usage';
export type PromptTab = 'discover' | 'analysis' | 'installed';
export type SessionView = 'messages' | 'trace';
export type Theme = 'light' | 'dark';

export const THEME_KEY = 'agent-xray-theme';

export function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* ignore */
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore */
  }
}

/** Prefill payload for the library create/edit form (LibraryFormDialog, views/library/). */
export interface LibraryFormPrefill {
  name?: string;
  description?: string;
  tags?: string[];
  content?: string;
  source?: string;
  /** Fired once after a successful non-edit save (legacy libraryFormOnSaved). */
  onSaved?: () => void;
}

export interface LibraryFormState {
  open: boolean;
  /** Original name when editing an existing prompt; null = create. */
  editingName: string | null;
  prefill: LibraryFormPrefill | null;
  /** Bumped on every open — invalidates in-flight suggest-name responses (legacy seq). */
  openSeq: number;
}

interface AppState {
  platform: Platform;
  /** true when the persisted settings carried an explicit platform (skip auto-pick on boot) */
  hasStoredPlatform: boolean;
  selectedAgent: string; // openclaw only
  selectedSessionId: string;
  /** Work Item opened from the todo board; its detail is shown in the session Tasks tab. */
  selectedWorkItemId: string | null;
  includeArchived: boolean;
  settings: DirSettings;
  view: MainView;
  actionTab: ActionTab;
  analysisTab: AnalysisTab;
  promptTab: PromptTab;
  /** Retains the legacy reference target so App can open its Help dialog. */
  legacyView: Exclude<MainView, 'sessions' | 'action' | 'analysis' | 'prompt'> | null;
  /** null = not entered 分析 yet; auto-picked on first entry, then sticky */
  insightsScope: InsightsScope | null;
  sessionView: SessionView;
  /** Child-agent transcript being viewed (omp/claude-code spawned subagent name), null = parent session. */
  viewingChildAgent: string | null;
  /** Library create/edit form dialog — opened cross-view via openLibraryForm (⭐收藏 / 入库). */
  libraryForm: LibraryFormState;
  /** One-shot cross-view jump target: SessionsView consumes it (expand pagination, clear filter, flash). */
  pendingScrollMsgId: string | null;
  /** Sidebar toggles (sessions view): 5s list polling + SSE tail / scroll-to-top on new messages. */
  autoRefresh: boolean;
  autoScroll: boolean;
  /** Message list order: newest-first (default) or oldest-first (chat style). */
  msgOrder: 'newest-first' | 'oldest-first';
  theme: Theme;
  /** 语音播报总开关（关掉时不出现喇叭按钮，也不自动朗读）。 */
  voiceEnabled: boolean;
  /** 自动朗读新到的助手回复（仅在 voiceEnabled 时生效）。 */
  voiceAuto: boolean;
  /** Edge 神经网络音色 id；系统降级音色由设备决定。 */
  voiceName: string;
  /** 语速，`±N%` 形状，服务端与浏览器共用。 */
  voiceRate: string;
  /**
   * 语调，`±N Hz` 形状。Edge 的 SSML 直接吃 Hz，浏览器的
   * speechSynthesis 只认倍率，换算在 lib/browserVoice.ts 里。
   */
  voicePitch: string;
  voiceFallbackPolicy: VoiceFallbackPolicy;
  /**
   * 导航栏搜索词（PlatformBar 的 SessionSearch 写入，SessionList 消费）。
   * 放在 store 里是因为搜索框和会话列表现在是两个兄弟组件。
   */
  sessionScope: SessionScope;
  setSessionProject: (project: string) => void;
  updateSessionScope: (scope: Partial<SessionScope>) => void;
  searchTerm: string;
  /** 全文命中的会话 id（搜索下拉里的「只看命中」）；null = 不按全文命中筛选。 */
  searchMatchedIds: string[] | null;

  setPlatform: (platform: Platform) => void;
  setSelectedAgent: (agent: string) => void;
  setSelectedSessionId: (id: string) => void;
  setSelectedWorkItemId: (id: string | null) => void;
  setIncludeArchived: (value: boolean) => void;
  saveSettings: (settings: DirSettings) => void;
  setView: (view: MainView) => void;
  setActionTab: (tab: ActionTab) => void;
  setAnalysisTab: (tab: AnalysisTab) => void;
  setPromptTab: (tab: PromptTab) => void;
  setInsightsScope: (scope: InsightsScope) => void;
  setSessionView: (view: SessionView) => void;
  setViewingChildAgent: (name: string | null) => void;
  openLibraryForm: (prefill?: LibraryFormPrefill | null, isEdit?: boolean) => void;
  closeLibraryForm: () => void;
  /** Cross-view jump-to-message: lands on 会话 view, messages sub-view; SessionsView scrolls + clears. */
  requestScrollToMessage: (id: string) => void;
  clearPendingScrollMsgId: () => void;
  setAutoRefresh: (value: boolean) => void;
  setAutoScroll: (value: boolean) => void;
  setMsgOrder: (value: 'newest-first' | 'oldest-first') => void;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  setVoiceEnabled: (value: boolean) => void;
  setVoiceAuto: (value: boolean) => void;
  setVoiceName: (value: string) => void;
  setVoiceRate: (value: string) => void;
  setVoicePitch: (value: string) => void;
  setVoiceFallbackPolicy: (value: VoiceFallbackPolicy) => void;
  /** Adopt the server copy of the voice flags (see hydrateVoiceSettings below). */
  hydrateVoiceSettings: (settings: VoiceSettings) => void;
  /** Sets the nav-bar search term and drops any previous full-text hit constraint. */
  setSearchTerm: (term: string) => void;
  /** Constrains the session list to these ids; null = no full-text constraint. */
  setSearchMatchedIds: (ids: string[] | null) => void;
  /** Clears both term and full-text hits (Escape / × / platform switch). */
  clearSearch: () => void;
}

const initial = loadPersisted();

export const useAppStore = create<AppState>((set, get) => ({
  platform: initial.platform,
  hasStoredPlatform: initial.hasStoredPlatform,
  selectedAgent: '',
  selectedSessionId: '',
  selectedWorkItemId: null,
  includeArchived: false,
  settings: initial.settings,
  view: 'sessions',
  actionTab: 'attention',
  analysisTab: 'insights',
  promptTab: 'discover',
  legacyView: null,
  insightsScope: null,
  sessionView: 'messages',
  viewingChildAgent: null,
  libraryForm: { open: false, editingName: null, prefill: null, openSeq: 0 },
  pendingScrollMsgId: null,
  autoRefresh: true,
  autoScroll: false,
  msgOrder: 'oldest-first',
  theme: loadTheme(),
  voiceEnabled: loadStoredFlag(VOICE_ENABLED_KEY, false),
  voiceAuto: loadStoredFlag(VOICE_AUTO_KEY, false),
  voiceName: loadStoredString(VOICE_NAME_KEY, DEFAULT_VOICE_NAME),
  voiceRate: loadStoredString(VOICE_RATE_KEY, DEFAULT_VOICE_RATE),
  voicePitch: loadStoredString(VOICE_PITCH_KEY, DEFAULT_VOICE_PITCH),
  voiceFallbackPolicy:
    loadStoredString(VOICE_FALLBACK_POLICY_KEY, 'edge-only') === 'allow-browser' ? 'allow-browser' : 'edge-only',
  sessionScope: { ...DEFAULT_SESSION_SCOPE },
  setSessionProject: (project) =>
    set({
      sessionScope: { ...DEFAULT_SESSION_SCOPE, project },
      selectedSessionId: '',
      viewingChildAgent: null,
      searchTerm: '',
      searchMatchedIds: null,
    }),
  updateSessionScope: (scope) =>
    set((state) => ({ sessionScope: { ...state.sessionScope, ...scope }, searchMatchedIds: null })),
  searchTerm: '',
  searchMatchedIds: null,

  setPlatform: (platform) => {
    if (platform === get().platform) return;
    persist(get().settings, platform);
    // Mirrors legacy platform switch: clear agent/session selection + search.
    set({
      platform,
      sessionScope: { ...DEFAULT_SESSION_SCOPE },
      hasStoredPlatform: true,
      selectedAgent: '',
      selectedSessionId: '',
      selectedWorkItemId: null,
      sessionView: 'messages',
      viewingChildAgent: null,
      searchTerm: '',
      searchMatchedIds: null,
    });
  },
  setSelectedAgent: (agent) =>
    set({
      selectedAgent: agent,
      selectedSessionId: '',
      selectedWorkItemId: null,
      viewingChildAgent: null,
      sessionScope: { ...DEFAULT_SESSION_SCOPE },
      searchTerm: '',
      searchMatchedIds: null,
    }),
  setSelectedSessionId: (id) => set({ selectedSessionId: id, selectedWorkItemId: null, viewingChildAgent: null }),
  setSelectedWorkItemId: (id) => set({ selectedWorkItemId: id }),
  setIncludeArchived: (value) => set({ includeArchived: value }),
  saveSettings: (settings) => {
    persist(settings, get().platform);
    set({ settings });
  },
  setView: (view) => {
    if (view === 'attention' || view === 'triage') {
      return set({ view: 'action', actionTab: view, legacyView: view, selectedWorkItemId: null });
    }
    if (view === 'insights' || view === 'usage') {
      return set({ view: 'analysis', analysisTab: view, legacyView: view, selectedWorkItemId: null });
    }
    if (view === 'prompts' || view === 'library') {
      return set({
        view: 'prompt',
        promptTab: view === 'prompts' ? 'discover' : 'installed',
        legacyView: view,
        selectedWorkItemId: null,
      });
    }
    if (view === 'frameworks') return set({ view: 'sessions', legacyView: view, selectedWorkItemId: null });
    return set({ view, legacyView: null, ...(view === 'sessions' ? {} : { selectedWorkItemId: null }) });
  },
  setActionTab: (tab) => set({ view: 'action', actionTab: tab, legacyView: null, selectedWorkItemId: null }),
  setAnalysisTab: (tab) => set({ view: 'analysis', analysisTab: tab, legacyView: null, selectedWorkItemId: null }),
  setPromptTab: (tab) => set({ view: 'prompt', promptTab: tab, legacyView: null, selectedWorkItemId: null }),
  setInsightsScope: (scope) => set({ insightsScope: scope }),
  setSessionView: (view) => set({ sessionView: view }),
  // Opening a child transcript lands on messages (legacy viewChildAgent forces sessionView='messages')
  setViewingChildAgent: (name) =>
    set(name ? { viewingChildAgent: name, sessionView: 'messages' } : { viewingChildAgent: null }),
  openLibraryForm: (prefill = null, isEdit = false) =>
    set((s) => ({
      libraryForm: {
        open: true,
        editingName: isEdit && prefill?.name ? prefill.name : null,
        prefill,
        openSeq: s.libraryForm.openSeq + 1,
      },
    })),
  closeLibraryForm: () => set((s) => ({ libraryForm: { ...s.libraryForm, open: false } })),
  requestScrollToMessage: (id) => set({ view: 'sessions', sessionView: 'messages', pendingScrollMsgId: id }),
  clearPendingScrollMsgId: () => set({ pendingScrollMsgId: null }),
  setAutoRefresh: (value) => set({ autoRefresh: value }),
  setAutoScroll: (value) => set({ autoScroll: value }),
  setMsgOrder: (value) => set({ msgOrder: value }),
  toggleTheme: () => {
    const next = get().theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    set({ theme: next });
  },
  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },
  setVoiceEnabled: (value) => {
    voiceSettingsRevision += 1;
    saveStoredFlag(VOICE_ENABLED_KEY, value);
    set(value ? { voiceEnabled: true } : { voiceEnabled: false, voiceAuto: false });
    if (!value) {
      // Turning the switch off must also stop whatever is mid-sentence.
      saveStoredFlag(VOICE_AUTO_KEY, false);
      void import('@/lib/voice').then((mod) => {
        if (typeof mod.clearQueuedMessages === 'function') mod.clearQueuedMessages();
        mod.stopSpeaking();
      });
    }
    // The desktop pet has no access to this origin's localStorage, so the
    // switch has to land server-side for the two surfaces to agree.
    persistVoiceSettings(value ? { enabled: true } : { enabled: false, auto: false });
  },
  setVoiceAuto: (value) => {
    voiceSettingsRevision += 1;
    saveStoredFlag(VOICE_AUTO_KEY, value);
    // Auto-speak implies the feature is on; keep the two flags consistent so
    // the button in the top bar never disagrees with what actually happens.
    if (value) saveStoredFlag(VOICE_ENABLED_KEY, true);
    set(value ? { voiceAuto: true, voiceEnabled: true } : { voiceAuto: false });
    if (!value) {
      void import('@/lib/voice').then((mod) => {
        if (typeof mod.clearQueuedMessages === 'function') mod.clearQueuedMessages();
      });
    }
    persistVoiceSettings(value ? { enabled: true, auto: true } : { auto: false });
  },
  setVoiceName: (value) => {
    voiceSettingsRevision += 1;
    saveStoredString(VOICE_NAME_KEY, value);
    set({ voiceName: value });
    persistVoiceSettings({ name: value });
  },
  setVoiceRate: (value) => {
    voiceSettingsRevision += 1;
    saveStoredString(VOICE_RATE_KEY, value);
    set({ voiceRate: value });
    persistVoiceSettings({ rate: value });
  },
  setVoicePitch: (value) => {
    voiceSettingsRevision += 1;
    saveStoredString(VOICE_PITCH_KEY, value);
    set({ voicePitch: value });
    persistVoiceSettings({ pitch: value });
  },
  setVoiceFallbackPolicy: (value) => {
    const policy = value === 'allow-browser' ? 'allow-browser' : 'edge-only';
    voiceSettingsRevision += 1;
    saveStoredString(VOICE_FALLBACK_POLICY_KEY, policy);
    set({ voiceFallbackPolicy: policy });
    persistVoiceSettings({ fallbackPolicy: policy });
  },
  /**
   * Adopt the server copy of the voice flags. localStorage boots the UI
   * instantly (and still works while the server is unreachable); this
   * reconciles it with the value the pet sees, so flipping the switch in the
   * pet is reflected here without a reload.
   */
  hydrateVoiceSettings: (settings) => {
    const enabled = settings.enabled === true;
    const auto = enabled && settings.auto === true;
    const name = settings.name || get().voiceName;
    const rate = settings.rate || get().voiceRate;
    const pitch = settings.pitch || get().voicePitch;
    const fallbackPolicy = settings.fallbackPolicy === 'allow-browser' ? 'allow-browser' : 'edge-only';
    saveStoredFlag(VOICE_ENABLED_KEY, enabled);
    saveStoredFlag(VOICE_AUTO_KEY, auto);
    saveStoredString(VOICE_NAME_KEY, name);
    saveStoredString(VOICE_RATE_KEY, rate);
    saveStoredString(VOICE_PITCH_KEY, pitch);
    saveStoredString(VOICE_FALLBACK_POLICY_KEY, fallbackPolicy);
    const current = get();
    const disabling = (current.voiceEnabled && !enabled) || (current.voiceAuto && !auto);
    if (disabling) {
      void import('@/lib/voice').then((mod) => {
        mod.clearQueuedMessages?.();
        mod.stopSpeaking?.();
      });
    }
    if (
      current.voiceEnabled === enabled &&
      current.voiceAuto === auto &&
      current.voiceName === name &&
      current.voiceRate === rate &&
      current.voicePitch === pitch &&
      current.voiceFallbackPolicy === fallbackPolicy
    ) {
      return;
    }
    set({
      voiceEnabled: enabled,
      voiceAuto: auto,
      voiceName: name,
      voiceRate: rate,
      voicePitch: pitch,
      voiceFallbackPolicy: fallbackPolicy,
    });
  },
  setSearchTerm: (term) => set({ searchTerm: term, searchMatchedIds: null }),
  setSearchMatchedIds: (ids) => set({ searchMatchedIds: ids }),
  clearSearch: () => set({ searchTerm: '', searchMatchedIds: null }),
}));

/**
 * The four store fields every session-scoped query/SSE hook selects. One
 * definition site keeps the selector tuples identical (and therefore the
 * re-render behavior identical) across queries.ts, useSessionSse.ts and
 * trace/childAgents.ts.
 */
export function useSessionViewSelectors() {
  const platform = useAppStore((s) => s.platform);
  const sessionId = useAppStore((s) => s.selectedSessionId);
  const agent = useAppStore((s) => s.selectedAgent);
  const settings = useAppStore((s) => s.settings);
  return { platform, sessionId, agent, settings };
}
