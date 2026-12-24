# agent-xray-pet — AgentXRay 桌面状态宠物壳

macOS 上一个**透明、无边框、置顶、可点击穿透**的常驻小窗，用像素动画 + 气泡实时反映
AgentXRay 后端（`127.0.0.1:3800`）推送的 agent 状态（idle / thinking / working / done /
waiting_input / error）。气泡展示「注意力」默认事项；点击卡片打开对应事项，点击宠物跳回当前原会话。

> 本项目是**独立子包**（N4）：Electron 只进本包的 `optionalDependencies`，绝不进根包
> `agent-xray` 的 `dependencies`/`files`。根 `npm test` 只覆盖不依赖 Electron 的纯逻辑层。

## 目录结构（三层边界）

| 目录 | 是否 `require('electron')` | 是否可 `node --test` |
|---|---|---|
| `lib/*.js` | 否（纯逻辑） | 是 |
| `main.js` / `preload.js` | 是（Electron 胶水） | 否（GUI 手动验收）；**桥接契约**由 `test/pet-shell-bridge.test.js` 静态校验 |
| `renderer/*` | 否（只用 `window.pet` + Canvas） | 否（DOM 手工验收） |

可见性仲裁是纯逻辑（`lib/visibility.js`）：`userHidden`（用户收起）× `fullscreenHidden`
（全屏让位）任一为真即隐藏，互不覆盖。

## 安装

```bash
cd desktop
npm i            # 会尝试安装可选依赖 electron（^44）
npm run verify   # 无 GUI 自检：加载 lib/* 纯模块跑冒烟，全部 PASS 即退出码 0
```

说明：

- `electron` 放在 `optionalDependencies`，**下载失败（离线/沙箱）不会阻断 `npm i`**。
  本包**没有**运行时 `dependencies`——SSE / open-session 全用 Node 内置 `http`/`child_process`，
  renderer 用原生 DOM/Canvas，零构建。
- 根包**不**把本目录设为 npm workspace：根 `npm i` 不应被拉去装 Electron。

## 运行

```bash
cd desktop
npm start        # = electron .（需要已成功安装 electron）
```

`main.js` 会在启动时创建唯一 BrowserWindow，并：
- 以 HTTP+SSE 连 `AGENTXRAY_PET_HOST:AGENTXRAY_PET_PORT`（默认 `127.0.0.1:3800`）；
- 装配纯逻辑模块（`lib/*`）——它们把「时间 / 网络 / 子进程 / 文件系统」做成可注入依赖；
- 通过 `preload.js` 暴露的 `window.pet` 桥与 renderer 通信。

### 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `AGENTXRAY_PET_HOST` | `127.0.0.1` | 后端 host |
| `AGENTXRAY_PET_PORT` | `3800` | 后端端口 |
| `AGENTXRAY_PET_DIR` | `~/.agentxray/pet` | 壳自身状态目录（窗口位置、日志） |
| `AGENTXRAY_PET_PETS_DIR` | `~/.agentxray/pets` | 用户皮肤根目录 |
| `AGENTXRAY_PET_PACK` | 空 | 指定皮肤名或绝对路径（最高优先级） |
| `AGENTXRAY_PET_EXEC` | 空 | LaunchAgent 覆盖可执行文件（打包/自定义路径） |
| `AGENTXRAY_PET_NODE` | 空 | own-server 模式下 spawn `server.js` 用的 node 可执行（**最高优先级**候选，见下节）。原生模块 ABI 不匹配时指向系统 node |
| `AGENTXRAY_PET_NO_WATCHDOG` | 空 | `1` 时关闭看门狗（调试） |
| `AGENTXRAY_PET_DEBUG` | 空 | `1` 时调快全屏轮询并输出详细日志 |
| `AGENTXRAY_PET_SCREENSHOT_VISIBLE` | 空（=保护开） | `1` 时**允许被截到**（关闭截屏内容保护） |
| `AGENTXRAY_PET_HOTKEY` | `CommandOrControl+Shift+H` | 显示/隐藏宠物的全局快捷键；置空或 `off` 则不注册 |

