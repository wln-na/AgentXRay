import type { Platform } from '@/api/types';

/** Match the full request identity while retaining the session invalidation prefix. */
export function sessionQueryKey(platform: Platform, sessionId: string, agent?: string, dir?: string) {
  return ['session', platform, sessionId, agent || '', dir || ''] as const;
}
