// 帮助对话框（原「帮助」一级 tab 降级为顶栏 ? 入口）。
// 只保留无法从 README / 设置页 / 各视图 tooltip 得到的两块内容：
// 常见问题排查、数据边界说明。

import { BookOpen, CircleHelp, Database, Wrench } from 'lucide-react';
import { useState } from 'react';

import { FrameworkReferenceDialog } from '@/components/FrameworkReferenceDialog';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const TROUBLESHOOTING = [
  {
    symptom: '离开电脑后飞书还能收到进展吗？',
    checks: [
      '在「设置 → 飞书通知与续聊」查看最近监控时间、飞书连接和每条会话的状态。日志可读只表示能发现新结果。',
      'Mac 可以临时防止空闲睡眠，屏幕仍可关闭。合盖或手动睡眠会暂停本机任务。唤醒后查询 /status 和 /queue 核对结果，避免重复提交。',
      '如需电脑睡眠时持续工作，请在常驻节点上运行 AgentXRay 和目标 Agent，并在该节点绑定会话。仅连接远程服务器不能接管本机会话。',
    ],
  },
  {
    symptom: '飞书群解散、机器人被移出或群消息发不出去',
    checks: [
      '私聊机器人发送 /sessions，或打开「设置 → 飞书通知与续聊」。群解散后可确认重建，机器人被移出时先加回原群，恢复权限后点击「验证原群」。',
      '恢复时会发送一条群提示。中断期间的结果请回原会话查看。需要停止跟踪时请解绑，已提交任务会继续执行。',
    ],
  },
  {
    symptom: '飞书话题显示「全部未读」，指令送到了吗？',
    checks: [
      '👌 表示机器人收到了指令。打开「设置 → 飞书通知与续聊」，查看对应会话最近一次入站结果，确认 Agent 是否接受。',
      '回复以卡片显示。飞书的已读人数与指令处理状态分开记录。',
    ],
  },
  {
    symptom: '豆包工作或 WorkBuddy 只能接收飞书通知',
    checks: [
      '在设置中运行飞书自检。豆包工作读取桌面记录无需扫码。发送需要使用同一账号单独登录豆包 CLI，并能导出该会话。',
      'WorkBuddy 需要安装并激活 AgentXRay 扩展。通道就绪后，选择原会话，点击「通知并允许回复」升级已有绑定。',
    ],
  },
  {
    symptom: '飞书话题回复没有进入会话',
    checks: [
      '在「设置 → 飞书通知与续聊」检查监听、话题绑定和允许回复状态。在对应话题发送 /status，不会启动 Agent。',
      '只有 @ 权限时需要 @机器人。普通群消息需单独申请 im:message.group_msg 并发布。DSH 需运行带 AgentXRay 桥接插件的桌面应用。',
    ],
  },
  {
    symptom: '如何核对执行结果或询问当前会话？',
    checks: [
      '展开执行阶段查看中文动作和原始描述。Botmux 发送记录缺少投递回执时，不能确认消息已送达。',
      '从右侧任务跳到证据，核对原生计划与实际结果。无新事件不代表程序卡死。',
      '本机主会话支持主动分析和问答。确认后才发送脱敏片段，请先配置 OpenAI 兼容服务。不会自动改用命令行工具。',
    ],
  },
  {
    symptom: '远程服务器没有会话或无法连接',
    checks: [
      '在设置的「服务器管理」中检查 SSH 别名和远端端口；先在终端确认服务器身份和无需交互登录',
      '远端需要启动支持多服务器协议版本 1 的完整 AgentXRay，默认监听 127.0.0.1:3800',
      '进入「会话」默认查看本机；顶部可选择单台、多台或全部服务器，平台可独立选择全部或单个平台。远程会话使用相同聊天阅读布局，单台离线不隐藏其他来源结果',
      '本机日志目录设置不影响远端；远端读取自己的默认目录或启动时配置的目录',
      '查询过期时刷新列表；远程会话不在本机保存离线副本',
    ],
  },
  {
    symptom: '左侧没有会话',
    checks: [
      '确认顶部选择了正确的平台',
      '点右上角 ⚙ 设置，检查该平台的日志目录',
      '确认对应的 Agent 工具已经产生过本地会话',
      '尝试开启「包含归档」，检查会话是否已被归档',
    ],
  },
  {
    symptom: '修改代码后页面没有更新',
    checks: [
      '源码开发需先运行 npm run build:ui',
      '确认 npm start 启动的是当前项目目录',
      '强制刷新浏览器，排除旧静态资源缓存',
      '检查终端是否仍有旧进程占用 3800 端口',
    ],
  },
  {
    symptom: 'Trace 显示「无内容」或工具结果未配对',
    checks: [
      '先在「消息」视图确认原始记录是否存在',
      '部分平台只保存工具摘要，不保存参数或独立结果',
      '检查日志是否仍在写入；未结束的工具调用可能暂时无结果',
      '切换排序不会改变配对关系，可用时间与工具名核对上下文',
    ],
  },
  {
    symptom: 'Token 或成本不完整',
    checks: [
      'Token 仅在上游日志提供 usage 时显示',
      '部分平台只在最终回复汇总 usage',
      '缓存 Token、推理 Token 不一定由所有平台提供',
      '成本是按内置模型单价估算，不等同于账单',
    ],
  },
  {
    symptom: 'Prompt 聚类分析不可用',
    checks: [
      '在设置中配置 OpenAI 兼容端点和模型',
      '或确认服务器 PATH 中能运行 claude CLI',
      '保存配置后重新进入 Prompts 页面',
      '本地端点可不填 API Key，远程端点按服务要求填写',
    ],
  },
  {
    symptom: '搜索结果不符合预期',
    checks: [
      '侧栏直接输入只过滤当前列表，按回车打开历史证据搜索',
      '历史搜索覆盖消息、思考、工具参数、执行命令、工作目录和工具结果',
      '使用 ⌘K / Ctrl+K 可随时跨平台搜索',
      '多关键词采用 AND 匹配，支持直接粘贴完整文件或目录路径',
    ],
  },
] as const;