### own-server 模式的 node 解析顺序（`lib/node-exec.js`）

`process.execPath` 在 Electron 下是 **Electron 二进制**，直接 spawn 会启动一个 App 而非脚本；
即便注入 `ELECTRON_RUN_AS_NODE=1`，用 Electron 内置 Node 去 `require` 为本机 Node 编译的原生模块
（根包 `better-sqlite3`）也大概率 **ABI 不匹配 → 启动即崩 → 看门狗反复重启 → giveup**。因此启动
被监督的 `server.js` 时按以下顺序选 node（**命中即止**，纯函数 `resolveNodeExec({env,execPath,whichImpl,existsImpl})`）：

| 序 | 候选 | `source` | 附加 |
|---|---|---|---|
| ① | `AGENTXRAY_PET_NODE`（存在性校验） | `env` | — |
| ② | `which node`（PATH 下真实 node） | `which` | — |
| ③ | `process.env.npm_node_execpath` | `npm` | — |
| ④ | `process.execPath`（Electron，**回退**） | `electron` | 注入 `ELECTRON_RUN_AS_NODE=1` + **打印 warning** |

- 前三者若命中，**不**注入 `ELECTRON_RUN_AS_NODE`；仅第 ④ 条这一 Electron 回退才会注入并告警。
- 不猜测 nvm / Homebrew 等具体路径——只走上面四条。
- 被监督 server 的 **stdout → `~/.agentxray/pet/pet.log`**，**stderr → `~/.agentxray/pet/pet.err.log`**
  （追加写、全量），同时把**前 40 行**实时打到 `[pet:main] [server:out] / [server:err]` 日志
  （避免刷屏；排查崩溃时不再零线索）。

## LaunchAgent（开机自启）

```bash
cd desktop
npm run install-agent      # 写出 ~/Library/LaunchAgents/com.agentxray.pet.plist 并 launchctl load
npm run uninstall-agent    # launchctl unload + 删除 plist
```

- plist 路径：`~/Library/LaunchAgents/com.agentxray.pet.plist`（标签 `com.agentxray.pet`）。
- 日志：`~/.agentxray/pet/pet.log`、`~/.agentxray/pet/pet.err.log`。
- **护栏**：若 installer 由**纯 Node** 运行（`process.execPath` 是 `node`）且未设
  `AGENTXRAY_PET_EXEC`，安装会被**拒绝**并打印 warning——因为 `node main.js` 会因
  `require('electron')` 失败而崩溃。此时应改用 Electron 运行安装，或设置
  `AGENTXRAY_PET_EXEC=/path/to/Electron`。
- 打包模式：`AGENTXRAY_PET_MODE=packaged`（可搭配 `AGENTXRAY_PET_APP_BUNDLE`）。

## 皮肤包格式（P4，`~/.agentxray/pets/<name>/`）

把一套自定义动画丢进 `~/.agentxray/pets/<name>/`，宠物会自动换装；换装失败会**回退内置
像素动画**，绝不崩溃。目录约定：

```
~/.agentxray/pets/<name>/
├── pet.json                 # 清单（见下）
└── frames/
    ├── idle/*.png           # 文件名自然序即播放顺序
    ├── thinking/*.png
    ├── working/*.png
    ├── done/*.png
    ├── waiting_input/*.png
    └── error/*.png
```

`pet.json` 字段：

