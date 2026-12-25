import type { WorkItem } from '@/api/types';

export type TodoGroupId = 'inbox' | 'needs_action' | 'in_progress' | 'blocked' | 'completed';

export interface TodoGroup {
  id: TodoGroupId;
  label: string;
  description: string;
  items: WorkItem[];
}

const GROUPS: Array<Pick<TodoGroup, 'id' | 'label' | 'description'>> = [
  { id: 'inbox', label: '待办池', description: '低置信度、不可操作或尚未形成明确下一步的事项。' },
  { id: 'needs_action', label: '需要我处理', description: '等待输入、确认或人工判断的事项。' },
  { id: 'in_progress', label: '进行中', description: '尚未完成的事项，包含待处理任务；不表示代理此刻正在执行。' },
  { id: 'blocked', label: '已阻塞', description: '存在错误、阻塞或等待决定的事项。' },
  { id: 'completed', label: '已完成', description: '已经观察到完成状态的事项。' },
];

function groupFor(item: WorkItem): TodoGroupId {
  if (item.progress === 'completed') return 'completed';
  if (item.progress === 'blocked') return 'blocked';
  if (item.operable === false || item.confidence === 'low') return 'inbox';
  if (item.progress === 'waiting_user' || item.kind === 'attention_conflict') return 'needs_action';
  return 'in_progress';
}

function activityTime(item: WorkItem): number {
  const value = item.last_activity ? Date.parse(item.last_activity) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

function sortItems(items: WorkItem[]): WorkItem[] {
  return [...items].sort((left, right) => {
    if (right.priority_score !== left.priority_score) return right.priority_score - left.priority_score;
    if (activityTime(right) !== activityTime(left)) return activityTime(right) - activityTime(left);
    return left.work_item_id.localeCompare(right.work_item_id);
  });
}

export function groupTodoItems(items: WorkItem[], includeEmpty = false): TodoGroup[] {
  const grouped = new Map<TodoGroupId, WorkItem[]>();
  for (const item of items) {
    const id = groupFor(item);
    let bucket = grouped.get(id);
    if (!bucket) {
      bucket = [];
      grouped.set(id, bucket);
    }
    bucket.push(item);
  }
  return GROUPS.flatMap((group) => {
    const groupItems = grouped.get(group.id);
    if (!groupItems?.length && !includeEmpty) return [];
    return [{ ...group, items: sortItems(groupItems || []) }];
  });
}
