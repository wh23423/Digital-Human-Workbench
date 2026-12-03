<div align="center">

# 数字人工作台 · Digital Human Workbench

**一站式 AI 语音合成、数字人口播视频生成与 Agent MCP 自动化创作端**

*云端开箱即用 · 一键本地 GPU 部署 · HeyGen v3 精准控本 · 原生对接 Codex / Antigravity MCP*

[![React 19](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite 6](https://img.shields.io/badge/Vite-6-646cff?style=flat-square&logo=vite&logoColor=white)](https://vite.dev/)
[![Rust Launcher](https://img.shields.io/badge/Windows_Launcher-Rust_0.7MB-dea584?style=flat-square&logo=rust&logoColor=white)](./apps/launcher)
[![MCP Ready](https://img.shields.io/badge/Agent_MCP-13_Tools-047857?style=flat-square)](./apps/api/src/mcp)
[![Release](https://img.shields.io/badge/Release-v1.0.4-0369a1?style=flat-square)](https://github.com/wh23423/Digital-Human-Workbench/releases)

<br />

<img src="docs/screenshots/01-workbench-hero.png" alt="数字人工作台主界面实机渲染截图" width="100%" />

*真实运行渲染截图（1440×900 Retina）：顶部状态与配置合一栏 · 4 步流程导航 · 首屏直达 Breeze TTS 2 语音工作室 · 视口自适应 9:16 预览舞台与折叠硬件监控条*

</div>

---

## 核心亮点

### 1. 双擎语音工作室：云端免独显优先 + 一键本地 GPU 部署
- **开箱即用（Breeze 云端工作台）**：无需独立显卡，填入 API Key 即可使用云端音色库、音色设计、声音克隆与真人录音直用，内置实时积分余额与并发槽位监控。
- **一键本地部署（NVIDIA GPU）**：内置硬件实时体检（显卡、显存、内存、磁盘、Python 与国内镜像/HF 连通性检测），支持断点续传与幂等更新，让拥有 RTX 3060 12G+ 的创作者零门槛切换本地免费推理。
- **专业级口播表现力**：支持「音色设计 / 声音克隆 / 音色导演 / 真人录音」4 模式，内置中文副语言事件标签（`[笑]`、`[叹气]`、`[清嗓子]`、`[咳嗽]`）、语速停顿节奏坞、中英文标签冲突自动诊断与官方参数调优速查。

### 2. 数字人形象档案室 & HeyGen API v3 透明控本
- **统一形象管理**：上传人像图与参考音色即可建立本地形象档案，支持设为项目默认形象、一键同步 HeyGen 与一键绑定至声音克隆。
- **生成前明算每一分钱**：集成 HeyGen v3 计费预检，在点击生成前自动拆解总时长、每段向上取整计费秒数、消耗积分、美元估算与扣费后余额，杜绝黑盒扣费。
- **时间轴与字幕精调**：支持全程数字人口播 / B-roll 混剪双模式、4 通道参数网格以及按真实帧率计算的逐句字幕微调。

### 3. 原生 Agent MCP 控制面（13 项工具开箱即连）
- **双协议接入**：内置 Streamable HTTP（`/mcp`）与 stdio 桥接脚本，抽屉内一键复制 **OpenAI Codex** 与 **Antigravity** 客户端配置。
- **全链路可视化**：实时监控正在执行与历史完成的 MCP 工具调用、耗时、参数与结果，支持一键运行 Agent 基准评测，让 AI 助手直接完成配音、形象管理与视频生成。

### 4. 面向创作者的桌面级交互体验
- **Windows 原生轻量启动器**：基于 Rust（`tao` + `wry` WebView2）构建，打包产物仅 **0.71 MB**，双击即可自动拉起本地服务并呈现深色无边框窗口。
- **高效单屏工作流**：4 步流程锚点直达、准备区自动折叠让配音区首屏可见、右侧 9:16 竖屏舞台与 40px 硬件监控条自适应笔记本屏幕、所有抽屉支持互斥切换 / `Esc` 快捷关闭 / 滚动锁定 / 二段防误删确认。

---

## 实机渲染界面一览

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/02-avatar-and-assets.png" alt="形象档案室与素材库" width="100%" />
      <p align="center"><b>形象档案室 & 素材管理</b><br />一键管理默认数字人形象、同步状态与原始/生成素材分类筛选</p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/03-local-voice-studio.png" alt="本机 GPU 语音工作室与官方调优指南" width="100%" />
      <p align="center"><b>本机 GPU 语音工作室 & 官方调优指南</b><br />支持 4 种语音模式、副语言表演标签、节奏坞与内置官方参数速查</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/04-heygen-video-generation.png" alt="HeyGen 视频生成与计费预检" width="100%" />
      <p align="center"><b>Step 3 数字人视频生成 & HeyGen 计费预检</b><br />可视化绑定形象与配音、4 列通道配置、生成前精准预算成本</p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/05-agent-mcp-drawer.png" alt="Agent MCP 监视器与接入配置" width="100%" />
      <p align="center"><b>Agent MCP 实时监视器</b><br />13 项内置工具、实时调用日志与 Codex / Antigravity 一键接入配置</p>
    </td>
  </tr>
</table>

<div align="center">
  <img src="docs/screenshots/06-local-deploy-modal.png" alt="Breeze TTS 2 一键本地部署与硬件体检弹窗" width="88%" />
  <p><b>Breeze TTS 2 一键本地部署向导</b>：下载前展示显存/磁盘硬指标、自动体检本机环境与网络通道并支持断点续传</p>
</div>

---

## 系统架构

```mermaid
flowchart LR
  User["创作者 / AI Agent (Codex · Antigravity)"]
  Launcher["apps/launcher (Rust WebView2 桌面壳)"]
  Web["apps/web (React 19 + Vite 工作台 UI)"]
  API["apps/api (Express 4 API + MCP Server + SSE 硬件遥测)"]
  Worker["apps/render-worker (Remotion 渲染工作进程)"]
  Cloud["BreezeBlue Cloud API / HeyGen API v3"]
  LocalGPU["本地 Breeze TTS 2 GPU 服务 (一键部署)"]

  User --> Launcher --> Web
  User -. "MCP (HTTP / stdio)" .-> API
  Web --> API
  API --> Worker
  API --> Cloud
  API --> LocalGPU
```

| 模块路径 | 技术栈 | 核心职责 |
|---|---|---|
| [`apps/web`](./apps/web) | React 19 · TypeScript · Vite 6 | 创作端前端界面（双擎配音、形象档案、视频预览、MCP 监视器、本地部署弹窗） |
| [`apps/api`](./apps/api) | Node.js · TypeScript · SQLite | 核心后端 API、Breeze 云端/本地调度、HeyGen v3 编排、MCP 服务与 SSE 硬件监控 |
| [`apps/render-worker`](./apps/render-worker) | Remotion · Chromium | 竖屏视频合成、字幕渲染与多轨导出工作进程 |
| [`apps/launcher`](./apps/launcher) | Rust · `tao` · `wry` | Windows 原生桌面启动器（WebView2 封装，打包仅 0.71 MB） |
| [`packages/shared`](./packages/shared) | TypeScript | 前后端共享数据结构、时间轴模型与类型定义 |
| [`packages/templates`](./packages/templates) | Remotion · React | 9:16 竖屏口播与 B-roll 混剪视频模板 |

---

## 快速开始

### 方式一：下载 Windows 绿色便携版（推荐 · 零依赖开箱即用）
1. 前往 [**Releases v1.0.4**](https://github.com/wh23423/Digital-Human-Workbench/releases/latest) 下载 `DigitalHumanWorkbench-v1.0.4-win64-portable.zip`（已完整内置 Node.js 运行时、FFmpeg/FFprobe、后端 API、渲染工作进程、前端界面以及一键「环境体检与安装修复」工具）。
2. 解压到任意可写文件夹，双击 **`DigitalHumanWorkbench.exe`** 即可启动（无需安装 Node.js、无需配置 `E:` 盘，所有运行数据默认保存在同级 `runtime/` 目录）。
3. 首次打开后，在顶栏点击 **Breeze 云端** 或 **HeyGen** 状态胶囊填入 API Key 即可开箱创作。

### 方式二：开发者源码运行

**环境要求**：Node.js ≥ 22.5（推荐 22.13+ 或 24，`apps/api` 使用内置 `node:sqlite`）、pnpm ≥ 9；如需本地 GPU 推理建议 NVIDIA 显卡 ≥ 12 GB VRAM + Python 3.10–3.12。

```bash
# 1. 克隆仓库
git clone https://github.com/wh23423/Digital-Human-Workbench.git digital-human-workbench
cd digital-human-workbench

# 2. 安装依赖
pnpm install

# 3. 准备环境变量
cp .env.example .env

# 4. 启动后端 API、渲染工作进程与前端开发服务（分别在三个终端运行）
pnpm run dev:api
pnpm run dev:worker
pnpm run dev:web

# 5. 如需本地渲染浏览器（首次）
pnpm --filter @dh/render-worker run setup:browser
```

浏览器访问 `http://127.0.0.1:5173`（或通过 `pnpm run build` 构建生产产物）。渲染工作进程未启动时，步骤 4 的「合成并导出最终成片」会保持禁用并说明原因。

### 方式三：接入 AI Agent（MCP）
启动后端服务后，点击工作台顶栏 **Agent MCP** 按钮，在「MCP 接入配置」页签一键复制配置到 **OpenAI Codex** 或 **Antigravity**，即可通过自然语言让 AI 直接调用工作台的 13 项工具完成端到端视频生产。

MCP 接口与普通 API 一样需要本地鉴权。HTTP 配置要带 `Authorization: Bearer <本地令牌>`；stdio 桥接要设置环境变量 `WORKBENCH_AUTH_TOKEN`。令牌写在运行目录的 `.secrets.json`，工作台复制出来的配置片段已经包含当前令牌。不要把令牌提交到仓库。

---

## 许可与说明

- 本项目前端、后端、启动器及编排代码以源码形式开源供学习与工程实践。
- 本地部署的 Breeze TTS 2 模型权重遵循上游模型许可协议（非商用请遵守官方条款；商业场景请直接使用工作台默认集成的 BreezeBlue 云端 API 与 HeyGen 官方 API）。