```jsonc
{
  "name": "我的皮肤",        // 必填，1–64 字
  "version": 1,             // 可选整数，默认 1（本设计只认 1）
  "fps": 8,                 // 必填，1–60
  "loop": true,             // 可选布尔，默认 true
  "scale": 2,               // 可选整数 1–8，默认 2（像素放大倍数）
  "anchor": { "x": 0.5, "y": 1.0 },  // 可选，帧内锚点，各 0–1
  "states": {               // 可选；键必须是 6 态之一，未知键仅告警
    "working": {
      "dir": "frames/working",  // 可选，默认 "frames/<state>"；禁止 .. 逃逸
      "fps": 12,                // 可选，覆盖全局
      "loop": true,             // 可选，默认继承全局
      "pingpong": true          // 可选布尔，默认 false（往复播放）
    }
  }
}
```

优先级：`AGENTXRAY_PET_PACK`（校验通过）→ `~/.agentxray/pets/` 下最近修改的一套 →
按名字典序第一套 → 内置像素动画。某 state 无帧文件即视为「未覆盖」，该 state 回退内置。

## 渲染层桥：`window.pet` 与 IPC 通道

renderer（`file://`，`contextIsolation:true` / `nodeIntegration:false` / `sandbox:true`）**只有**
`window.pet` 一个出口，由 `preload.js` 经 `contextBridge` 暴露：

| `window.pet` | 方向 | 载荷 / 返回 |
|---|---|---|
| `getInfo()` | renderer → 主（invoke） | `{host,port,geom,grid,states,skin,debug,workItems}`；`skin={manifest,frames,source,name}` |
| `openWorkItem({workItemId})` | renderer → 主（invoke） | 校验当前事项 ID，打开固定的注意力深链 |
| `onWorkItems(cb)` | 主 → renderer（`pet:work-items`） | `{revision,items}`，有序显示字段投影 |
| `openSession({platform,sessionId,agent})` | renderer → 主（invoke） | `OpenSessionResult`（`{ok,action,detail}` 或 `{ok:false,error,fallback}`） |
| `setInteractive(bool)` | renderer → 主（invoke） | pointer 是否在热区；主进程去抖后调 `setIgnoreMouseEvents` |
| `drag({phase:'start'\|'end'})` | renderer → 主（invoke） | 拖动移动窗口（主进程按屏幕光标增量 `setBounds`） |
| `toggleVisible(visible?)` | renderer → 主（invoke） | `{visible,userHidden}`；宠物上的「隐藏」按钮用，省略参数 = 取反 |
| `onState(cb)` | 主 → renderer（`pet:state`） | `{state,platform,sessionId,agent,bubble,updatedAt}` |
| `onStatus(cb)` | 主 → renderer（`pet:status`） | `{connected}` |
| `onFullscreen(cb)` | 主 → renderer（`pet:fullscreen`） | `{hidden}`（全屏让位，动画循环暂停） |
| `onVisible(cb)` | 主 → renderer（`pet:visible`） | `{visible,reason}`（用户主动隐藏/显示） |
| `onOpenResult(cb)` | 主 → renderer（`pet:open-result`） | `OpenSessionResult`（短暂气泡反馈） |
| `getVoice()` | renderer → 主（invoke） | `{enabled}`，当前共享开关 |
| `setVoice(bool)` | renderer → 主（invoke） | `{enabled}`；写服务端并广播，失败时回滚 |
| `speak(text)` | renderer → 主（invoke） | 主动说一句（试听用），返回 `{ok,engine}` |
| `onVoice(cb)` | 主 → renderer（`pet:voice`） | `{enabled}`（任一侧改了开关都推） |
| `onVoiceSpeak(cb)` | 主 → renderer（`pet:voice-speak`） | `{audio?,text}`；`audio` 是 mp3 的 `data:` URL，缺省时渲染层退回 `speechSynthesis` |

