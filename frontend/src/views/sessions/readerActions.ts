import type { SessionMessage } from '@/api/types';
import { getTextContent, parseTimestampMs, toolMeta } from '@/lib/pure';
import { isReaderToolCall, readerSnippet } from './readerTurns';

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      return fields(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Fields) : {};
}

const sensitiveKey =
  /(?:password|passwd|authorization|cookie|api[-_]?key|access[-_]?key|secret|token|private[-_]?key)$/i;

export function redact(text: string): string {
  return text
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, '~')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[已隐藏]@')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[已隐藏]')
    .replace(/\bBearer\s+[^\s"']+|\b(?:sk-|ghp_|github_pat_)[\w-]{8,}/gi, '[已隐藏]')
    .replace(
      /((?:password|passwd|authorization|cookie|api[-_]?key|access[-_]?key|secret|token)["']?\s*[:=]\s*|--(?:token|password|api-key)\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      '$1[已隐藏]'
    );
}

/** Only copy expanded evidence. Keep record identities intact for existing DOM aliases. */
export function safeEvidence(message: SessionMessage): SessionMessage {
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sensitiveKey.test(k) ? '[已隐藏]' : clean(v)]));
  };
  return {
    ...message,
    content: clean(message.content) as SessionMessage['content'],
    details: clean(message.details) as SessionMessage['details'],
    reasoning: message.reasoning ? redact(message.reasoning) : message.reasoning,
  };
}

function short(value: unknown): string {
  return typeof value === 'string' ? readerSnippet(redact(value.slice(0, 512)), 72) : '';
}