const DATA_BOUNDARIES = [
  {
    title: '工作项推进',
    body: '主动推进和后续自动回合会把脱敏的任务摘要和所选会话片段发送到任务分析模型。常规低风险步骤可自动发送，证据不足或涉及高风险操作时需人工审批。手动介入须先确认最终文本。',
  },
  {
    title: '原始日志决定可见性：',
    body: '平台没记录的 thinking、arguments、result 或 usage 无法还原，界面会明确标记缺失。',
  },
  {
    title: '成本是估算：',
    body: '按可识别 Token 和内置模型单价计算，不含平台折扣、阶梯价和未知缓存策略。',
  },
  {
    title: '时间可能是推断：',
    body: '部分日志缺少工具结束时间或细粒度时间戳，瀑布图会使用可获得的相邻事件估算。',
  },
  {
    title: '本地优先：',
    body: '本机会话在本机解析；远程会话由对应服务器解析后，通过 SSH 隧道取回，只暂存在本机内存中。主动使用 LLM 功能时，相关文本会发送到所选后端。',
  },
] as const;

export function HelpDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [referenceOpen, setReferenceOpen] = useState(false);
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="w-[calc(100vw-2rem)] max-h-[85dvh] max-w-3xl overflow-y-auto rounded-[10px] border-border bg-card p-4 sm:p-6">
          <DialogHeader className="border-b border-border pb-4">
            <DialogTitle className="flex items-center gap-3 text-xl tracking-tight">
              <span className="work-page-icon h-9 w-9 rounded-lg">
                <CircleHelp className="h-5 w-5" />
              </span>
              <span className="min-w-0 truncate">帮助与数据边界</span>
            </DialogTitle>
            <DialogDescription className="pl-12">
              常见问题排查与数据口径说明。日志目录、LLM 后端与会话备份都在右上角设置里。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-5">
            <button
              type="button"
              onClick={() => setReferenceOpen(true)}
              className="app-surface flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-secondary"
              data-testid="framework-reference-entry"
            >
              <BookOpen className="h-5 w-5 shrink-0 text-primary" />
              <span>
                <strong className="block text-sm font-medium">平台参考</strong>
                <span className="text-xs text-muted-foreground">
                  查看会话目录、文件格式、消息 Schema 与子 Agent 机制。
                </span>
              </span>
            </button>
            <section>
              <div className="mb-3 flex items-center gap-2">
                <Wrench className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold">常见问题与排查</h3>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {TROUBLESHOOTING.map((item) => (
                  <article key={item.symptom} className="app-surface p-3.5">
                    <h4 className="text-sm font-semibold">{item.symptom}</h4>
                    <ol className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
                      {item.checks.map((check, index) => (
                        <li key={check}>
                          {index + 1}. {check}
                        </li>
                      ))}
                    </ol>
                  </article>
                ))}
              </div>
            </section>

            <section className="app-surface p-4">
              <div className="mb-3 flex items-center gap-2">
                <Database className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold">理解数据边界</h3>
              </div>
              <ul className="space-y-2 text-xs leading-5 text-muted-foreground">
                {DATA_BOUNDARIES.map((item) => (
                  <li key={item.title}>
                    <strong className="text-foreground">{item.title}</strong>
                    {item.body}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </DialogContent>
      </Dialog>
      <FrameworkReferenceDialog open={referenceOpen} onOpenChange={setReferenceOpen} />
    </>
  );
}