IPC 通道命名：`ipcMain.handle` = `pet:get-info` / `pet:open-work-item` / `pet:open-session` / `pet:set-interactive` / `pet:drag` / `pet:toggle-visible` / `pet:voice-get` / `pet:voice-set` / `pet:voice-speak`；
`webContents.send` = `pet:state` / `pet:work-items` / `pet:status` / `pet:fullscreen` / `pet:visible` / `pet:open-result` / `pet:voice` / `pet:voice-speak`。
**主进程不接受 renderer 传入的任意 URL/命令**（`open-session` 只接受 `{platform,sessionId,agent}`，路径由 `buildOpenRequest` 组装）。

## 语音播报（与浏览器共用一个总开关）

语音开关**只有一份**，存在服务端 `~/.agentxray/voice.json`（`lib/voice-settings.js` 是唯一写入方，
`AGENTXRAY_VOICE_SETTINGS_FILE` 可覆盖路径）。这么设计的原因：浏览器前端的状态在 localStorage（按 origin 隔离），
桌宠跑在 `file://`（`Origin: null`），两边天然看不到对方的 flag，共享状态只能落在服务端。

| 入口 | 位置 | 行为 |
|---|---|---|
| 浏览器 | 顶栏平台筛选右侧的「语音」药丸 | 点击开关；15s + `focus` 轮询与服务端对齐（`useVoiceSettingsSync`） |
| 桌宠 | 宠物左侧常驻圆形喇叭按钮 | 绿色背景和声波表示开启，灰色背景和斜杠表示关闭；保存时显示转圈，失败后恢复状态并提示重试；每 15s 对账一次（`startVoiceSync`） |

提示气泡直接读取 `GET /api/work-items`，与「注意力」默认查询使用相同的事项、优先级顺序、
低置信度过滤及归档规则。气泡仅投影标题、事项类型、平台、优先级和原因，不重新计算业务规则。
合并事项保留为一张卡片；部分关联会话归档时是否可见，由同一个后端接口决定。

收起时最多叠放 3 张卡片，接口第一项完整显示在最前；展开后按接口顺序从上到下显示最多 5 张，
屏幕较矮时自动减少卡片数量。卡片点击进入对应注意力事项，在该页使用现有归档/恢复操作；
气泡不再提供独立的会话忽略按钮。右脚徽标显示默认事项总数（超过 99 显示 `99+`）。
宠物空闲时仍显示事项；实时动画、声音播报和宠物本体跳回会话继续使用 `/api/pet/state`。

归档、恢复、删除、合并和拆分的成功持久化通过现有事项 SSE 触发刷新（1 秒合并窗口）；
另保留每 30 秒对账及 SSE 重连刷新。接口失败保留最近一次成功快照，合法空列表才清空。
有序显示内容变化生成本地 revision，防止迟到的启动响应覆盖新推送。
关闭声音会立即停止当前播报。
隐藏宠物按钮与声音按钮使用一致的圆形彩色背景、描边和阴影，悬停时显示操作提示。
图标使用本地 SVG，统一圆角线条与双色渐变细节；声音开启为双声波，静音和隐藏为斜杠图标。

- 打开开关会顺带说一句试听文案，确认引擎可用。
- 关掉开关会连带把 `auto`（读新回复）清成 `false`，避免留下「关着但 auto=true」的潜伏状态。
- 播报策略在纯模块 `lib/voice-cue.js` 里，**念的是消息内容而不是阶段名**：用户想听的是助手说了什么，
  「开始思考」「正在处理」只是报进度。具体规则：
  - 只对 `done` / `error` 开口——`deriveState()`（`lib/pet-state.js`）给这两种状态的 `bubble` 就是
    最后一条助手回复 / 报错文本，主进程直接念它（`cleanForSpeech` 会先剥掉代码块、行内代码标记、链接地址）；
  - `thinking`（思考中…）/ `working`（正在调用 bash）/ `waiting_input`（需要你的输入）的 `bubble` 仍是过程描述，
    一律静音；`waiting_input` 的内容在 `done` 那一刻已经念过，不重复；
  - `idle` 永不播报，会话回到空闲是常态；
  - 去重键是 `会话:内容`，所以同一句话只念一次，同一会话产生新内容会再念一次；
  - 两次开口至少间隔 `VOICE_MIN_GAP_MS`（1.2s），避免多个会话同时收尾时念成一串。
