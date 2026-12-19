# Syn v2

本地优先的跨平台（macOS + Windows / WSL）个人 AI 工作台与自动化协作桌面应用。

Syn 将多模型对话、多模型讨论组、本地 Markdown 知识库、Harness 工程协作模板、设备与服务器纳管以及本地 MCP 网关整合在一个透明、可审计、不绑架数据的桌面工作台中。

## 获取与运行

### 方式一：直接下载桌面安装包（推荐）

前往本仓库的 **GitHub Releases** 页面下载对应平台安装包：

- **macOS (Apple Silicon)**：`Syn v2-*.dmg`
- **Windows (x64)**：`Syn v2 Setup *.exe`

> 二进制安装包统一托管在 GitHub Releases，不直接提交到 Git 源码历史中。

### 方式二：从源码运行与自行打包

前置条件：Node.js 22+、`pnpm@10`。

```bash
# 1. 安装依赖
pnpm install

# 2. 编译主进程与前端界面
pnpm run build

# 3. 类型检查、32 条架构门禁与自动化测试
pnpm run typecheck
pnpm run verify:arch
pnpm test

# 4. 打包本地桌面安装包
pnpm run dist:mac   # macOS (.dmg / .zip)
pnpm run dist:win   # Windows (.exe)
```

## 核心特性

- **开箱即用的本地 Markdown 知识库（不依赖 Obsidian）**
  首次启动若未配置外部知识库目录，会自动在 `~/.syn-v2/kb` 初始化本地 Markdown 目录，并落地脱敏样板：`我是谁.example.md`、`AGENTS.example.md` 与 3 份即用工作流。已有 Obsidian Vault 的用户可随时在「设置 → 知识库目录」切换指向。
- **内置纯文档 Harness 工程协作模板**
  随仓内置「轻量通用 / 软件开发 / 视频创作」3 套纯文档 Harness 骨架（0 自动执行脚本或隐蔽钩子），在新建项目或现有仓库中一键对齐 `plan.md`、`ideas.md`、`MISTAKES.md`、`handoffs/`。
- **设备页与服务器纳管（界面 + Syn AI 同源）**
  支持连接多台主力电脑（Syn 节点），并在设备页右上角点击「+ 添加服务器」快速登记云服务器（显示名、SSH 别名/IP、备注），也可直接对 Syn 说「帮我把这台服务器加进设备页」。仅记录非敏感主机元数据，不保存明文密码或私钥。
- **多引擎对话、多模型讨论组与 Skill 管理**
  支持多 AI 后端统一调度、讨论组显式点名协作与本地只读 Skill 管理页。本仓库仅随附 1 份官方示范 Skill（`extras/official-skills/syn-starter-brief/`），不内置任何私人配置。
- **本地优先、可审计与安全红线**
  所有敏感凭据统一经单一加密盒（`src/infra/secretBox.ts`）本地封存，关键写操作自动生成审计记录与撤销快照，代码仓持续受 32 条静态架构与零隐私门禁保护。

## 文档导航

- [快速上手指南](docs/QUICKSTART.md)：首次启动、无 Obsidian 本地知识库、添加服务器与官方示范 Skill 使用说明
- [系统架构说明](docs/ARCHITECTURE.md)：L0–L4 分层架构、Kernel / Gateway / Renderer / MCP 协作与安全红线
- [Harness 协作体系](docs/HARNESS.md)：纯文档工程协作规范与内置 3 套模板说明

## 仓库目录结构

```text
src/
  shared/           # L0 纯协议、Schema、脱敏与共享契约
  infra/            # L1 加密存储、单飞缓存、红线门禁等底层设施
  adapters/         # L2 外部桥接适配层
  account-gateway/  # L3 本地账号与 MCP 网关服务
  kernel/           # L3 核心守护进程（HTTP/WS、知识库、运维、Harness、会话）
  main/             # L4 Electron 桌面主进程与预加载桥
  renderer/         # L4 React 桌面前端（ui -> store -> widgets -> features）
  cli/              # L4 命令行入口（syn）
  mcp/              # L4 Syn MCP 服务入口
build/              # Electron 打包配置、图标与发布制品清单
extras/             # 浏览器扩展与官方示范 Skill（syn-starter-brief）
scripts/            # 构建、打包与架构门禁脚本（verify-arch.mjs）
docs/               # 公开基础、架构与 Harness 文档
tests/              # 自动化单元测试与集成测试
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。

