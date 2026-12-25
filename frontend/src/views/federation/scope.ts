import { useEffect } from 'react';
import { create } from 'zustand';
import type { FederationItem, FederationScope, FederationSearchItem } from '@/api/federation';
import type { Platform } from '@/api/types';
import { useAppStore } from '@/store';
import { normalizeSources, targetOf } from './model';

export type SessionItem = FederationItem | FederationSearchItem;
let selectingBrowserItem = false;

interface SessionBrowserState {
  scope: FederationScope;
  selected: SessionItem | null;
  setScope: (patch: Partial<FederationScope>) => void;
  select: (item: SessionItem) => void;
}

// A fresh visit always starts on this machine. Old mode preferences must not
// silently switch the user to remote servers after they have been configured.
export const useSessionBrowser = create<SessionBrowserState>((set) => ({
  scope: { source: 'local', platform: useAppStore.getState().platform, project: '', q: '' },
  selected: null,
  setScope: (patch) => {
    const next = { ...useSessionBrowser.getState().scope, ...patch };
    next.source = normalizeSources(next.source.split(','));
    set({ scope: next, selected: null });
    if (isNativeLocalScope(next)) useAppStore.getState().setPlatform(next.platform as Platform);
  },
  select: (item) => {
    const target = targetOf(item);
    if (target.sourceId === 'local') {
      selectingBrowserItem = true;
      try {
        const state = useAppStore.getState();
        state.setPlatform(target.platform as Platform);
        if (useAppStore.getState().selectedAgent !== target.agent) state.setSelectedAgent(target.agent);
        state.setSelectedSessionId(target.sessionId);
      } finally {
        selectingBrowserItem = false;
      }
    }
    set({ selected: item });
  },
}));

export function isNativeLocalScope(scope: FederationScope): boolean {
  return scope.source === 'local' && scope.platform !== 'all';
}

/** Local search, Attention and analysis links remain explicit local navigation. */
export function useLocalSelectionBridge(): void {
  useEffect(
    () =>
      useAppStore.subscribe((next, previous) => {
        if (selectingBrowserItem || !next.selectedSessionId) return;
        const changed =
          next.selectedSessionId !== previous.selectedSessionId ||
          next.platform !== previous.platform ||
          next.selectedAgent !== previous.selectedAgent ||
          next.pendingScrollMsgId !== previous.pendingScrollMsgId ||
          next.selectedWorkItemId !== previous.selectedWorkItemId;
        if (!changed) return;
        const browser = useSessionBrowser.getState();
        if (isNativeLocalScope(browser.scope) && browser.scope.platform === next.platform) return;
        browser.setScope({ source: 'local', platform: next.platform, project: '', q: '' });
      }),
    []
  );
}
