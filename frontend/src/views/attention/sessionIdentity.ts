import type { AttentionSessionRef, WorkItem } from '@/api/types';

interface SessionIdentity {
  title: string | null;
  platform: string | null;
  directory: string | null;
}

/** Only suppress identity already visible in a single-session item's overview. */
export function sessionIdentity(item: WorkItem, ref: AttentionSessionRef, kindLabel: string): SessionIdentity {
  const title = ref.title?.trim() ? ref.title : ref.session_id;
  const directory = ref.cwd || ref.project_path || '目录未知';
  if (item.session_refs.length !== 1) return { title, platform: ref.platform, directory };

  const normalizeTitle = (value: string): string => value.trim().replace(/\s+/g, ' ');
  const itemTitle = normalizeTitle(item.title);
  const prefix = new RegExp(`^${kindLabel}\\s*[:：]\\s*`);
  const repeatsTitle =
    !!ref.title?.trim() && [itemTitle, itemTitle.replace(prefix, '')].includes(normalizeTitle(ref.title));
  return {
    title: repeatsTitle ? null : title,
    platform: item.platform === ref.platform ? null : ref.platform,
    directory: item.project_path && directory === item.project_path ? null : directory,
  };
}