- 合成在服务端（Edge 神经音色，`POST /api/voice/speak`），播放必须在渲染层（只有页面里有 `<audio>`）；
  默认“固定 Edge”，合成或播放失败时显示提示并结束本条播报；选择“允许降级”后才尝试 `speechSynthesis`，并提示音色可能变化。`index.html` 的 CSP 是 `default-src 'none'`，
  所以音频字节以 `data:` URL 从主进程传过去，而不是渲染层自己发请求。

### 音色 / 语速 / 语调

`~/.agentxray/voice.json` 里除开关外还存 `name`（Edge 音色 id）、`rate`（`±N%`）、`pitch`（`±N Hz`）和
`fallbackPolicy`（`edge-only` / `allow-browser`，缺省及旧配置迁移为 `edge-only`），
浏览器设置面板和桌宠共用这一份，桌宠每 15s 对账时一起拉。

策略和音色在加入播放队列时固定，修改设置只影响之后加入队列的播报。系统降级不会改写所选 Edge 音色。

**语调为什么存在**：同一段文字、同一个音色，只调语速听感仍然是平的；`<prosody pitch>` 是让一句话
有起伏的最便宜手段（`+0Hz` 是音色本身的基调，`±10Hz` 是「更暖/更亮」而不是换人）。

**兜底为什么要挑音色**：旧实现只设 `utter.lang = 'zh-CN'`，等于把音色交给系统默认——macOS 的
中文默认是 `Tingting`，几十年前的拼接音色（实测比 `Sandy` 慢约 30%，24 段对数谱失真 0.336 vs 0.269）。
「兜底语音很僵硬」主要来自这里。现在 `desktop/lib/browser-voice.js` 与
`frontend/src/lib/browserVoice.ts` 用同一套规则主动挑（`Sandy`/`Flo`/`Shelley`/`Eddy` 优先，
`Tingting`/`Meijia` 永不选，没有合适的就返回 `null` 交给系统），并把语速/语调换算成
`SpeechSynthesisUtterance` 的倍率（`±N%` → `1+pct/100`，`±N Hz` → `1+hz/200`）。
两份实现由 `test/browser-voice.test.js` 逐例比对，改规则时漏改一边会当场红。

## 后端两种模式（看门狗）

- **external-server**（用户已自行起服务）：启动时探测 `3800` 已占用 → 不 spawn，`childAlive` 恒 `true`；
  liveness 来自 SSE 帧 + 周期 `GET /api/version`。假死仍判定，重启动作退化为「重建 SSE + 重试 HTTP」。
- **own-server**（只想要宠物）：探测到 `3800` 未占用 → 用 `resolveNodeExec` 选出的 node
  `spawn(<node>, ['<repoRoot>/server.js'])`（stdout/stderr 接管道落盘，见上）；
  `childAlive` = 子进程未退出。崩溃/假死/启动即崩 → 退避重启，连杀到 `maxRestarts=5` → giveup（托盘提示）。
- `AGENTXRAY_PET_NO_WATCHDOG=1` 可整体关闭看门狗。renderer 进程崩溃**不走**看门狗：`render-process-gone` 直接重载窗口。

## 显示 / 隐藏宠物（含截屏保护）

宠物窗有两个**互不覆盖**的隐藏来源，由纯模块 `lib/visibility.js` 仲裁
（`resolveVisibility({userHidden, fullscreenHidden})`）：任一为真即隐藏，某个来源解除只解除自己那一票。

