import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, archiveSessionWithMemory, previewSessionMemory } from '@/api/client';
import type { AttentionSessionRef, Platform, SessionMemoryCandidate, SessionMemoryPreview } from '@/api/types';
import { Button } from '@/components/ui/button';
import { dirForPlatform, useAppStore } from '@/store';

type EditableCandidate = SessionMemoryCandidate & { selected: boolean };

export function MemoryArchivePanel({
  target,
  onClose,
  onArchived,
  onBusyChange,
}: {
  target: AttentionSessionRef;
  onClose: () => void;
  onArchived: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [preview, setPreview] = useState<SessionMemoryPreview | null>(null);
  const settings = useAppStore((state) => state.settings);
  const dir = dirForPlatform(settings, target.platform as Platform) || undefined;
  const sourceDir = useRef<string | undefined>(undefined);
  const [candidates, setCandidates] = useState<EditableCandidate[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [needsPreview, setNeedsPreview] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const mounted = useRef(true);
  const submitLock = useRef(false);
  const formId = useId();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current++;
    };
  }, []);

  async function extract() {
    if (submitLock.current) return;
    const revision = ++sequence.current;
    setExtracting(true);
    setPreview(null);
    setCandidates([]);
    setConfirmed(false);
    setSaved(false);
    setError('');
    setNeedsPreview(false);
    sourceDir.current = dir;
    try {
      const result = await previewSessionMemory(target.platform, target.session_id, { agent: target.agent, dir });
      if (!mounted.current || sequence.current !== revision) return;
      setPreview(result);
      setSaved(result.already_saved);
      setCandidates(result.candidates.map((candidate) => ({ ...candidate, selected: true })));
    } catch (failure) {
      if (mounted.current && sequence.current === revision) setError((failure as Error).message);
    } finally {
      if (mounted.current && sequence.current === revision) setExtracting(false);
    }
  }

  function edit(id: string, patch: Partial<EditableCandidate>) {
    if (submitLock.current || saved) return;
    setCandidates((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    setConfirmed(false);
  }

  const selected = candidates.filter((candidate) => candidate.selected);
  const invalid = selected.some((candidate) => !candidate.title.trim() || !candidate.content.trim());

  async function saveAndArchive() {
    if (!preview || !confirmed || extracting || invalid || needsPreview || submitLock.current) return;
    submitLock.current = true;
    setSaving(true);
    onBusyChange(true);
    setError('');
    try {
      await archiveSessionWithMemory(
        target.platform,
        target.session_id,
        {
          preview_id: preview.preview_id,
          confirmed: true,
          session_finished: true,
          candidates: selected.map(({ id, title, content }) => ({ id, title, content })),
        },
        { agent: target.agent, dir: sourceDir.current }
      );
      if (mounted.current) onArchived();
    } catch (failure) {
      if (!mounted.current) return;
      setError((failure as Error).message);
      if (failure instanceof ApiError) {
        if (failure.code === 'memory_saved_archive_failed') setSaved(true);
        if (['memory_source_changed', 'memory_preview_expired'].includes(failure.code || '')) {
          setConfirmed(false);
          setNeedsPreview(true);
        }
      }
    } finally {
      submitLock.current = false;
      onBusyChange(false);
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <section
      className="mt-3 min-w-0 space-y-3 rounded-lg border border-primary/20 bg-background p-3 text-xs"
      aria-label="提取记忆并归档当前会话"
      aria-busy={extracting || saving}
      data-testid="memory-archive-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm">提取记忆并归档</strong>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
          取消
        </Button>
      </div>
      <p className="leading-5 text-muted-foreground">
        使用已配置模型提取项目记忆，核对并保存后再归档此会话。不会自动写入个人全局记忆。
      </p>
      {!preview ? (
        <Button size="sm" disabled={extracting || saving} onClick={() => void extract()} data-testid="memory-extract">
          {extracting ? '正在提取记忆…' : '提取记忆'}
        </Button>
      ) : (
        <>
          <div className="min-w-0 rounded-md bg-secondary/60 p-3 leading-5">
            <div className="font-medium">保存到目标项目</div>
            <code className="block break-all" data-testid="memory-root">
              {preview.memory_root}
            </code>
            <p className="mt-1 text-muted-foreground">
              索引、原子结论、来源证据和处理回执分别保存在 MEMORY.md、notes/、refs/、processed.json。
            </p>
          </div>
          {saved ? (
            <p role="status" className="text-primary">
              此快照的记忆已保存，接下来只重试归档。
            </p>
          ) : (
            <>
              <p className="text-muted-foreground">
                {preview.coverage.partial ? '范围提示：' : ''}提取使用 {preview.coverage.included_messages}{' '}
                条用户/助手文字，源会话共 {preview.coverage.total_messages} 条消息。
                {preview.coverage.partial ? '已排除上下文注入和工具日志，长会话仅覆盖最近片段。' : ''}
                候选未经独立验证，请逐条核对。
              </p>
              {candidates.map((candidate, index) => (
                <fieldset
                  key={candidate.id}
                  disabled={saving}
                  className="min-w-0 space-y-2 rounded-md border border-border p-3"
                >
                  <label className="flex items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      checked={candidate.selected}
                      onChange={(event) => edit(candidate.id, { selected: event.target.checked })}
                    />
                    保留第 {index + 1} 条记忆
                  </label>
                  <label className="block" htmlFor={`${formId}-title-${candidate.id}`}>
                    标题
                  </label>
                  <input
                    id={`${formId}-title-${candidate.id}`}
                    value={candidate.title}
                    maxLength={100}
                    disabled={!candidate.selected}
                    className="w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5"
                    onChange={(event) => edit(candidate.id, { title: event.target.value })}
                  />
                  <label className="block" htmlFor={`${formId}-content-${candidate.id}`}>
                    原子结论
                  </label>
                  <textarea
                    id={`${formId}-content-${candidate.id}`}
                    value={candidate.content}
                    maxLength={2000}
                    rows={3}
                    disabled={!candidate.selected}
                    className="w-full min-w-0 resize-y rounded-md border border-input bg-background p-2 leading-5"
                    onChange={(event) => edit(candidate.id, { content: event.target.value })}
                  />
                  <details className="min-w-0 text-muted-foreground">
                    <summary className="cursor-pointer">查看来源引文</summary>
                    {candidate.evidence.map((evidence, i) => (
                      <div key={`${evidence.message_id}:${i}`} className="mt-2 break-all">
                        <span>
                          {evidence.role} · {evidence.message_id}
                        </span>
                        <blockquote className="mt-1 whitespace-pre-wrap border-l-2 border-border pl-2">
                          {evidence.quote}
                        </blockquote>
                      </div>
                    ))}
                  </details>
                </fieldset>
              ))}
              {!selected.length ? <p role="status">不保存新记忆；确认后记录本次审阅结果，再归档。</p> : null}
            </>
          )}
          <label className="flex items-start gap-2 leading-5">
            <input
              type="checkbox"
              className="mt-1 shrink-0"
              checked={confirmed}
              disabled={saving || needsPreview}
              onChange={(event) => setConfirmed(event.target.checked)}
              data-testid="memory-confirm"
            />
            我确认此会话已结束、没有待处理任务，且已核对记忆内容和保存目录。
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!confirmed || saving || extracting || invalid || needsPreview}
              onClick={() => void saveAndArchive()}
              data-testid="memory-save-archive"
            >
              {saving ? '正在保存并归档…' : saved ? '重试归档' : '保存记忆并归档'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void extract()}
              data-testid="memory-reextract"
            >
              重新提取
            </Button>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="break-words text-destructive" data-testid="memory-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
