import { ApiError } from '@/api/client';
import type { AttentionIntervention } from '@/api/types';

export interface InterventionProgressEntry {
  handoffId: string;
  intervention?: AttentionIntervention;
}

export interface InterventionProgressGroup<T extends InterventionProgressEntry> {
  entries: T[];
  current: T;
}

/** Group display cards without discarding the individual send records. */
export function groupInterventionProgress<T extends InterventionProgressEntry>(
  entries: T[]
): InterventionProgressGroup<T>[] {
  const groups = new Map<string, InterventionProgressGroup<T>>();
  for (const entry of entries) {
    const record = entry.intervention;
    const question = record?.user_request?.replace(/\r\n?/g, '\n').trim();
    const key =
      record && question
        ? JSON.stringify([
            'question',
            record.platform,
            record.agent || null,
            record.session_id,
            record.cwd || null,
            record.project_path || null,
            question,
          ])
        : JSON.stringify(['record', entry.handoffId]);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { entries: [entry], current: entry });
      continue;
    }
    group.entries.push(entry);
    // A later status refresh of an older send must not replace the latest send.
    const sentAt = Date.parse(record?.created_at || '') || 0;
    const currentSentAt = Date.parse(group.current.intervention?.created_at || '') || 0;
    if (sentAt > currentSentAt) group.current = entry;
  }
  return [...groups.values()];
}

export function normalizeInterventionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  return [...new Set(ids)].slice(0, 20);
}

export function isMissingIntervention(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'target_not_found';
}