| 入口 | 行为 |
|---|---|
| 宠物左脚边的圆钮（鼠标进入窗口时淡入，「眼睛+斜杠」图标） | 收起宠物；动画循环同时停掉 |
| 托盘菜单「隐藏宠物 / 显示宠物」 | 同左，标签随当前状态切换（macOS 点托盘图标先弹这个菜单） |
| 托盘图标单击 | 直接切换（macOS 上通常被菜单接管，以菜单为准） |
| 全局快捷键 `CommandOrControl+Shift+H` | 切换可见性；注册失败只打日志，托盘仍可用 |
| 全屏自动隐藏（`lib/fullscreen.js` 判定） | 进全屏让位；**用户此前主动收起的，退出全屏也不抢回来** |

- 收起后窗口点不到，靠**托盘菜单**或**快捷键**叫回来（`AGENTXRAY_PET_HOTKEY` 可自定义或置空）。
- 「显示」在全屏自动隐藏期间不会生效（别人在全屏，宠物不该跳出来），属预期。

### 截屏 / 录屏不拍到宠物

窗口创建后立即 `win.setContentProtection(true)`（macOS 即 `NSWindowSharingNone`）：
**⌘⇧3 / ⌘⇧4 / ⌘⇧5 截屏、录屏、屏幕共享画面里都不会出现宠物**，下层桌面照常被拍到。
默认开启，三条通道可改：

- 托盘菜单勾选项「截屏/录屏时不拍到宠物」（运行时切换）；
- `AGENTXRAY_PET_SCREENSHOT_VISIBLE=1` 启动即关闭保护（宠物会被截到）；
- 代码里 `main.js` 的 `applyContentProtection()`。

> 边界：这是「窗口不参与系统合成」的礼貌约定，绝大多数截屏/录屏工具（含系统自带的）都遵守；
> 少数走私有 API 的应用（如某些远控、部分游戏 overlay）可能绕过，无法 100% 保证。

## 桌面壳 GUI 手动验收清单（需有人机环境执行）

本仓库 CI / 沙箱**无 GUI、装不了 Electron**，以下行为只能由有桌面环境（macOS）的一方手动执行。
每条给出「操作步骤 + 期望现象」。沙箱侧的替代验证见文末「无 GUI 环境的验证降级路径」。

### 1. 透明置顶
- **步骤**：`cd desktop && npm i && npm start`；把任意 App 窗口拖到宠物下方。
- **期望**：出现无边框、背景透明的小窗；宠物像素可见，其**透明区域**能透出下层应用；
  窗口始终浮于其它窗口之上（`alwaysOnTop('screen-saver')`）；Dock 无图标（后台应用，仅托盘）。
  关掉/重开仍在原位置（持久化于 `~/.agentxray/pet/window-state.json`）。**接了副屏时，位置按
  保存时的屏幕还原**（副屏被拔掉才会退回最近的一块屏）。

### 2. 点击穿透 + 热区可点（**仅 macOS**）
- **前置**：`forward:true` 的 mousemove 转发是 **macOS 特有语义**。非 macOS 一律**不做穿透**，
  窗口保持可交互（否则 renderer 收不到 pointer → 热区永不触发 → 宠物永久点不动），启动时打一条
  `非 macOS：不做点击穿透…` 日志。以下步骤需在 macOS 执行。
- **步骤 A**：把鼠标移到宠物**本体之外**的透明区域，点击。
- **期望 A**：点击**穿透**到下层应用（下层响应），宠物不拦截。
- **步骤 B**：把鼠标移到宠物本体（或气泡）上，点击。
- **期望 B**：宠物被点中（触发「跳回会话」，见第 5 条）；鼠标移开即恢复穿透。
- **步骤 C（安全阀）**：① **先点击宠物使其获得焦点**，再按 `Esc`；② 点其它窗口使宠物失焦；
  ③ 静置满 5s 后再点。
- **期望 C**：三者都会强制恢复穿透（点回下层应用），不会卡在可交互态。
  Esc 走 **renderer 本地 keydown**（非全局快捷键）——必须窗口已获焦点才生效，因此要先点一下宠物。
