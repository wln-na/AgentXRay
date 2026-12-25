# AgentXRay 项目指令

## 项目边界

AgentXRay 是本地优先的 coding-agent 会话检查器。它读取多个 Agent 的本地会话日志，提供会话浏览、搜索、Trace、任务分析、Prompt 资产、Attention 和 Work Item 工作流。

服务端默认监听 `127.0.0.1:3800`。会话检查、搜索和分析只读平台原始日志。用户明确发送介入请求时，Codex 和 Claude Code 适配器会向目标会话写入请求。AgentXRay 的索引、分析结果、任务状态、介入记录、Prompt 资产、备份和语音缓存默认写入 `~/.agentxray/`。

## 目录职责

- `server.js` 负责 Express 应用、静态资源、路由挂载和服务生命周期。
- `lib/` 保存服务端业务逻辑、平台适配器、数据契约、缓存和路由。
- `lib/platforms/` 保存各平台的 list、find、parse、normalize 和能力声明。
- `lib/routes/` 只负责请求参数校验、调用业务模块和组织响应。
- `lib/contracts/` 保存 API 输入输出契约。改动 API 响应时同步检查这里和前端 API 类型。
- `frontend/src/` 保存 React + Vite 前端。`frontend/dist/` 是构建产物。
- `desktop/` 是独立的 Electron 桌面宠物子包，有自己的依赖和验证命令。
- `test/` 保存 Node 内置测试、合成会话 fixture 和前端纯逻辑测试。
- `docs/` 保存公开说明、设计文档和经过筛选的验证材料。临时研究、运行日志和本地截图放在被忽略的目录中。
- `screenshots/` 保存中英文 README 共用的公开截图。界面变动后，用当前前端和合成数据重截，并核对两份 README 的图注。

## 平台适配约定

新增或修改平台时，需要同时检查以下位置：

1. `lib/platforms/<name>.js` 的发现、读取、解析和归一化逻辑。
2. `lib/platforms/index.js` 的注册信息和目录解析。
3. `lib/platforms/capabilities.json` 的 search、context、backup、spawn、watch、open、send 能力。
4. 相关测试、`frontend/src/views/frameworks/data.ts` 和中英文 README。

平台能力存在差异。发送介入目前只适用于 Codex 和 Claude Code。新增能力前先确认适配器和路由都能支持该操作。

## 开发约定

- 以项目现有 Biome 配置为准，JavaScript、TypeScript 和 CSS 使用 2 空格缩进，单行宽度 120。
- 函数支持类型注解时补充类型注解。服务端 JavaScript 继续遵循现有 JSDoc 和模块风格。
- 新功能和 bug 修复需要补充或更新测试。
- API 改动同步检查 `lib/contracts/`、`frontend/src/api/`、演示路由和相关 UI。
- 修改平台、路由、导航或用户可见能力后，同步检查 `README.md`、`README.zh-CN.md` 和帮助内容。
- 使用临时 `HOME` 和合成 fixture 运行测试，避免读取或写入真实会话。
- 复用已有模块和数据契约，避免为单个平台重复实现公共流程。

## 数据和安全

- 真实会话、个人路径、密钥、访问令牌、LLM 配置、运行日志、数据库、语音缓存和本地 Agent 状态禁止进入公开仓库。
- 只提交合成 fixture、脱敏截图和不含个人信息的示例配置。
- README 示例使用占位路径、占位模型和占位凭证，不写入真实 API key、主机名或个人目录。
- 修改导出、Prompt、LLM、语音或介入发送逻辑时，检查外发文本、密钥遮蔽和本地持久化范围。

## 验证命令

修改后按影响范围运行：

```bash
npm test
npm run lint
npm run build:ui
npm --prefix desktop run verify
git diff --check
```

文档只读修改至少运行 `git diff --check`，并核对文档中的平台数量、路由、能力矩阵、Node.js 版本和链接。

## 发布与历史版本清理

仅在用户要求发布时执行。每个部署目标独立保留两个版本：**当前运行版和上一个可回滚版**。

1. 发布前记录服务实际运行的版本目录，作为回滚版本。构建前端后，使用 `scripts/deploy.py` 发布到指定目标。
2. 确认服务已切换到新版本，健康检查、合成会话检查和前端校验全部通过后，再清理上上个版本及更早的历史版本。发布失败、发生回滚或无法确认保留版本时，不清理。
3. 仅清理目标机器 `~/.local/share/agentxray/releases/` 下经发布清单确认的旧版本直属目录。删除前逐个核对绝对路径，排除符号链接、正在使用的目录和回滚版本。不要仅按目录名或修改时间推断版本顺序。
4. 不删除服务配置备份、用户数据或凭证。清理后复查服务状态，报告保留和清理的版本；无法安全清理的目录须说明原因。

## Git 工作区

保留已有未提交改动。默认不执行 reset、clean、stash、提交、推送或发布。需要提交时使用 Conventional Commits，并在提交信息中说明原因。
