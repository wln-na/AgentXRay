# Session Layout Implementation Plan

**Goal:** 会话正文上移；概览、任务、目录统一放在右侧栏，执行过程继续默认收起。

**Architecture:** 保留 SessionsView 的历史分页、定位与实时更新逻辑。标题/操作独立成紧凑头部；会话摘要复用为右栏概览。右栏在宽屏内嵌、窄屏采用可关闭的模态抽屉，聊天与侧栏独立滚动。

**Tech Stack:** React / TypeScript / Tailwind / Radix Dialog / node:test / esbuild。

## Scope and safeguards
- 用户已批准设计与实施；在现有 feat/system-context-versions 工作区继续，保留全部无关改动。
- 第二阶段基线：/tmp/agentxray-layout-baseline-20261125。
- 不提交、不推送、不发布、不重启现有后端。不增加输入发送功能。

## Tasks
- [x] 1. 拆分 SessionSummary 与 SessionHeader，移除头部元信息与重复排序入口；保留导出、打开等操作。
- [x] 2. SessionsView 采用紧凑标题与对话/轨迹工具行，查找按需显示；阅读选项收纳模式和顺序；浮动跳到最新。
- [x] 3. 实现右侧概览/任务/目录，迁移系统上下文；宽屏内嵌、窄屏抽屉，保留任务懒加载。
- [x] 4. 测试侧栏、查询控制与布局；更新 synthetic UI harness，验证分页/定位/折叠/滚动/响应式。
- [x] 5. 独立需求审查、代码质量审查；运行 npm test、npm run lint、npm run build:ui。
- [x] 6. 优化目录语义与视觉层级，区分对话单元和任务进度。

## Verification
已完成：23 项定向测试、全量 1399 项测试、Biome 检查、UI 构建；demo 页面验证了紧凑头部、按需查找、侧栏标签、独立滚动和默认折叠。浏览器验证使用合成数据；真实 CLI / SSE 外部生产链路未验证。
