// Prompts view — real-human prompt extraction grouped by directory.
// 发现页保留搜索、收藏与隐藏；分析页只在用户主动操作后运行 LLM。
// 已移除：批量选择、琐碎 prompt 过滤、导出 JSON、单条 LLM 改写、画像三张图表。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { getHiddenPrompts, getPromptAnalysis, getPrompts } from '@/api/client';
import type { PromptCluster } from '@/api/types';
import { PLATFORM_LABELS } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { clusterPrefillContent } from '@/lib/pure';
import { dirForPlatform, useAppStore } from '@/store';
import { heuristicLibraryName, LibraryFormDialog } from '@/views/library/LibraryFormDialog';

import { PromptGroupSection } from './PromptGroupSection';
import { PromptsAnalysis } from './PromptsAnalysis';
import { PromptsHiddenDialog } from './PromptsHiddenDialog';
import { errorMessage, filterPromptGroups, hidePromptTextsChunked } from './promptsLib';

type AnalysisRequest = Parameters<typeof getPromptAnalysis>[0];

function promptAnalysisKey({ platform, agent, dir }: AnalysisRequest): string[] {
  return ['prompt-analysis', platform, agent ?? '', dir ?? ''];
}

export function PromptsView() {
  const promptTab = useAppStore((s) => s.promptTab);
  const isActive = useAppStore((s) => s.view === 'prompt' && s.promptTab !== 'installed');
  const isAnalysis = promptTab === 'analysis';
  const setPromptTab = useAppStore((s) => s.setPromptTab);
  const platform = useAppStore((s) => s.platform);
  const selectedAgent = useAppStore((s) => s.selectedAgent);
  const settings = useAppStore((s) => s.settings);
  const setView = useAppStore((s) => s.setView);
  const setSelectedSessionId = useAppStore((s) => s.setSelectedSessionId);
  const openLibraryForm = useAppStore((s) => s.openLibraryForm);
  const queryClient = useQueryClient();

  const agent = platform === 'openclaw' && selectedAgent ? selectedAgent : undefined;
  const dir = dirForPlatform(settings, platform) || undefined;

  // Search — debounced 250ms like legacy.
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput), 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const [manageOpen, setManageOpen] = useState(false);
  // 「入库」-saved cluster patterns (session-local, legacy clusterSavedPatterns).
  const [savedPatterns, setSavedPatterns] = useState<Set<string>>(new Set());

  const promptsQuery = useQuery({
    queryKey: ['prompts', platform, agent ?? '', dir ?? ''],
    queryFn: () => getPrompts({ platform, agent, dir }),
    enabled: isActive && !isAnalysis,
  });
  const hiddenQuery = useQuery({
    queryKey: ['prompts-hidden'],
    queryFn: getHiddenPrompts,
    enabled: isActive && !isAnalysis,
  });
  const hidden = hiddenQuery.data?.hidden ?? [];

  // Persisted 画像 restore (cached=1 probe; 204 → null). staleTime/gcTime Infinity:
  // probe once per scope, then the entry doubles as the store for fresh runs.
  const analysisKey = promptAnalysisKey({ platform, agent, dir });
  const cachedAnalysisQuery = useQuery({
    queryKey: analysisKey,
    queryFn: () => getPromptAnalysis({ platform, agent, dir, cached: true }),
    enabled: isActive && isAnalysis,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const analysis = cachedAnalysisQuery.data ?? null;

  const [analysisStartedAt, setAnalysisStartedAt] = useState<number | null>(null);
  const analyzeMutation = useMutation({
    mutationFn: (request: AnalysisRequest) => getPromptAnalysis(request),
    onMutate: async (request) => {
      setAnalysisStartedAt(Date.now());
      await queryClient.cancelQueries({ queryKey: promptAnalysisKey(request) });
    },
    onSuccess: (data, request) => {
      if (data) queryClient.setQueryData(promptAnalysisKey(request), data);
      if (!data) toast.error('分析未返回结果');
      else if (data.llmError) toast.error(`LLM 分析失败: ${data.llmError}`);
      else toast.success('画像分析完成');
    },
    // A failed refresh must leave the last successful analysis available.
    onError: (error) => toast.error(`分析失败: ${errorMessage(error)}`),
  });
  const request = analyzeMutation.variables;
  const mutationMatchesScope = request?.platform === platform && request?.agent === agent && request?.dir === dir;
  const analyzing = mutationMatchesScope && analyzeMutation.isPending;
  const analysisError = mutationMatchesScope && analyzeMutation.isError ? analyzeMutation.error : null;

  const hideMutation = useMutation({
    mutationFn: async ({ texts }: { texts: string[]; message: string }) => hidePromptTextsChunked(texts),
    onSuccess: (_data, { message }) => {
      toast(message);
      void queryClient.invalidateQueries({ queryKey: ['prompts'] });
      void queryClient.invalidateQueries({ queryKey: ['prompts-hidden'] });
    },
    onError: (error) => toast.error(`隐藏失败: ${errorMessage(error)}`),
  });

  const filtered = useMemo(
    () => (promptsQuery.data ? filterPromptGroups(promptsQuery.data, search) : null),
    [promptsQuery.data, search]
  );

  const q = search.trim().toLowerCase();

  const data = promptsQuery.data;
  const analyzeLabel = analyzing ? '分析中…' : analysis ? '重新分析' : '开始聚类分析';

  return (
    <div className="app-page min-w-0 space-y-5 [[hidden]_&]:!hidden">
      <header className="app-page-header work-page-header flex flex-wrap items-start gap-4">
        <div className="work-page-title">
          <span className="work-page-icon">
            <Sparkles className="h-5 w-5" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <span className="work-page-eyebrow">当前平台的提示词库</span>
            <h2 className="text-xl font-semibold tracking-tight">{isAnalysis ? 'Prompt 分析' : '发现 Prompt'}</h2>
            <p className="text-sm leading-6 text-muted-foreground">
              <span className="mr-2 inline-block rounded-md border border-border bg-secondary px-2 py-0.5 text-xs">
                📍 当前平台：{PLATFORM_LABELS[platform] || platform}
              </span>
              {isAnalysis ? (
                '查看已保存的聚类结果。点击分析按钮后才会将提示词发送给 LLM，生成分析与改写建议。'
              ) : (
                <>
                  从会话历史自动提取的真人 prompt（已过滤工具输出与系统注入），按目录分组，每条可 ⭐ 收藏入库。
                  {data &&
                    ` ${data.totalPrompts} prompts / ${data.totalSessions} sessions / ${data.groups.length} directories`}
                  {q && filtered
                    ? ` — showing ${filtered.shownPrompts} prompts / ${filtered.shownSessions} sessions`
                    : ''}
                </>
              )}
            </p>
          </div>
        </div>
      </header>
      {isAnalysis ? (
        <>
          <div className="work-page-toolbar flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={analyzing}
              title="将提示词发送给 LLM，生成聚类分析与改写建议（约 1-3 分钟）"
              onClick={() => analyzeMutation.mutate({ platform, agent, dir, refresh: !!analysis })}
            >
              {analyzeLabel}
            </Button>
          </div>
          {cachedAnalysisQuery.isFetching && (
            <div role="status" className="app-surface p-4 text-sm text-muted-foreground">
              正在读取分析缓存…
            </div>
          )}
          {(analysisError || cachedAnalysisQuery.isError) && (
            <div role="alert" className="app-surface break-words p-4 text-sm text-destructive">
              {analysisError ? '分析失败' : '读取分析缓存失败'}：
              {errorMessage(analysisError || cachedAnalysisQuery.error)}
              {analysis ? '。下方保留上次分析结果。' : '。可点击分析按钮重试。'}
            </div>
          )}
          {analyzing && (
            <PromptsAnalysis
              analysis={null}
              loading
              startedAt={analysisStartedAt}
              platform={platform}
              savedPatterns={savedPatterns}
              onSaveCluster={() => {}}
            />
          )}
          {analysis ? (
            <PromptsAnalysis
              analysis={analysis}
              loading={false}
              startedAt={analysisStartedAt}
              platform={platform}
              savedPatterns={savedPatterns}
              onSaveCluster={(c: PromptCluster) => {
                const content = clusterPrefillContent(c);
                if (!content) return;
                openLibraryForm({
                  content,
                  source: 'history',
                  onSaved: () => setSavedPatterns((prev) => new Set(prev).add(c.pattern)),
                });
              }}
            />
          ) : !analyzing && !cachedAnalysisQuery.isFetching && !analysisError && !cachedAnalysisQuery.isError ? (
            <div className="app-surface px-4 py-12 text-center text-sm text-muted-foreground">
              暂无已保存的分析。点击「开始聚类分析」后才会调用 LLM。
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="work-page-toolbar flex flex-wrap items-center gap-2">
            <Input
              type="search"
              className="h-9 min-w-0 w-full sm:max-w-sm"
              placeholder="按 prompt 文本 / 目录 / 会话过滤"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            <Button variant="outline" size="sm" onClick={() => setPromptTab('analysis')}>
              查看聚类分析
            </Button>
            {hidden.length > 0 && (
              <Button variant="link" size="sm" className="px-1" onClick={() => setManageOpen(true)}>
                已隐藏 {hidden.length} · 管理
              </Button>
            )}
          </div>

          {promptsQuery.isPending ? (
            <div className="app-surface py-10 text-center text-sm text-muted-foreground">Loading prompts…</div>
          ) : promptsQuery.isError ? (
            <div role="alert" className="app-surface break-words py-10 text-center text-sm text-destructive">
              Failed to load prompts: {errorMessage(promptsQuery.error)}
            </div>
          ) : !data || data.groups.length === 0 ? (
            <div className="app-surface py-10 text-center text-sm text-muted-foreground">No prompts found.</div>
          ) : filtered && filtered.groups.length > 0 ? (
            filtered.groups.map((g) => (
              <PromptGroupSection
                key={g.directory}
                group={g}
                searchActive={!!q}
                onHideSession={(s) =>
                  hideMutation.mutate({ texts: s.prompts.map((p) => p.text), message: `已隐藏 ${s.prompts.length} 条` })
                }
                onHidePrompt={(p) => hideMutation.mutate({ texts: [p.text], message: '已隐藏' })}
                hidePending={hideMutation.isPending}
                onStarPrompt={(p) =>
                  openLibraryForm({ name: heuristicLibraryName(p.text), content: p.text, source: platform })
                }
                onOpenSession={(id) => {
                  setSelectedSessionId(id);
                  setView('sessions');
                }}
              />
            ))
          ) : (
            <div className="app-surface px-4 py-12 text-center text-sm text-muted-foreground">没有匹配的 prompt。</div>
          )}
        </>
      )}

      <PromptsHiddenDialog open={isActive && !isAnalysis && manageOpen} onOpenChange={setManageOpen} hidden={hidden} />
      {isActive && <LibraryFormDialog />}
    </div>
  );
}