function commandLabel(raw: unknown): string {
  const command = Array.isArray(raw) ? (/^-\w*c$/.test(raw[1]) ? raw[2] : raw.join(' ')) : raw;
  if (typeof command !== 'string' || /[;&|`\n<>]/.test(command)) return '';
  const cmd = command.trim();
  if (/^git status(?:\s|$)/.test(cmd)) return '检查 Git 工作区状态';
  if (/^git log(?:\s|$)/.test(cmd)) {
    const count = cmd.match(/\s(?:-n\s*|-|--max-count=)(\d+)\b/)?.[1];
    return count ? `查询最近 ${count} 条 Git 提交` : '查询 Git 提交记录';
  }
  if (/^git diff(?:\s|$)/.test(cmd)) return '查看代码差异';
  if (/^(?:(?:npm|pnpm|yarn) (?:run )?test|node --test|pytest)(?:\s|$)/.test(cmd)) return '运行项目测试';
  if (/^(?:npm|pnpm|yarn) (?:run )?build(?:\s|$)/.test(cmd)) return '构建项目';
  if (/^botmux send(?:\s|$)/.test(cmd)) return '发送 Botmux 消息';
  return '';
}

interface Action {
  id: string;
  label: string;
  description: string;
  category: string;
  status: string;
  durationMs: number | null;
  summary: string;
}

export interface ReaderActionRow {
  calls: Action[];
  results: Action[];
  task: string;
  progress: string;
}

// DSH / DeepSeek Harness tool surface. Its tools carry no per-call
// `description` (unlike Claude's Bash), so the labels come from the args
// themselves: the objective, the task title being updated, the peer agent —
// whatever field names what the call is actually for.
const dshAction = (name: string, input: Fields): string => {
  const n = name.toLowerCase();
  const objective = short(typeof input.objective === 'string' ? input.objective : '');
  const description = short(typeof input.description === 'string' ? input.description : '');
  if (/^timeline_tasks$|^task_batch$/.test(n)) {
    const tasks = Array.isArray(input.tasks) ? input.tasks : [];
    const active = tasks.find((entry) => entry?.status === 'active');
    const title = short(active?.title ?? tasks[0]?.title);
    if (tasks.some((entry) => entry?.status === 'done' || entry?.status === 'completed')) return '标记任务完成';
    return title ? `更新任务计划 · ${title}` : '更新任务计划';
  }
  if (/^subagent_fork$|^subagent$|^agent_spawn$/.test(n))
    return description ? `启动子代理 · ${description}` : '启动子代理';
  if (/^send_message$/.test(n)) {
    const peer = typeof input.agent === 'string' ? short(input.agent) : '';
    return peer ? `发送协作消息 → ${peer}` : '发送协作消息';
  }
  if (/^create_goal$|^update_goal$/.test(n)) {
    const action = typeof input.action === 'string' ? input.action : '';
    if (/^complete$/i.test(action)) return '标记目标完成';
    if (/^blocked$/i.test(action)) return '标记目标受阻';
    if (/^pause$/i.test(action)) return '暂停目标';
    if (/^resume$/i.test(action)) return '恢复目标';
    return objective ? `设定目标 · ${objective}` : '更新目标';
  }
  if (/^skill$/.test(n)) {
    const skill = typeof input.name === 'string' ? short(input.name) : '';
    return skill ? `加载技能 · ${skill}` : '加载技能';
  }
  if (/^timeline_pull$/.test(n)) return '查看任务进展';
  if (/^timeline_read$/.test(n)) return '读取任务树';
  if (/^timeline_tree$|^timeline_tree/.test(n)) {
    const action = typeof input.action === 'string' ? input.action : '';
    const title = short(typeof input.title === 'string' ? input.title : '');
    if (action === 'select') return title ? `切换任务树 · ${title}` : '切换任务树';
    return title ? `新建任务树 · ${title}` : '新建任务树';
  }
  if (/^job_output$/.test(n)) return '读取后台任务输出';
  if (/^job_kill$/.test(n)) return '终止后台任务';
  if (/^list_agents$/.test(n)) return '查看协作代理';
  if (/^present$/.test(n)) {
    const files = Array.isArray(input.files) ? input.files : [];
    const first = short(files[0]?.path?.split(/[\\/]/).pop());
    const more = files.length > 1 ? ` 等 ${files.length} 个文件` : '';
    return first ? `交付文件 · ${first}${more}` : '交付文件';
  }
  if (/^read_image$/.test(n)) {
    const file = short(typeof input.file_path === 'string' ? input.file_path.split(/[\\/]/).pop() : '');
    return file ? `查看图片 · ${file}` : '查看图片';
  }
  if (/^ask_user_question$/.test(n)) return '向用户提问';
  if (/^wait_agent$/.test(n)) return '等待协作代理';
  return '';
};

function describe(name: string, input: Fields): Pick<Action, 'label' | 'category' | 'description'> {
  const description = typeof input.description === 'string' ? redact(input.description).trim() : '';
  const category = toolMeta(name).label;
  const path = input.file_path ?? input.path ?? input.filePath;
  const file = typeof path === 'string' ? short(path.split(/[\\/]/).pop()) : '';
  let label = '';
  if (/^(TodoWrite|TaskCreate|TaskUpdate|update_plan)$/i.test(name)) label = '更新任务计划';
  else {
    const dsh = dshAction(name, input);
    if (dsh) label = dsh;
  }
  if (!label && category === '执行命令') label = commandLabel(input.command ?? input.cmd);
  else if (category === '读取文件' && file) label = `读取 ${file}`;
  else if (category === '编辑文件' && file) label = `${/write/i.test(name) ? '写入' : '修改'} ${file}`;
  else if (/^glob$/i.test(name)) label = '查找文件';
  else if (/^grep$/i.test(name)) label = '搜索文件内容';
  else if (/^webfetch$/i.test(name)) label = '读取网页内容';
  if (/\p{Script=Han}/u.test(description) && !label) label = short(description);
  return {
    label: label || short(description) || (category === name ? `调用 ${short(name)}` : category),
    category,
    description,
  };
}

function outcome(message: SessionMessage, text: string, meta: Fields, isError: boolean, start?: number | null) {
  const end = parseTimestampMs(message.timestamp);
  const elapsed = start != null && end != null && end >= start ? end - start : null;
  const duration = meta.durationMs;
  const durationMs = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : elapsed;
  const exit = typeof meta.exitCode === 'number' ? meta.exitCode : null;
  let failed = isError || !!exit || ['error', 'failed'].includes(String(meta.status));
  const summary: string[] = [];
  // Only parse complete test summaries. A captured excerpt is not a count of all tests.
  if (text.length < 64000 && !meta.truncated && !message.truncated && !/truncated|截断|persisted-output/i.test(text)) {
    const line = text.match(/^Tests:\s*([\d ,a-z]+)$/im)?.[1];
    const passed = line?.match(/(\d+) passed/i)?.[1] ?? text.match(/^# pass (\d+)$/m)?.[1];
    const failures = line?.match(/(\d+) failed/i)?.[1] ?? text.match(/^# fail (\d+)$/m)?.[1];
    if (passed != null && failures != null) {
      summary.push(`${passed} 通过，${failures} 失败`);
      if (Number(failures)) failed = true;
    }
  }
  if (exit !== null) summary.push(`退出码 ${exit}`);
  return {
    status: failed ? '失败' : exit === 0 || meta.status === 'success' ? '成功' : '已返回',
    durationMs,
    summary: summary.join(' · '),
  };
}

/** One row per source record, with a shared action for a uniquely identified call/result pair. */
export function buildReaderActions(messages: SessionMessage[]): ReaderActionRow[] {
  const pending = new Map<string, { action: Action; start: number | null; tests: boolean } | null>();
  return messages.map((message) => {
    const row: ReaderActionRow = { calls: [], results: [], task: '', progress: '' };
    const details = fields(message.details);
    const parts = message.content || [];
    const call = (id: string, name: string, args: Fields) => {
      const active = args.todos ?? args.plan;
      if (Array.isArray(active) && /^(TodoWrite|update_plan)$/i.test(name)) {
        const tasks = active.filter((entry) => entry?.status === 'in_progress');
        if (tasks.length === 1) row.task = short(tasks[0].content ?? tasks[0].step);
      }
      const action = {
        id,
        ...describe(name, args),
        status: message.isError
          ? '失败'
          : ['running', 'in_progress'].includes(String(message.status ?? details.status))
            ? '执行中'
            : '结果未知',
        summary: '',
        durationMs: null,
      };
      row.calls.push(action);
      const tests = action.category === '执行命令' && commandLabel(args.command ?? args.cmd) === '运行项目测试';
      if (id) pending.set(id, pending.has(id) ? null : { action, start: parseTimestampMs(message.timestamp), tests });
    };
    const result = (id: string, text: string, meta: Fields, error: boolean) => {
      const match = pending.get(id);
      const info = outcome(message, match?.tests ? text : '', meta, error, match?.start);
      if (match) {
        Object.assign(match.action, info);
        row.results.push(match.action);
        pending.delete(id);
      } else {
        row.results.push({ id, label: short(message.toolName) || '工具', category: '', description: '', ...info });
      }
    };
    if (message.role === 'toolCall') call(message.toolCallId || '', message.toolName || '', details);
    else if (message.role === 'toolResult')
      result(message.toolCallId || '', getTextContent(parts), details, message.isError);
    else {
      for (const part of parts) {
        if (isReaderToolCall(part)) call(part.id || '', part.name || '', fields(part.arguments ?? part.input));
        if (part.type === 'tool_result' || part.type === 'toolResult') {
          const text = typeof part.content === 'string' ? part.content : part.text || '';
          result(part.tool_use_id || '', text, part, !!part.is_error);
        }
      }
    }
    const phase = message.phase || message.channel || details.phase || details.channel;
    if (!message.injected && message.role === 'assistant' && phase !== 'analysis') {
      row.progress = short(getTextContent(parts));
    }
    if (row.calls.length && !row.task) row.task = short(details.taskTitle ?? message.taskTitle);
    return row;
  });
}

export function actionStageTitle(rows: ReaderActionRow[], progress = ''): string {
  const calls = rows.flatMap((row) => row.calls);
  if (!calls.length) return '';
  const intent = rows.find((row) => row.task)?.task || progress || rows[0]?.progress;
  if (intent) return intent;
  if (calls.length === 1) return calls[0].label;
  const counts = new Map<string, number>();
  for (const { category } of calls) counts.set(category, (counts.get(category) || 0) + 1);
  if (counts.size > 3) return '';
  return [...counts]
    .map(([category, count]) => {
      if (category === '执行命令') return `执行 ${count} 条命令`;
      if (category === '读取文件') return `读取 ${count} 次文件`;
      if (category === '任务管理') return `更新 ${count} 次任务计划`;
      if (category === '搜索') return `搜索 ${count} 次`;
      return `${short(category)} ${count} 次`;
    })
    .join('，');
}