- **步骤 D（拖动）**：按住鼠标**左键**拖动宠物（位移超过 5px 才进入拖拽；原地松开 = 点击跳回会话）。
- **期望 D**：窗口跟随移动；松手后位置持久化；**可以拖到副屏**（跨屏过程连续、不会卡在主屏边缘），
  重开仍留在副屏。
- **坐标说明**：`x` 上限是**「屏宽 − 300」**而不是屏宽——Electron 的窗口坐标是逻辑点（Retina 上
  物理像素是它的 2 倍），且 300pt 宽的窗口必须整个落在屏内。本机实测屏宽 1470pt，所以 x ∈ [0, 1170]。

### 3. 显示 / 隐藏按钮 + 截屏保护（新增）
- **步骤 A**：鼠标移进宠物窗（不必点到宠物本体）→ 宠物**左脚边**淡入一个圆形按钮（眼睛+斜杠）；点它。
- **期望 A**：宠物窗消失，动画循环停止（日志 `[pet:main] 隐藏宠物（user）`）；宠物**不再被点开**。
- **步骤 B**：点托盘图标 → 菜单首项变成「显示宠物」；点它（或按 `⌘⇧H`）。
- **期望 B**：宠物回到原位；日志 `[pet:main] 显示宠物（user）`。收起期间按一下宠物原位置的透明区**不应**有任何反应。
- **步骤 C（互不覆盖）**：先按隐藏按钮收起宠物 → 进入一个全屏 App → 退出全屏。
- **期望 C**：退出全屏后宠物**仍然隐藏**（不会自己冒出来）；再从托盘「显示宠物」才出现。
- **步骤 D（截屏）**：宠物可见时按 `⌘⇧4` 框选宠物所在区域（或 `⌘⇧3` 全屏），看截图。
- **期望 D**：截图里**没有宠物**，宠物原来的位置显示的是下层桌面/窗口；勾掉托盘里的
  「截屏/录屏时不拍到宠物」后重截，宠物会出现在图里。

### 4. 全屏自动隐藏
- **步骤**：先在「系统设置 → 隐私与安全性 → 辅助功能/自动化」给本 App 授权；进入任一全屏应用；再退出全屏。
- **期望**：进入全屏 → 宠物**自动隐藏**；退出全屏后**约 1.5s 恢复**（恢复去抖）。
- **未授权时**：**不隐藏、控制台仅首次告警一条**，主功能（穿透/跳回）不受影响。

### 5. 点击跳回终端 / App
- **步骤**：先让后端进入 `waiting_input`/`working`（如在 Claude Code 里制造一次等待确认）；点宠物本体。
- **期望**：CLI 平台 → 新开 iTerm2/Terminal 窗口并 `resume` 该会话；GUI 平台 → 深链/唤起对应 App。
  若失败且后端返回 `fallback`，则把 `path`/`command` **复制到剪贴板**并短暂提示。
  **任何时候都不向 agent 发送任何回复（N1）。**
- openclaw 会话会走 `/api/agents/:agent/sessions/:id/open`（与前端一致）。

### 6. 看门狗自拉（含「启动即崩」）
- **步骤 A（external 模式）**：先在根目录起后端（`node server.js`），再 `npm start` 起宠物；
  观察日志 `[pet:main] 检测到后端已在运行`。然后 `kill` 掉后端再重启它。
- **期望 A**：宠物不崩；自动重建 SSE；后端恢复后宠物继续更新。
- **步骤 B（own-server 模式）**：**不要**先起后端，直接 `npm start`；观察 `[pet:main] 已启动被监督的 server.js`。
  然后 `kill` 掉被监督的 server 进程。
