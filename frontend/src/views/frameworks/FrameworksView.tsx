// 「框架」视图：介绍各支持框架的 Agent 设计与会话存储方式。
// 内容为手工整理的静态数据（./data，依据 lib/platforms/ 解析器源码），
// 不依赖后端接口，Demo 模式下同样可用。
import { BookOpen, Bot, Braces, FileJson2, FolderTree, History, Lightbulb } from 'lucide-react';
import { useState } from 'react';
import { Markdown } from '@/components/Markdown';
import { PageIntro } from '@/components/PageIntro';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { PLATFORM_DOC_COLORS, PLATFORM_DOCS } from './data';
import type { PlatformDoc } from './types';

type Selection = 'overview' | string;

function platformColor(id: string): string {
  return PLATFORM_DOC_COLORS[id] || 'var(--muted-foreground)';
}

function SectionCard({ icon: Icon, title, children }: { icon: typeof Bot; title: string; children: React.ReactNode }) {
  return (
    <section className="app-surface min-w-0 p-4 sm:p-5">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
        <Icon className="h-4 w-4 text-muted-foreground" />
        {title}
      </h3>
      {children}
    </section>
  );
}

function Overview({ onOpen }: { onOpen: (id: string) => void }) {
  return (
    <div className="space-y-4">
      <div className="app-surface overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="min-w-32">平台</TableHead>
              <TableHead className="min-w-40">默认目录</TableHead>
              <TableHead className="min-w-40">存储格式</TableHead>
              <TableHead className="min-w-40">子 Agent 机制</TableHead>
              <TableHead className="min-w-36">续跑与归档</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {PLATFORM_DOCS.map((doc) => (
              <TableRow
                key={doc.id}
                className="cursor-pointer"
                title={`查看 ${doc.label} 完整手册`}
                onClick={() => onOpen(doc.id)}
              >
                <TableCell>
                  <span className="flex items-center gap-2 font-medium">
                    <span
                      aria-hidden
                      className="inline-block h-2 w-2 shrink-0 rounded-full"
                      style={{ background: platformColor(doc.id) }}
                    />
                    {doc.label}
                  </span>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{doc.defaultDir}</TableCell>
                <TableCell className="text-sm">{doc.storageKind}</TableCell>
                <TableCell className="text-sm">{doc.subagents}</TableCell>
                <TableCell className="text-sm">{doc.resume}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function PlatformDetail({ doc }: { doc: PlatformDoc }) {
  return (
    <div className="space-y-4">
      <div className="work-page-toolbar flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex items-center gap-2 font-medium text-foreground">
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: platformColor(doc.id) }} />
          {doc.label}
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={doc.tagline}>
          {doc.tagline}
        </span>
        <span className="ml-auto max-w-full truncate font-mono text-[11px] text-muted-foreground" title={doc.source}>
          {doc.source}
        </span>
        <span className="basis-full text-xs text-muted-foreground">
          默认目录：
          <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono">{doc.defaultDir}</code>
        </span>
      </div>

      <SectionCard icon={FolderTree} title="目录结构">
        <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed">{doc.dirTree}</pre>
      </SectionCard>

      <SectionCard icon={FileJson2} title="文件格式">
        <Markdown text={doc.fileFormat} />
      </SectionCard>

      <SectionCard icon={Braces} title="消息与事件 Schema">
        <Markdown text={doc.messageSchema} />
      </SectionCard>

      <SectionCard icon={Bot} title="Agent 设计">
        <Markdown text={doc.agentDesign} />
      </SectionCard>

      <SectionCard icon={History} title="会话生命周期">
        <Markdown text={doc.lifecycle} />
      </SectionCard>

      {doc.special.length > 0 && (
        <SectionCard icon={Lightbulb} title="解析器特殊行为">
          <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
            {doc.special.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </SectionCard>
      )}
    </div>
  );
}

export function FrameworksView() {
  const [selected, setSelected] = useState<Selection>('overview');
  const selectedDoc = PLATFORM_DOCS.find((doc) => doc.id === selected);

  return (
    <div className="app-page flex min-h-0 min-w-0 flex-col gap-5 [[hidden]_&]:!hidden">
      <PageIntro
        Icon={BookOpen}
        eyebrow="平台知识与存储方式"
        title={selectedDoc ? selectedDoc.label : '框架'}
        description={
          selectedDoc?.tagline || '对比各 Agent 框架的会话目录、文件格式、消息结构与子 Agent 机制，帮助定位解析边界。'
        }
        meta={selectedDoc ? `源码依据：${selectedDoc.source}` : '13 个框架 · 本地日志解析说明'}
      />
      <div className="flex min-h-0 min-w-0 flex-col gap-5 lg:flex-row">
        {/* 左侧平台导航：窄屏横向滚动，宽屏为侧栏。 */}
        <nav
          aria-label="平台选择"
          className="app-surface flex shrink-0 gap-2 overflow-x-auto p-2 lg:w-64 lg:flex-col lg:overflow-y-auto"
        >
          <button
            type="button"
            onClick={() => setSelected('overview')}
            aria-pressed={selected === 'overview'}
            className={cn(
              'shrink-0 border-b-2 px-3 py-2 text-left text-[13px] font-medium transition-colors lg:border-b-0 lg:border-l-2 lg:py-2.5',
              selected === 'overview'
                ? 'border-primary text-primary lg:bg-primary/5'
                : 'border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
            )}
          >
            总览对比
          </button>
          {PLATFORM_DOCS.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => setSelected(doc.id)}
              aria-pressed={selected === doc.id}
              className={cn(
                'flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-left text-[13px] transition-colors lg:border-b-0 lg:border-l-2 lg:py-2.5',
                selected === doc.id
                  ? 'border-primary text-primary lg:bg-primary/5'
                  : 'border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              )}
            >
              <span
                aria-hidden
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: platformColor(doc.id) }}
              />
              <span className="font-medium">{doc.label}</span>
              <span className="hidden truncate text-[11px] opacity-70 xl:inline">{doc.tagline}</span>
            </button>
          ))}
        </nav>

        {/* 右侧内容 */}
        <div className="min-h-0 min-w-0 flex-1 lg:overflow-y-auto lg:pr-1">
          {selectedDoc ? <PlatformDetail doc={selectedDoc} /> : <Overview onOpen={setSelected} />}
        </div>
      </div>
    </div>
  );
}
