# Harness 工程协作体系

## 什么是 Syn Harness？

在与 AI 长期协作开发一个代码仓库或内容项目时，最常见的问题是：**换一个对话窗口，AI 就忘了当前做到哪一步、哪些坑踩过、哪些规则不能破。**

Syn 内置的 **Harness** 是一套**纯 Markdown 文档协作骨架**（0 自动执行脚本、0 隐藏钩子），把“当前计划、灵感待定、错题红线、阶段交接”沉淀在项目目录的 `docs/harness/` 下，让人类和每一任新接手的 AI 都能在 1 分钟内对齐上下文。

## 核心协作约定

1. **用户指令最高权威**：`docs/harness/` 是工作投影与记忆载体，任何时候用户的当前要求拥有最高优先级。
2. **真证据验收**：所有任务结论必须以实际运行命令、测试输出或可复核证据为准，禁止以口头自述或跳过测试充当通过。
3. **错题沉淀**：踩过的架构坑、环境坑或边界条件写入 `MISTAKES.md`，避免不同会话反复犯同一个错。
4. **交接可接力**：里程碑结束或上下文过长时，在 `handoffs/` 写清已完成项、基线版本、未决项与下一步命令。

## 内置 3 套随仓模板

源码位于 [`src/kernel/harness/harnessTemplates.ts`](../src/kernel/harness/harnessTemplates.ts)，所有模板均为纯文档结构，可直接在 Syn 项目页一键预览差异并应用：

### 1. 轻量通用（`lite` · v1.0）
适合中小型工具项目或非代码项目：
- `docs/harness/plan.md`：唯一项目计划与待办清单入口
- `docs/harness/ideas.md`：想法箱与待拍板建议
- `docs/harness/MISTAKES.md`：错题本与防复发规则
- `docs/harness/handoffs/`：阶段交接记录目录

### 2. 软件开发（`sw` · v1.1）
适合多阶段工程研发项目，在 `lite` 基础上补充完整生命周期目录：
- `docs/harness/VERIFY.md`：验收口径与运行日志约定（仅文档说明，不自动执行脚本）
- `docs/harness/leaves/`：进行中的任务卡
- `docs/harness/done/`：已完成归档任务卡
- `docs/harness/stages/`：阶段方案与复盘文档
- `docs/harness/next/`：多波次长期总纲规划
- `docs/harness/discussions/`：多模型讨论组导出的结论归档

### 3. 视频创作（`vid` · v1.0）
适合短视频或长片制作项目：
- `docs/harness/plan.md`：选题、脚本、分镜、剪辑与审片排期
- `docs/harness/ideas.md`：选题与灵感箱
- `docs/harness/MISTAKES.md`：运镜、配音、画质与审核避坑清单
- `docs/harness/scripts/`：文案、分镜表与字幕稿目录
- `docs/harness/reviews/`：小样对比与审片修改记录
- `docs/harness/handoffs/`：制作进度交接目录

## 使用方式

1. **新建或导入项目时**：在 Syn 项目弹窗中选择上述任一模板，系统会在目标目录安全落地骨架文件（不覆盖已有文件，自动拦截软链逃逸）。
2. **已有项目对齐升级**：通过 Syn 的模板检测与差异预览功能查看缺失项，按需一键补齐或将优秀项目的纯文档骨架克隆为自定义模板复用。
3. **配合本地知识库**：将个人通用习惯留在 `~/.syn-v2/kb/我是谁.md` 与 `AGENTS.md`，将项目特定上下文留在项目 `docs/harness/`，实现“跨项目习惯”与“单项目上下文”的清晰分离。
