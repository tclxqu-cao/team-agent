# AgentRoam

[English README](README.en.md) · [快速开始](#快速开始) · [本地开发](#本地开发)

AgentRoam 把本机的 AI Agent、终端、文件和桌面放进同一个工作台。你可以组建多 Agent 协作群，在桌面端开始任务，再从浏览器、手机或平板继续；也可以直接接管终端和桌面，不必一直守在电脑前。

AgentRoam 统一管理会话、运行状态、历史记录、审批和任务队列，并把 Customer Agent、Codex、Claude Code、OpenCode、DeepSeek Harness、Qoder、ZCode、WorkBuddy、VS Code Copilot、Grok CLI、Antigravity CLI（AGY）、真实 Shell 与 AIHub 网页模型接到同一套界面中。

## 核心能力

### 统一会话：换设备，不换上下文

- **统一接入多种 Agent**：Customer Agent、Codex、Claude Code、OpenCode、DeepSeek Harness、Qoder、ZCode、WorkBuddy、VS Code Copilot、Grok CLI 和 Antigravity CLI（AGY）使用同一套会话接口。上层界面不需要关心底层是 ReAct、JSON-RPC、Agent SDK、Agent Client Protocol 还是本地 HTTP。
- **自动汇总原生历史**：发现各运行时已有的项目与历史会话，按工作目录归入统一工作区。即使会话最初是在 Codex 或 Claude Code 终端里创建的，也能回到 AgentRoam 中查看和继续。
- **完整的会话操作**：支持创建、恢复、分叉、重命名、归档、停止、运行中追加消息、权限审批和目标队列。
- **桌面、Web、手机接续**：多个入口连接同一个本地服务。页面断开不会自动终止正在执行的任务，重新连接后可以从事件快照和历史记录继续查看进度。
- **统一但不抹平差异**：每种 Agent 仍保留自己的模型、权限模式、工具事件和原生会话能力，AgentRoam 负责把它们整理成一致的操作体验。

### 我的 Bot

在 Web 控制台的 **我的 Bot** 创建 Bot，为每个 Bot 设置模型、指令、记忆和技能。每个 Bot 可以有多段对话，并把工作委派到选定项目中已配置的 Agent。支持配置可用引擎和委派审批方式，在对话里跟踪进度与结果。

### Agent 群聊：让多个 Agent 分工协作

为同一个项目选择一位群主和多名成员，把目标发到群里，由群主拆解任务、安排成员、处理依赖与并行，并组织结果交付。群聊可混用 Customer Agent、Codex、Claude Code、OpenCode、DeepSeek Harness、Qoder、ZCode、WorkBuddy、VS Code Copilot、Grok CLI 和 Antigravity CLI（AGY），也可以让同一种 Agent 以不同模型和职责加入多次，例如分别负责实现、评审和测试。

- **按成员配置**：分别选择 Agent、模型、名称和职责；职责留空时由群主分配。
- **查看协作进度**：群聊展示成员回复、任务状态和结果；等待依赖或工作目录空闲时显示排队原因。
- **随时调整任务**：运行中可以追加要求、回答 Agent 的提问，或停止当前讨论，再通过“继续协作”接续。
- **独立讨论与历史**：同一个群可以开启多轮“新讨论”，在成员列表下方重新打开历史。群配置、消息和任务记录保存在本地数据库，关闭页签或刷新页面后仍可查看。
- **直接查看产物**：消息中的文件路径可点击查看，长消息支持展开全文和收起。
- **群聊看板管理**：按群名、成员或工作目录搜索，打开、编辑或删除群。有进行中的讨论时，需要先停止协作，再修改群设置或删除群；群设置修改用于新讨论，已有讨论记录保留。

开始使用：

1. Web 控制台点击头像 → **配置顶部工具**，开启 **群聊看板**，再点击顶部的群聊图标；桌面端可直接从左侧进入 **群聊看板**。
2. 点击 **新增群聊**，选择工作目录，设置群主、成员、模型与职责，并按需调整最大并行数。所选 Agent 需已配置且可运行。
3. 进入群聊发送目标，查看成员执行与交付；后续可从看板或左侧协作群列表重新打开群，继续讨论。

### 远程终端：历史命令直接复用

AgentRoam 提供真实 PTY 终端和文件树，可在浏览器或手机上操作本机项目。终端支持多页签、工作目录跟随、断线重连、复制粘贴和移动端触控。

Shell 命令会在执行结束后自动进入历史记录，并保存工作目录、执行时间和退出状态。历史面板支持：

- 搜索、复制、删除历史命令；
- 点击历史项，把完整命令直接填回当前终端；
- 把常用命令置顶，之后单击即可执行；
- 新增、编辑、删除和拖动排序置顶命令；
- 默认提供 `codex`、`claude agents`、`opencode`、`agent-tui` 快捷入口。

常用的启动、构建、测试和运维命令不需要每次重新敲，也不需要在手机键盘上逐字输入。

### 远程桌面：从“看见”到“操作”

远程桌面使用 WebRTC 传输实时画面，并保留 JPEG 降级通道。完成设备配对和系统授权后，可以从 Web/PWA 查看并控制运行 AgentRoam 的电脑。

- 鼠标、键盘、触控、右键、拖动、快捷键和移动端软键盘；
- 多显示器切换，流畅 / 高清 / 原画三档画质；
- 全屏、手机横屏、画面缩放与双指手势；
- 控制权互斥，观看者不会同时抢占鼠标和键盘；
- macOS 14+ Apple Silicon 与 Windows 10/11 x64 原生远控链路；
- 当前控制者可开启双向语音：听到电脑系统声音，也能把手机或浏览器麦克风播放到电脑，并分别静音麦克风和扬声器。

远程桌面需要被控电脑保持在线，并授予对应的屏幕采集和输入控制权限。双向语音只在控制页面位于前台且当前设备持有控制权时工作。

### AIHub：网页模型也能进入 Agent Loop

AIHub 把已经登录的 AI 网页集中到 AgentRoam。当前内置 DeepSeek、Gemini、ChatGPT 和 Grok，也支持配置自定义站点。

- **多模型对比**：一次选择多个站点，同步发送文本或图片，并在同一工作台查看结果。
- **复用网页登录态**：由桌面端驱动真实浏览器页面，不要求为 AIHub Provider 再填写 API Key。
- **作为 Agent 模型使用**：AIHub 不只是一个网页分屏。它可以作为 Customer Agent 的模型 Provider，接收系统提示、会话历史、当前工作目录和最新消息，再把网页回复送回统一会话。
- **支持工具闭环**：网页模型可以通过受控 JSON 协议产生标准 `tool_call`，由 Agent Loop 执行 Bash、文件、Skill 等已注册工具，再把工具结果送回网页模型继续完成任务。
- **长回答恢复**：持续检测网页生成状态和“继续生成”，避免把思考过程、半截回答或未完成的工具调用误当成最终结果。

AIHub 的自动注入、回复抓取和 Agent Provider 能力需要桌面 App 在线，并且目标站点已经登录。

## 其他能力

- **文件工作区**：浏览目录、预览和编辑文件，终端与文件树共享当前项目上下文。
- **工具与扩展**：内置文件、搜索、代码编辑和 Shell 工具，支持 MCP、Skills 和 Plugins。
- **任务连续运行**：流式事件、审批、运行中追加消息、目标队列和断线恢复共同保证长任务可以持续执行。
- **安全远程访问**：一次性配对码、设备授权、可撤销 Token、HTTPS 隧道和终端单写者锁。
- **本地服务常驻**：macOS LaunchAgent 与 Windows Task Scheduler 可在登录后自动启动并在异常退出后恢复。

## 快速开始

通过 npm 体验已发布的预览版：

- Node.js `>= 22.22.0`
- macOS Apple Silicon，或 Windows 10/11 x64

```bash
npx agentroam@preview
```

在运行 AgentRoam 的电脑上，通过 `http://127.0.0.1:<端口>` 直接进入 Web 控制台。局域网和公网入口需要配对。默认尝试 Cloudflare HTTPS 隧道，失败或超时后回退到局域网访问。只需在本机或局域网使用时，运行 `npx agentroam@preview --local-only`。

安装 CLI 后，可用以下命令管理后台服务和已授权设备：

```bash
agentroam service status   # 查看后台服务、访问地址和授权入口
agentroam service url      # 查看当前访问地址
agentroam pair             # 为新手机或浏览器生成一次性配对
agentroam devices          # 查看已授权设备
agentroam service restart  # 重启后台服务
agentroam service logs     # 查看服务日志
```

需要安装为后台服务，或配置多设备、远程桌面权限时，请阅读 [AgentRoam 操作指南](docs/agentroam-operation-guide.md)。

## 工作方式

```text
桌面 App / Web / PWA / 手机
              |
      HTTP + SSE + WebSocket
              |
       AgentRoam 本地服务
        /        |        \
统一 Agent 会话  PTY/文件   远程桌面/AIHub
        |
Customer Agent / Codex / Claude Code / OpenCode / DeepSeek Harness
/ Qoder / ZCode / WorkBuddy / VS Code Copilot / Grok CLI / Antigravity CLI
```

`UnifiedSessionService` 和 Native Runtime Broker 负责统一发现、运行和恢复各类 Agent 会话；WebSocket 服务承载 PTY、文件控制、AIHub 中继和远程桌面信令；桌面端保留浏览器登录态、系统权限和其他设备原生能力。

## 本地开发

准备 Git、Node.js 22.22.0 或更高的受支持版本，以及 Bun 1.3.10。

```bash
git clone https://github.com/tclxqu-cao/team-agent.git
cd team-agent
bun install --frozen-lockfile
bun run dev
```

依赖通过 `bun.lock` 从 npm 官方源安装。桌面端首次启动会从 Electron 的 GitHub Releases 下载当前平台的二进制。通过代理访问 GitHub 时，可在启动前设置 `HTTPS_PROXY`。

`bun run dev` 会先构建工作区依赖、CLI 和 WebApp，再启动网关和桌面端。在同一台电脑上打开 `http://127.0.0.1:3000`，即可直接进入 Web 控制台。

也可以从仓库根目录分别运行：

```bash
bun run dev:server   # 构建依赖和 WebApp，启动网关
bun run dev:desktop  # 构建依赖并启动桌面界面，需要已有网关
bun run dev:webapp   # 启用 WebApp 热更新，默认使用 5175 端口并连接 3000 网关
```

需要用静态前端启动桌面端时，运行 `bun run --cwd packages/desktop start`。它会先构建桌面前端再打开 Electron。直接打开已生成的 macOS 开发版 App 时，如果静态前端缺失，App 会启动本机 Vite 来加载界面。

源码启动会加载可选的配对线路。点击桌面端「开启公网连接」或选择公网线路后，才建立中继。开发网关默认监听回环地址。要允许同一局域网的设备直接连接，可运行 `HOST=0.0.0.0 bun run dev:server`，远程设备仍需配对。

Cloudflare 线路可使用平台包自带的二进制或 PATH 中的 `cloudflared`。使用自建 HTTPS 中继时，设置 `AGENTROAM_HTTPS_RELAY_URL`。

也可以在仓库根目录生成数字配对码，再按页面和终端提示完成授权。

```bash
node packages/cli/bin/agentroam.mjs pair --data-dir ./packages/server --no-qr
```

若自行设置了 `AGENT_DATA_DIR`，将 `--data-dir` 指向同一个目录。使用 Codex 等引擎前，按需完成相应引擎的安装和登录。

### 检查与构建

```bash
bun run test   # Vitest
bun run lint   # TypeScript 检查
bun run build  # 构建工作区依赖、WebApp、网关和桌面端
```

## 主要目录

| 目录 | 职责 |
| --- | --- |
| `packages/server` | 本地网关、API、SSE、WebSocket 与设备配对 |
| `packages/cloud` | 账号、设备、云工作区、管理后台与中继 |
| `packages/desktop` | Electron 桌面客户端与系统集成 |
| `packages/webapp` | 浏览器与 PWA 客户端 |
| `packages/mobile` | Android 和 iOS 客户端，复用 WebApp |
| `packages/cli` | 命令行、后台服务、配对与隧道 |
| `packages/sdk` | AgentRoam 网页嵌入 SDK。新建会话默认使用 CA，可切换已有的其他引擎会话 |
| `packages/website` | 独立静态官网 |
| `packages/core` | 跨模块契约、平台策略、SQLite 连接和数据库升级 |
| `packages/shared` | 跨端契约和公共 UI |
| `packages/agents/ca-agent` | 自研 Agent 引擎、模型与工具、App Server、CLI、TUI 和本机专用 SDK（`ca-agent/sdk`） |
| `packages/agents/native-runtime` | 原生 Agent 适配器、会话发现与 Broker |
| `packages/capabilities/memory` | 记忆服务、关键词评分、SQLite 与外部引擎适配、本地运行时 |
| `packages/capabilities/channels` | 渠道协议与渠道实现 |
| `packages/capabilities/collaboration` | 群组、讨论、调度、协作数据存储、渠道绑定与会话分享 |
| `packages/capabilities/remote-desktop` | 远程桌面、键鼠控制、音视频传输、跨端界面及 macOS 和 Windows 原生组件 |
| `packages/capabilities/computer-use` | 电脑观察、操作与转发 |
| `packages/capabilities/phone-use` | 手机操作 Agent |
| `packages/capabilities/voice` | 语音识别与唤醒服务 |
| `packages/distribution` | 按平台组织 runtime、cloudflared 与 tailscale 分发包 |

## 相关文档

- [安装、多设备配对与远程授权](docs/agentroam-operation-guide.md)
- [Agent 接入与远程控制架构](docs/agent-integration-and-remote-control.md)
- [核心技术说明](docs/core-technology.md)
- [CLI 使用与发布说明](packages/cli/README.md)
