import type { SessionMessage } from '@/api/types';

/** A reading unit preserves the original records for trace/search links. */
export interface ReaderTurn {
  key: string;
  question?: SessionMessage;
  reply?: SessionMessage;
  steps: SessionMessage[];
  messages: SessionMessage[];
  anchors?: Map<SessionMessage, string>;
  title: string;
  replyPreview: string;
  toolCount: number;
  errorCount: number;
  durationMs: number | null;
  partial: boolean;
}

export type ReaderMode = 'all' | 'conversation';

export interface ReaderSearchHit {
  messageId: string;
  turnKey: string;
  preview: string;
}
