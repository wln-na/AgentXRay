# AgentXRay

**本地优先的多平台 Agent 会话检查器。**

直接读取 13 个 coding agent 的本地会话日志，统一查看消息、工具调用、执行 Trace、Token 用量与任务脉络。无需埋点，不改变 Agent 工作流。

[在线 Demo](https://alloevil.github.io/AgentXRay/) · [快速开始](#快速开始) · [核心能力](#核心能力) · [平台覆盖](#平台覆盖) · [数据与隐私边界](#数据与隐私边界) · [English](README.md)

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js" />
  <a href="https://github.com/alloevil/AgentXRay/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/alloevil/AgentXRay/test.yml?style=flat&logo=githubactions&logoColor=white&label=tests" alt="Tests" /></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/alloevil/AgentXRay"><img src="https://api.scorecard.dev/projects/github.com/alloevil/AgentXRay/badge" alt="OpenSSF Scorecard" /></a>
  <a href="https://github.com/alloevil/AgentXRay/releases/latest"><img src="https://img.shields.io/github/v/release/alloevil/AgentXRay?style=flat&logo=github&color=blue" alt="Release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-00ccff?style=flat" alt="License" />
</p>

![会话工作区的项目列表、对话和会话概览](screenshots/main-view.png)

> 截图均使用合成数据。待办页另外补了几条示例，用来展示各个状态分组。

## AgentXRay 是什么

AgentXRay 把不同 Agent 的会话日志整理到同一个界面，方便你排查问题和复盘。

- 这次会话到底调用了哪些工具，参数和结果是什么？
- 时间花在模型推理、工具执行还是失败重试上？
- 子 Agent 何时启动，和父会话是什么关系？
- Token 用在哪里，成本大致是多少？
- 一次长会话包含哪些任务，哪些还没有完成？
- 哪些 Prompt 值得复用，是否能装回日常工作流？

在支持的本机会话里，也可以继续对话，或从待办里发送一条跟进消息。

## 核心能力

| 工作流 | 能做什么 |
|---|---|
| **会话浏览与搜索** | 浏览 13 个平台的会话、消息和项目；跨平台全文搜索历史消息、工具结果与已归档记录 |
| **工具调用检查** | 展开工具参数和结果，查看调用耗时、错误状态与配对关系；缺失字段会明确显示，而不是伪造结果 |
| **执行 Trace** | 按轮次生成瀑布图，区分模型推理与工具执行；从 Trace 跳回对应消息，检查慢点和失败点 |
| **上下文与子 Agent** | 重建指定消息前的系统上下文；追踪 Spawn 关系、Codex/OMP/DSH/Claude Code 子会话及上下文占用 |
| **任务与待办** | 将显式任务记录和用户消息归并为任务，展示进行中、待开始和已完成状态，并可跳回证据消息 |
| **用量与质量分析** | 汇总输入、输出、缓存、Reasoning 和估算 Token 与成本；查看工具错误聚类、每日趋势、人工标注和可选的 LLM 评判 |
| **Prompt 工作流** | 提取真人 Prompt、按工作目录分组、聚类相似模板、归因会话效果、生成改写建议，并存入可安装为 slash command 的资产库 |
| **复盘与交付** | 实时跟随新增消息；导出 Markdown、自包含 HTML 或 OTLP JSON；复制 resume 命令、打开原会话或宿主应用；增量备份日志 |

## 界面导览

点左上角 AgentXRay 旁边的菜单，可以在「会话」「待办」「分析」和「Prompt」之间切换。上面的截图是会话页，左边是项目和会话列表，中间是对话，右边是会话概览。展开对话里的「执行过程」，可以逐条查看工具调用。

### 从任务回看执行证据

展开执行阶段可以看到本地生成的中文动作、结果和工具原文。Claude Code 中可识别的 Botmux 发送记录会显示回执状态；没有投递证据时，不把助手回复当成已送达。右侧「任务」提供进度和异常线索，可跳回对应记录。

打开会话或任务栏不会请求模型。在本机主会话中，主动分析或提问并确认发送目标后，才会将选取的脱敏片段和问题发送到配置的 OpenAI 兼容服务。此功能不会回退到命令行代理，也不会向原会话发消息。新记录不会自动触发重新分析。

### 会话轨迹

在会话顶部切到「轨迹」，可以沿时间线查看模型何时回复、每次工具调用花了多久。点其中一项就能打开详情。

![会话轨迹中的模型回复和工具执行时间线](screenshots/tool-calls.png)

![展开执行阶段查看中文动作和结果](screenshots/session-intelligence.png)

### 待办

看板把各会话的事项按状态分组。点开一项，就能查看关联会话和证据。发送跟进消息后，可以在「介入记录」里查看回执和推进状态。

![按五种状态分组的待办看板](screenshots/todo-board.png)

### 分析

「全局分析」汇总当前平台的工具调用、错误和 Token 用量。也可以切到「会话分析」细看单个会话，或在「用量」里查看每日统计。

![全局分析中的工具统计、错误聚类和 Token 总量](screenshots/analysis-overview.png)

### Prompt

「发现」按工作目录列出从会话历史提取的 Prompt。「分析」可以把相似的 Prompt 归为一组。「已安装资产」用来管理可复用的 Prompt。

![发现页按工作目录列出历史 Prompt](screenshots/prompt-workflow.png)

「Frameworks」参考窗口列出了各平台的日志格式、存储位置和支持的操作。桌面宠物是 `desktop/` 下独立维护的 Electron 子包。

## 快速开始

**1. 先看在线 Demo**

打开 [alloevil.github.io/AgentXRay](https://alloevil.github.io/AgentXRay/)。Demo 使用合成会话数据，只读，部分需要本机文件、LLM 后端或持久化写操作的功能不可用。

**2. 检查自己的日志**

需要 Node.js ≥ 22：

```bash
npx @alloevil/agent-xray
```

打开 [http://localhost:3800](http://localhost:3800)。服务默认只监听 `127.0.0.1`；AgentXRay 会自动读取各平台的标准目录，也可以在设置中改成自定义路径。

**3. 从源码运行**

```bash
git clone https://github.com/alloevil/AgentXRay.git
cd AgentXRay
npm ci
npm start
```

**平台补充说明**

- DeepSeek Harness 的 `.jsonl.zstd` 日志需要 Node.js ≥ 22.15 的内置 zstd；未压缩日志可在受支持的 Node 版本上读取。
- Doubao 首次刷新需要 `dfindexeddb` 或 `uv`，用于只读解析 Chromium IndexedDB。
- 在线语音是可选的网络功能；不需要语音时无需安装 `@andresaya/edge-tts`。

## 在一个窗口查看多台服务器

![统一聊天阅读布局，左侧按服务器与项目分组，顶部独立筛选服务器和平台](screenshots/federated-sessions.png)

每台远程服务器运行同一套完整 AgentXRay（Node.js 22+ 和 `frontend/dist` 前端构建产物），监听 `127.0.0.1:3800`。从源码部署时，在远端运行 `npm ci`、`npm run build:ui`，再运行 `npm start`。已有前端产物的发行包无需重复构建，也不需要单独开发远程程序。本机界面不负责安装或启动远程服务。

在本机 `~/.ssh/config` 中准备专用别名，例如 `agentxray-example`，避免继承其他端口转发规则。先在终端核对服务器身份，并确认能够无需交互登录。在**设置 → 服务器管理**中填写显示名称、SSH 别名和远端 AgentXRay 端口，再连接。隧道由本机 AgentXRay 创建和维护，两端服务均无需开放公网端口。

进入**会话**默认查看本机。顶部服务器下拉框可切换某台服务器、全部服务器，或选择多台服务器；平台下拉框独立支持全部平台和单个平台。各来源共用左侧项目与会话列表、中间聊天阅读区和可展开的详情侧栏；列表与标题标明来源，不同服务器的同名项目分别展示。远程对话复用消息阅读、执行过程折叠、查找、阅读顺序和对话目录。搜索会遍历符合条件的会话，超过 100 条仍可继续翻页。部分来源离线时，会显示错误，同时保留其他来源的结果。当前对话支持实时更新，重新连接后会读取缺失的消息页。

远程会话只读。选中本机会话时保留原有发送、删除、导出和分析能力；选中远程会话时显示只读提示，不展示本机操作。各服务器读取自己的平台默认目录或启动时配置的目录；本机目录设置不修改远端目录。不支持多服务器协议版本 1 的旧版 AgentXRay 会显示不兼容。

本机只持久保存连接配置，位置是 `~/.agentxray/federation/sources.json`。取回的远程消息和分页快照只保存在内存中，接口要求浏览器不要缓存响应。分页快照五分钟后失效，每个快照存储最多占用 64 MiB；超过限制会提示缩小查询范围。不会通过 SFTP 在本机复制一份日志，也不提供离线远程历史。远端 AgentXRay 仍在各自服务器上维护正常的索引、缓存和设置。

> **术语说明**
>
> - SSH 隧道：借助已有的安全登录连接转发请求，让本机访问远端只对本机开放的 AgentXRay 服务。
> - SFTP：通过 SSH 传输文件的方式；此方案通过远端服务读取会话，不同步原始日志文件。
> - 分页快照：暂存在内存中的一次查询结果，保证翻页时不会因为新增会话而重复或漏掉条目。

## 典型场景

- **检查失败原因**：先看 Trace 中的错误工具和耗时，再展开参数、结果与上下文，定位重试或无效调用。
- **核对完成情况**：按任务和待办检查会话是否仍有未完成项，并跳回对应证据消息。
- **比较多个 Agent**：在同一策略下查看 Claude Code、Codex、Cursor、Gemini CLI 等平台的消息和用量。
- **沉淀 Prompt**：从历史会话提取真实 Prompt，聚类后改写并安装为 Claude Code、Codex 或 OMP 的 slash command。
- **交付复盘材料**：导出 Markdown、HTML 或 OTLP，把一次会话交给同事、Issue 或下游观测系统。

## 平台覆盖

| 平台 | 主要本地数据源 |
|---|---|
| OpenClaw | `~/.openclaw/agents` |
| Codex | `~/.codex/sessions` + `~/.codex/archived_sessions` |
| Claude Code | `~/.claude/projects` |
| Claude Desktop Agent/Cowork | `~/Library/Application Support/Claude-3p/local-agent-mode-sessions` |
| Hermes | SQLite：`~/.hermes/state.db` |
| OMP | `~/.omp/agent/sessions` |
| DeepSeek Harness | `~/.dsh/sessions`，同时识别 `DSH_HOME` |
| Gemini CLI | `~/.gemini/tmp` |
| Cursor | `~/.cursor/projects` |
| Doubao | Chromium IndexedDB + `.sessions/*/agents/*/system/trajectory.jsonl` |
| WorkBuddy | `~/.workbuddy/projects` |
| Trae CN CLI | `~/.trae/cli/sessions`；不支持读取 Trae IDE 的加密数据库 |
| GitHub Copilot | `~/.copilot/session-state`，读取 Copilot CLI / VS Code agent host 共用事件流 |

平台日志格式会随版本变化。AgentXRay 对无法识别或不完整的记录会显示错误、空态或缺失标记，不会猜测不存在的参数、结果或 Token。

### 平台能力差异

平台适配器会单独声明能力。空白表示该平台不支持对应操作。

| 平台 | 搜索 | 上下文 | 备份 | Spawn | 跟随 | 打开 | 发送 |
|---|---:|---:|---:|---:|---:|---:|---:|
| OpenClaw | ✓ |  | ✓ | ✓ | ✓ |  |  |
| Codex | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Claude Code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Claude Desktop | ✓ | ✓ | ✓ |  | ✓ | ✓ |  |
| Hermes | ✓ |  |  |  | ✓ |  |  |
| OMP | ✓ |  | ✓ | ✓ | ✓ | ✓ |  |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  |
| Gemini CLI | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Cursor | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Doubao | ✓ |  | ✓ |  | ✓ | ✓ |  |
| WorkBuddy | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Trae CN | ✓ |  | ✓ |  | ✓ | ✓ |  |
| GitHub Copilot | ✓ |  |  |  | ✓ |  |  |

`发送`是把用户请求写入被监控会话的介入路径，目前只有 Codex 和 Claude Code 提供这一介入适配器。会话输入框和飞书续聊单独检查每个会话的可用性。`打开`会根据平台和操作系统打开宿主应用、恢复 CLI 会话或定位原始日志文件。

## 数据与隐私边界

- **默认本地解析**：会话解析、搜索、Trace、任务和用量汇总都在本机完成；不要求接入 SDK、插件或托管观测后端。
- **默认只读原始日志**：浏览、搜索、Trace、任务和分析不会改写平台日志。用户明确发送介入请求后，Codex 和 Claude Code 适配器会把请求写入目标会话。搜索索引、用量索引、任务缓存、Prompt 资产、生命周期记录和备份写入 `~/.agentxray/`。
- **LLM 功能按需外发**：Prompt 改写、任务语义归类、LLM 评判等只在用户配置并触发后，把必要文本发送到所选 OpenAI 兼容端点；也可以使用本机 `claude` CLI。
- **语音功能按需联网**：启用服务端语音合成时，待读文本会发送到 Microsoft Edge 在线 TTS，音频缓存在本机；默认“固定 Edge”，失败时提示。设置中选择“允许降级”后，失败时才尝试系统语音并提示音色可能变化。
- **远程访问必须经过 HTTPS 代理和登录**：AgentXRay 始终只监听 `127.0.0.1`；要让手机跨网络访问，请用 Tailscale Serve、Cloudflare Tunnel 等把 HTTPS 流量代理到本机，并配置 `AXR_HTTPS_ORIGIN` 与至少 12 位的 `AXR_AUTH_PASSWORD`。不要把 3800 直接暴露到公网。
- **飞书通知无需远程端口**：如手机无法安装 Tailscale，可使用独立飞书机器人。电脑主动连接飞书，手机不需要直连电脑。
- **数据完整度取决于上游**：平台没有记录的 thinking、工具参数、结果、时间戳或 usage 无法还原；成本是基于可识别 Token 和内置单价的估算，不等同于账单。

## 配置

### 手机远程访问（推荐 Tailscale）

```bash
AXR_HTTPS_ORIGIN=https://你的-tailscale-主机名.ts.net \
AXR_AUTH_PASSWORD='至少12位的随机密码' \
npm start
```

反向代理必须把请求转发到 `http://127.0.0.1:3800`，保留 `Host`，并设置 `X-Forwarded-Proto: https`。首次打开 HTTPS 地址后登录；会话使用 `HttpOnly` Cookie，写请求还需要同源 CSRF 校验。Tailscale 本身不在 AgentXRay 中安装或配置，请按其文档启用 `tailscale serve https / http://127.0.0.1:3800`。

### 飞书主动通知

![飞书设置中的合成会话、群异常恢复和打开群入口](screenshots/feishu-topics.png)

首次配置只允许扫码创建新的独立应用，不会读取或覆盖其他项目的飞书机器人：

```bash
# 只接收 Agent 完成、等待确认和失败摘要
npm run feishu -- setup

# 开启飞书入站消息；仅限扫码创建者本人
npm run feishu -- setup --replies    # 开启本人私聊和群内 @应用入站消息

# 配置完成后发送不含会话内容的测试消息
npm run feishu -- test
```

然后重启 AgentXRay，在页面「设置 → 飞书通知」中关注当前会话。首次关注只建立基线，不会补发历史记录。通知摘要会遮蔽常见密钥并限制长度。被跟踪的 session 会创建独立私有群，所有被跟踪 session 共用一个驾驶舱群。创建者本人可以在 session 群发送普通文本或 `@` 飞书应用继续会话。只有一个可回复 session 时，也可以直接私聊机器人发送后续指令。多个 session 时，先用 `/sessions` 查看绑定列表，再在机器人私聊或驾驶舱发送 `/send <绑定编号> <指令>` 指定目标。凭证和状态保存在 `~/.agentxray/feishu/`，不会进入仓库。

豆包工作和 WorkBuddy 可在「设置 → 飞书通知与续聊」中为当前主会话选择「仅通知」。需要远程续聊时，先运行自检，再选择「通知并允许回复」升级绑定。首次绑定不会补发历史。WorkBuddy 另外提供 AgentXRay MCP 连接器，供 WorkBuddy 对话主动查询 AgentXRay 状态和调用受支持的会话发送工具。

- 豆包工作优先使用 `DOUBAO_DIR`，否则读取客户端当前用户目录，兼容旧版豆包。切换账号后重启 AgentXRay。通知无需登录命令行工具。续聊需要用同一账号登录官方豆包 CLI，程序默认查找 `~/.local/share/agentxray/tools/doubao/node_modules/.bin/doubao`，也可用 `AGENTXRAY_DOUBAO_CLI` 指定绝对路径。只有能导出原会话的账号才允许续聊。没有项目路径时使用独立空工作目录，不能假定原项目文件可用。
- WorkBuddy 使用 MCP 连接器时，在 AgentXRay 项目目录运行 `node scripts/install-workbuddy-mcp.js`，配置写入 `~/.workbuddy/mcp.json`，保留其他连接器。打开 WorkBuddy「连接器 → 自定义连接器」，检查并信任 `agentxray`。CodeBuddy CLI 的 `~/.codebuddy/.mcp.json` 是单独的配置。连接器名称是 `agentxray`，提供飞书状态、会话列表、绑定和显式发送工具。MCP 是 WorkBuddy 主动调用 AgentXRay 的工具通道，不能单独把飞书消息注入 WorkBuddy 当前对话。WorkBuddy 原会话续聊仍以宿主原生通道自检结果为准，不能把 MCP 连接成功误判为原会话可回复。

离开电脑前，先在「设置 → 飞书通知与续聊」查看监控心跳、飞书监听、日志可读数量和原会话在线数量。Mac 本机可以选择「防止空闲睡眠」，允许熄屏并在限定时间内维持服务，合盖或手动睡眠仍会暂停。唤醒后 AgentXRay 会检查监控间隔、重新连接飞书并更新 `/queue` 状态，结果不明时不要重复发送。

电脑睡眠期间仍需持续工作时，必须把 AgentXRay 和目标 Agent 运行在不会随个人电脑睡眠停止的常驻节点，并设置 `AXR_FEISHU_RUNTIME_MODE=always-on`。只有常驻节点心跳、飞书监听、所有绑定的原会话都通过当前检查，状态才显示「可用」。本机模式会明确标记为电脑睡眠后不可用，不能把本机睡眠中的进程当作常驻服务。

使用内置部署脚本时，可以传入 `--feishu-runtime-mode always-on`，将该设置写入目标服务配置。省略此参数会保留现有服务环境。

私聊机器人发送 `/adopt`，在卡片中为每个会话选择「普通群」或「话题群」，再确认绑定。卡片首行有图例说明两种群类型的差异，每个会话占一行三列：第一列是脱敏后的会话标题和活跃状态，后两列分别是「普通群」和「话题群」按钮。普通群内所有消息都进入会话，适合单会话高频操作；话题群按话题隔离、互不打断，适合一个群管理多个会话。最多显示 10 项，5 分钟内有效，默认选中普通群。设置页绑定时也可以选择群类型。Codex 和 Claude Code 会创建或复用独立私有群，机器人在私聊中返回群链接；DSH 桌面应用运行本机 `@agentxray/dsh-bridge` 插件时，默认目录主会话可手动续聊。旧的仅通知绑定需要显式开启回复。发送 `/sessions` 打开绑定管理卡片，每行展示会话标题、编号末八位、平台和群类型，点击对应会话的「解绑」并确认。发送 `/help` 查看全部指令。

已有应用需在「事件与回调 → 回调配置」用长连接订阅 `im.message.receive_v1` 和卡片回传交互 `card.action.trigger`，并开通 `im:chat:create` 建群权限，按需发布应用版本。群内只开通 `im:message.group_at_msg:readonly` 时需 @机器人。若卡片点击无响应，可发送 `/adopt text` 改用编号确认。设置页会显示最近一次入站事件的路由和结果，便于区分事件未到本机与 Agent 提交失败。

续聊时，机器人在你的原消息上添加 👌（`OK`），表示已收到。私聊和独立群使用飞书卡片展示脱敏后的正文，支持标题、列表、代码块和表格，沿用 1,500 字符上限。飞书明确拒收卡片内容时会改发文字。会话忙、提交失败或送达不确定时会提示。表情需要应用身份权限 `im:message.reactions:write_only`，缺少权限时仍会提交指令。

新建独立群和驾驶舱话题使用「会话标题 · 平台」。标题取自会话列表，可能来自首条用户请求。程序会隐藏常见密钥、移除个人目录并缩短标题。没有可用标题时显示平台和会话编号末八位。已有群不会自动改名。

飞书的「全部未读」不能用来判断指令是否送达。👌 表示机器人收到了指令。要核对 Agent 是否接受指令，请查看「设置 → 飞书通知与续聊」里的最近入站结果。会话忙时指令会排队等待，机器人会发送一张可更新的状态卡片，提交成功、执行中、已回复或失败会更新同一张卡片，不会连续堆叠重复提示。发送 `/queue` 可查看全部指令；每条指令显示 24 字以内的脱敏摘要，方便区分具体是哪条消息，摘要不含密钥和个人路径，明文只保留在加密载荷中。

每个被跟踪的会话在驾驶舱有一个独立话题。在话题内回复即可续聊，发送 `/status` 只查询绑定。无法识别的话题、冲突目标和重复短编号不会触发发送。普通群消息需显式运行 `npm run feishu -- permissions --group-messages` 申请 `im:message.group_msg`。这项权限覆盖机器人加入的所有群，程序只处理本人在已绑定群和私聊中的指令。

驾驶舱显示结果状态、最多 160 字的脱敏摘要和独立群入口。私聊或在驾驶舱发送 `/sessions`，按异常优先、最近活动优先查看绑定。每页最多 8 个，发送 `/sessions 2` 查看第二页。卡片操作 5 分钟内有效。

群解散或机器人被移出时，机器人会尝试私聊提醒本人。实时发现需要长连接订阅 `im.chat.disbanded_v1` 和 `im.chat.member.bot.deleted_v1` 及相应应用权限。缺少订阅时，部分异常需等到投递失败才能发现。可在 `/sessions` 或本机设置中处理。解散后确认「重建群」，移出或失去发言权限后加回机器人、恢复权限并点击「验证原群」。修复会发送群提示，中断期间的结果请回原会话查看。其他正常群继续接收通知。

解绑后，独立群和驾驶舱对应话题都会收到解绑提示，并注明 7 天内重新绑定将复用原群；群聊会保留但停止续聊。解绑记录归档 7 天，期间重新绑定同一 session 会复用原独立群（驾驶舱话题同样复用），群已被删除时自动降级新建。也可以发送 `/unbind <platform>:<完整 session ID>`，但推荐使用 `/sessions` 卡片操作。在已绑定的 session 群内输入 `/adopt`、`/unbind`、`/sessions`、`/check` 等管理指令时，机器人会回复定向指引，提示改到私聊或驾驶舱发送，避免指令被误当作会话内容提交。

Claude Code 续聊由 AgentXRay 自己维护 inbox hook 和本机 Unix socket 映射。正在运行且已登记 socket 的会话会直接收到消息，已退出会话回退到 `claude -p --resume`。旧版 Claude Code 或未重启过的进程可能没有 inbox socket，需要重启该 Claude Code 会话后才能使用实时续聊。

只需群内 @机器人 时运行

```bash
npm run feishu -- permissions
```

该命令会先请求飞书网页登录二维码（与创建机器人的扫码不同，只用于开发者后台），确认登录身份后读取线上可见范围，补齐 AgentXRay 所需的租户权限、长连接事件和卡片回调，创建或复用未提交草稿，并在飞书审批流程明确为「自动通过」时提交版本；需要企业管理员审批时只显示状态，不绕过审批。命令不会读取或复用其他项目的浏览器会话，网页登录 Cookie 单独保存在 `~/.agentxray/feishu/web-session.json`。飞书后台接口可能改版，失败时请按输出到后台手动处理。

默认目录列在各平台适配器中，通常无需配置。需要覆盖时，可通过页面设置或环境变量：

```bash
OPENCLAW_DIR=/custom/openclaw CODEX_DIR=/custom/codex CLAUDE_CODE_DIR=/custom/claude-code CLAUDE_DESKTOP_DIR=/custom/claude-desktop HERMES_DIR=/custom/hermes OMP_DIR=/custom/omp DSH_DIR=/custom/dsh/sessions GEMINI_DIR=/custom/gemini CURSOR_DIR=/custom/cursor DOUBAO_DIR=/custom/doubao/.sessions WORKBUDDY_DIR=/custom/workbuddy TRAE_DIR=/custom/trae/sessions COPILOT_DIR=/custom/copilot/session-state npm start
```

页面中的目录设置保存在浏览器 localStorage，无需重启。会话列表和详情接口也支持 `?dir=/absolute/path` 覆盖路径。

## API 与集成

AgentXRay 的 Web UI 建立在本地 HTTP API 上。常用入口：

| 能力 | 入口 |
|---|---|
| 跨平台搜索 | `GET /api/search` |
| 会话列表 / 详情 / 分页 | `GET /api/:platform/sessions`、`GET /api/:platform/sessions/:id` |
| 实时跟随 | `GET /api/watch`（SSE） |
| Spawn 关系 | `GET /api/spawn-map`、`GET /api/spawn-tree` |
| 任务与待办 | `GET /api/:platform/sessions/:id/tasks`、`GET /api/tasks/index` |
| 智能分析与问答 | `GET /api/:platform/sessions/:id/intelligence` 只读，`POST` 按需分析、提问或清除缓存 |
| 上下文与继续会话 | `GET /api/:platform/sessions/:id/context`、`GET|POST /api/sessions/:sessionId/compose` |
| 会话生命周期与记忆 | `POST /api/:platform/sessions/:id/archive`、`/restore`、`/memory-preview`、`/memory-archive`；`DELETE /api/:platform/sessions/:id` |
| Attention 与介入 | `/api/attention`、`/api/attention/:id/handoff`、`/api/attention/:id/target`、`/api/attention/prompt/optimize`、`/api/attention/:id/interventions`、`/api/attention/interventions/:handoffId/send` |
| Work Item | `/api/work-items`、`/api/work-items/events`、`/api/work-items/:id/history`、`/advance`、`/api/work-items/:id/approvals/:handoffId/approve`、`/merge`、`/split` |
| 聚合分析与工具审计 | `GET /api/insights`、`GET /api/tools/audit` |
| Token 用量 | `GET /api/usage/daily` |
| Prompt 与资产库 | `/api/prompts`、`/api/library` |
| LLM 设置与评估 | `GET|PUT /api/settings/llm`、`/api/evals` |
| 语音 | `/api/settings/voice`、`/api/voice/voices`、`/api/voice/speak` |
| 备份 | `POST /api/backup`、`GET /api/backup/status` |
| 导出 | `GET /api/:platform/sessions/:id/export?format=md\|html`、`GET /api/otlp/:platform/:sessionId` |
| 健康检查 | `GET /health` |

提示词库仅读取普通 Markdown 文件，会跳过链接文件。安装目标是链接，或重命名会覆盖已有命令时，服务返回 HTTP 409。请改用普通文件和目录，或选择其他名称。

服务按来源 IP 分别计算每分钟的请求次数。提示词库允许读取 120 次、Fabric 导入 6 次、其他写入和操作共 60 次。备份状态允许查询 120 次，手动备份允许执行 6 次。收到 HTTP 429 时，请按 `Retry-After` 指定的秒数等待后重试。

**手动介入**以用户请求为准，会话状态仅供参考。选定目标后，先补充必要信息并确认最终文本。AgentXRay 在本机创建交接记录，通过 Codex 或 Claude Code 的原生会话通道发送。

**工作项推进**使用 `sessionTasks` 指定的 OpenAI 兼容模型，未指定时使用当前配置。主动推进和后续监听到的回合会将经过筛选、限长和脱敏的工作项摘要及目标会话片段发送给该模型。没有可用模型时停止推进，决策过程不会自动启动命令行代理。设置 `AXR_TURN_WATCH=0` 可关闭后续自动推进。

**审批**由 AgentXRay 在本机执行。只有证据可核对、风险低的常规实现步骤可以自动发送。证据不足、结果格式错误、目标冲突和高风险操作都需要人工复核。审批时按返回的 `approval_url` 和 `required_fields` 提交确认文本、目标、工作项与会话快照版本以及防重复发送的幂等键。目标或快照变化时拒绝发送，投递结果不明时先检查目标会话。

## 技术架构

- **数据层**：Express 服务 + 平台适配器注册表；SQLite FTS5 搜索索引、日粒度用量索引、生命周期元数据、Work Item、介入记录和只读任务缓存。
- **前端**：React + Vite；SSE 跟随写入，列表与详情定期对账。
- **分析层**：纯函数生成 Trace、上下文、任务和统计；可选 LLM 后端只用于需要语义判断的功能。
- **测试**：Node 内置测试运行器；测试使用临时 `HOME` 和合成 fixture，不读取真实会话。

## 开发

```bash
npm ci
npm test
npm run build:ui
```

新增平台通常包含两部分：

1. 在 `lib/platforms/<name>.js` 实现 list / find / parse / normalize。
2. 在 `lib/platforms/index.js` 注册适配器与 capabilities。

搜索、watch、导出、任务和统计会通过统一注册表解析平台，避免为每个功能重复接入。

## 文档

- [项目指令](AGENTS.md)
- [Roadmap](docs/ROADMAP.md)
- [桌面宠物壳](desktop/README.md)
- [宠物状态设计](docs/pet-state-prd.md)
- [宠物壳设计](docs/pet-shell-design.md)

## License

[MIT](LICENSE)
