# Syn v2 系统架构说明

Syn v2 采用**严格单向分层 + 本地守护内核 + 同源能力总线**架构，由 `scripts/verify-arch.mjs` 的 32 条静态架构门禁在每次构建与测试前强制守护。

## 1. L0–L4 代码分层

```mermaid
flowchart TB
  L4["L4 交互壳层: src/main, src/renderer, src/cli, src/mcp"]
  L3["L3 运行时内核与网关: src/kernel, src/account-gateway"]
  L2["L2 外部适配层: src/adapters"]
  L1["L1 基础设施层: src/infra"]
  L0["L0 纯协议与共享契约: src/shared"]

  L4 --> L3
  L4 --> L0
  L3 --> L2
  L3 --> L1
  L3 --> L0
  L2 --> L1
  L2 --> L0
  L1 --> L0
```

- **L0（`src/shared/`）**：纯 TypeScript 协议、Zod Schema、统一错误信封、脱敏函数与能力规格声明（`capabilitySpecs.ts`、`capabilitySummaries.ts`），零 Node 运行时或 I/O 依赖。
- **L1（`src/infra/`）**：统一加密盒（`secretBox.ts`，全仓唯一允许调用 `createCipheriv`/`createDecipheriv` 的模块）、受保护存储、红线拦截门禁（`redlineGate.ts`）、单飞缓存等。
- **L2（`src/adapters/`）**：隔离外部 CLI/工具差异的桥接层。
- **L3（`src/kernel/` 与 `src/account-gateway/`）**：
  - `kernel` 是所有业务状态的单写守护进程，管理 8 表 SQLite 索引（`kernel.sqlite`）、Markdown 知识库、工作流、设备与服务器纳管、定时任务、审计日志、落槌审批（Gavel）与 WebSocket 事件流。
  - `account-gateway` 独立掌管本地加密凭据库、账号额度调度与本地 MCP Hub，内核与渲染进程严禁直接写入网关密库文件（由 `single-writer-boundaries` 门禁锁死）。
- **L4（`src/main/`、`src/renderer/`、`src/cli/`、`src/mcp/`）**：薄壳层，所有状态读写通过 HTTP/WS 或能力总线流经 L3 内核。

## 2. 前端内部分层（`src/renderer/`）

渲染进程内部同样遵守严格四层单向依赖，由 `fe-ui-layer`、`fe-store-layer`、`fe-widgets-layer`、`fe-no-sibling-features` 门禁守护：

```text
ui/ (基础组件)  <-  store/ (状态与客户端)  <-  widgets/ (跨页复合物件)  <-  features/ (各业务页面)
```

- 低层严禁反向导入高层；
- `features/` 下不同业务页面之间严禁互相跨页直接导入；
- 统一采用 `@dnd-kit` 排序组件，禁用原生 HTML5 `draggable` 排序，并禁止嵌套 `max-h-[...]` 滚动陷阱。

## 3. HTTP 与 Syn AI 同源能力总线

Syn 将每一项受管操作抽象为统一 **Capability**（例如 `ops_remote_machine_upsert`、`kb_search`、`workflows_list`）：

1. 在 `src/shared/capabilitySpecs.ts` 与 `src/shared/capabilitySummaries.ts` 声明输入 Schema、是否写操作（`mutating`）及一句话中文说明；
2. 在 `src/shared/remoteClient/` 与 `src/kernel/capabilityCatalog.ts` 绑定到对应的内核 HTTP 路由；
3. 前端界面、命令行 `syn`、MCP 服务（`src/mcp/synMcpServer.ts`）与 Syn AI 代理均走同一条能力链路，共享同一套参数校验、敏感信息拦截、审计记录与快照撤销机制。

## 4. 安全与隐私门禁

- **单写边界与加密隔离**：仅 `src/infra/secretBox.ts` 执行加解密；凭据密库与普通配置文件（`settings.json`）物理分离。
- **落槌审批（Gavel）与审计撤销**：涉及高风险写操作或核心规则文档修改时强制返回 `428` 生成审批单；配置类修改自动生成可回退快照。
- **架构与零隐私门禁**：运行 `pnpm run verify:arch` 自动执行全部 32 条静态检查，包括循环依赖、文件行数天花板、能力暴露一致性与 `no-private-hardcoding`（禁止在源码中硬编码个人邮箱、私密路径或私人基础设施信息）。