- **期望 B**：约 2s 内出现 `[pet:watchdog] 重启（child-exited），退避 …`，随后自动拉起；
  连杀到 5 次 → `[pet:watchdog] 已达重启上限，放弃`，托盘提示「后端不可达」。
  被监督 server 的 **stderr** 可在 `~/.agentxray/pet/pet.err.log` 查看，且启动后**前 40 行**会实时
  打到 `[pet:main] [server:err] …`（崩溃时不再零线索）。
- **步骤 C（启动即崩回归）**：让被监督的 server 一启动就退出（或以 `AGENTXRAY_PET_EXEC` 指向一个立刻退出的脚本做等价验证）。
- **期望 C**：**首次 liveness 之前就崩**也会被判为 `child-exited` 并重启——不会永久静默（这是本批修复点）。

### 7. LaunchAgent 安装与卸载
- **步骤**：`npm run agent:install`（等价 `npm run install-agent`）；看 `ls -l ~/Library/LaunchAgents/com.agentxray.pet.plist`
  与 `launchctl list | grep com.agentxray.pet`；登出再登入。随后 `npm run agent:uninstall`。
- **期望**：plist 写出、`launchctl load -w` 成功、重登后自动拉起宠物；卸载后 plist 被删除、`launchctl list` 无该标签。
- **护栏**：若在纯 node 下执行安装，会打印 warning 并**拒绝安装**（退出码 1），**不写任何文件**。

## 无 GUI 环境的验证降级路径

- `npm run verify`：加载 `lib/*` 纯模块跑冒烟（config 默认值、SSE 分帧、buildFrame、
  decideWatchdog 含启动即崩、decideHidden、buildPlist、parseManifest、buildOpenRequest、
  resolveNodeExec 分支），输出 PASS/FAIL 并以退出码反映结果。
- 根仓库 `npm test`：`test/pet-shell-*.test.js` 只在**纯 Node** 下 require `desktop/lib/*`，
  不触碰 `main.js`/`preload.js`/`renderer/`。**透明/穿透/全屏/跳回/看门狗自拉**这些 GUI 行为
  只能在上面的人机清单里验证——沙箱仅能保证纯逻辑与装配契约。

## 默认外观：Codex 矢量吉祥物（`renderer/codex-pet.js`）

内置像素动画（`lib/pixel.js`）已**不再作为默认外观**，只留作兜底。renderer 的绘制优先级：

1. 皮肤帧（`PetSpriteRenderer`，用户皮肤包校验通过时）；
2. **Codex 矢量吉祥物**（`CodexPet.draw`，默认）——蓝色云朵头 + 深色终端屏（青色 `>_`）+
   小身体肚皮 `>_`，全部 Canvas 路径绘制，零图片；6 态动画：idle 呼吸 / thinking 三点 +
   歪头 / working 打字光标小跳 / done 绿勾一蹦 / waiting_input 问号弹跳 + 青色光环 /
   error 红叉抖动 + 红色光环；
3. 内置像素动画（兜底，`CodexPet` 缺失或 state 非法时，绝不画空白）。

点击热区由 `CodexPet.hotTest`（椭圆近似吉祥物轮廓）承担；像素兜底路径沿用原
`PetPixel.hotZone`。气泡锚点跟随实际绘制者提供（`bubblePx`）。


### 气泡与注意力一致性验收

1. 打开「注意力」默认列表，确认气泡选取相同顺序的前 3 项；展开后对比前 5 项（受屏幕高度限制）。
2. 点击展开卡片，确认打开 `?view=attention&work_item_id=...` 对应事项。宠物空闲时卡片仍可操作。
3. 在注意力中归档最后一个活动关联会话，确认事项从两处默认列表移除；恢复后重新出现。
   同一事项仍有活动关联会话时，应保持默认可见；合并、拆分后对比接口返回的最终事项顺序。
4. 断开后端连接再恢复，确认没有清空最近快照或重复卡片；合法空列表应清除卡片及旧点击区域。

自动回归：`node --test test/pet-shell-*.test.js test/attention*.test.js test/work-item*.test.js test/triage*.test.js`。
