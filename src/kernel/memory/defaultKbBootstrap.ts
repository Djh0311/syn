import fs from "node:fs";
import path from "node:path";
import { loadRuntimeSettings } from "../config";
import { KB_META_DIR } from "./markdownStorePaths";

export const DEFAULT_LOCAL_KB_SUBDIR = "kb";
export const LEGACY_LOCAL_KB_SUBDIR = "kb-sandbox";
export const DEFAULT_KB_SEED_MARKER = "default-kb-seeded.json";

export interface StarterKbTemplateFile {
  relPath: string;
  content: string;
}

export const STARTER_KB_TEMPLATE_FILES: readonly StarterKbTemplateFile[] = Object.freeze([
  {
    relPath: "README.md",
    content: `# Syn 本地知识库

这是 Syn 首次启动时自动创建的默认本地 Markdown 知识库目录（\`~/.syn-v2/kb\`），**无需安装 Obsidian 即可直接使用**。

## 目录说明

- \`我是谁.md\`：当前生效的个人画像与协作偏好（可参考 \`我是谁.example.md\` 自行补充）。
- \`我是谁.example.md\`：脱敏个人画像样板，复制需要的小节到 \`我是谁.md\` 即可在对话开场白中按需启用。
- \`AGENTS.example.md\`：脱敏通用 AI 协作规范样板，按需改名为 \`AGENTS.md\` 后即可全局复用。
- \`工作流/\`：通用工作流目录，内置 3 份即用样板，可在 Syn「工作流」页直接浏览、编辑或在对话中一键引用。

## 切换为已有知识库（如 Obsidian Vault）

如果你本机已有 Obsidian Vault 或其他 Markdown 文件夹，随时可在 Syn **设置 → 通用与外观 → 知识库目录** 中指定该文件夹路径，无需迁移现有笔记。
`,
  },
  {
    relPath: "我是谁.example.md",
    content: `# 我是谁（样板）

> 使用方式：按自己的真实习惯修改后，将内容复制到同目录的 \`我是谁.md\` 即可；在对话开场白选项中勾选「我是谁」时，Syn 会自动带入本文件中的核心小节。

## 一句话

- 角色：例如「独立开发者 / 产品工程负责人」
- 关注方向：例如「Web 应用、自动化工具、AI 协作工作流」

## 怎么跟我说话

- 结论先行，再给原因与证据，少说空话套话。
- 遇到关键分叉或高风险操作（删数据、改线上配置、发外部消息）先列选项并等待确认。
- 默认使用简体中文回复，代码与命令行保持原样。

## 怎么干活

- 优先复用现有架构与约定，不为了小改动大面积重写。
- 涉及构建、测试或部署的结论必须给出实际运行输出，不口头宣称“已通过”。
- 任何明文密钥、Token、私钥只放本机环境变量或受保护凭据存储，严禁写入 Markdown 笔记或代码仓库。

## 常用工作目录（示例）

- 代码工作区：\`~/workspace\`
- 知识库目录：\`~/.syn-v2/kb\`（或你指定的本地 Markdown / Obsidian 目录）
`,
  },
  {
    relPath: "AGENTS.example.md",
    content: `# AGENTS（通用 AI 协作规范样板）

> 使用方式：按需调整后重命名为 \`AGENTS.md\`，即可作为 Syn 通用协作规则供对话按需带入。

## 核心协作原则

1. **用户指令最高权威**：目标、范围与权限以当前用户要求为准，不擅自扩大范围或静默变更外部系统。
2. **基于真证据验收**：所有「已完成 / 已通过」结论必须建立在实际命令运行输出、测试结果或可核验截图之上，严禁口头自述或跳过用例冒充通过。
3. **安全与隐私红线**：
   - 绝不向代码、文档、日志或聊天回复中写入明文密码、API Key、私钥或私人敏感信息。
   - 破坏性命令（强制删除、重置历史、停止核心服务）执行前必须明确告知影响并获得确认。
4. **轻量变更与收尾同步**：
   - 改动保持聚焦，优先小步可验证。
   - 阶段结束时同步更新项目计划、错题本或交接记录，确保下一次会话可以直接接手。
`,
  },
  {
    relPath: "工作流/需求拆分与方案对齐.md",
    content: `# 需求拆分与方案对齐 <!-- syn-wf:starter-plan -->

来源：Syn 官方默认样板

适用于接到新功能、重构或复杂排障需求时，先对齐目标再动手实现，避免返工。

1. **明确边界与验收标准**：复述本次目标、明确不做的内容，以及“怎样算完成”的可验证口径。
2. **先读现状再设计**：优先查阅相关源码、配置与现有测试，确认可复用的模块和既有架构约束。
3. **列出最小可行步骤**：按 3–6 个清晰步骤拆解改动文件、风险点与验证命令；如有关键分叉先请用户拍板。
4. **确认后再开工**：方案确认后按步骤推进，不中途静默加戏。
`,
  },
  {
    relPath: "工作流/代码实现与真证据验收.md",
    content: `# 代码实现与真证据验收 <!-- syn-wf:starter-verify -->

来源：Syn 官方默认样板

适用于日常功能开发与 Bug 修复，确保改动干净且经过真实运行验证。

1. **最小聚焦改动**：严格围绕已确认范围修改代码，遵循仓库分层与命名规范，不顺手修改无关文件。
2. **补齐自动化测试**：为核心逻辑与边界条件（含异常/安全拦截用例）补充单测或集成测试。
3. **运行声明式验证**：依次执行类型检查、静态架构门禁与相关测试集，记录真实命令输出与通过数量。
4. **收尾汇报**：简明列出改动文件、验证结果与残留风险，不夸大或隐瞒未覆盖项。
`,
  },
  {
    relPath: "工作流/长对话总结与交接.md",
    content: `# 长对话总结与交接 <!-- syn-wf:starter-handoff -->

来源：Syn 官方默认样板

适用于阶段里程碑完成或对话上下文较长、需要开启新会话继续推进时。

1. **汇总已完成事项**：按条目列出本次已验证通过的代码改动、关键决策与对应文件位置。
2. **记录未完成与待定项**：写明剩余步骤、阻塞点、待确认问题以及不要重复踩的坑。
3. **给出下一会话接手入口**：提供当前分支/基线信息与 1–3 条推荐的下一步验证或执行命令。
4. **检查敏感信息**：交接文档只写路径、结构与脱敏摘要，绝不写入 Token、密码或私有凭据。
`,
  },
]);

/**
 * Resolve the default local Markdown KB directory under `dataDir`.
 * Prefers `<dataDir>/kb` for fresh installations while staying backwards-compatible
 * with an already-existing legacy `<dataDir>/kb-sandbox` directory.
 */
export function resolveDefaultLocalKbDir(dataDir: string): string {
  const modern = path.join(dataDir, DEFAULT_LOCAL_KB_SUBDIR);
  if (fs.existsSync(modern)) return modern;
  const legacy = path.join(dataDir, LEGACY_LOCAL_KB_SUBDIR);
  if (fs.existsSync(legacy)) return legacy;
  return modern;
}

/** Resolve the effective KB directory from explicit arg, env var, settings.json, or default local dir. */
export function resolveConfiguredOrDefaultKbDir(dataDir: string, explicitKbDir?: string): string {
  return (
    explicitKbDir ||
    process.env.SYN_V2_KB_DIR ||
    loadRuntimeSettings(dataDir).kbDir ||
    resolveDefaultLocalKbDir(dataDir)
  );
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  try {
    return fs.realpathSync(ra) === fs.realpathSync(rb);
  } catch {
    return false;
  }
}

/** Check whether `kbDir` points to either the modern `<dataDir>/kb` or legacy `<dataDir>/kb-sandbox` default dir. */
export function isDefaultLocalKbPath(kbDir: string, dataDir: string): boolean {
  return (
    sameResolvedPath(kbDir, path.join(dataDir, DEFAULT_LOCAL_KB_SUBDIR)) ||
    sameResolvedPath(kbDir, path.join(dataDir, LEGACY_LOCAL_KB_SUBDIR))
  );
}

/**
 * Seed clean, sanitized starter Markdown templates and workflows into a newly initialized
 * default local KB directory (`~/.syn-v2/kb`).
 *
 * Idempotent: writes a marker in `.syn-memory/default-kb-seeded.json` after the first run
 * so user deletions are never resurrected on restart, and never overwrites existing files.
 */
export function seedDefaultLocalKbTemplates(kbDir: string): { seeded: boolean; createdFiles: string[] } {
  const rootStat = fs.lstatSync(kbDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { seeded: false, createdFiles: [] };
  }
  const realRoot = fs.realpathSync(kbDir);
  const metaDir = path.join(realRoot, KB_META_DIR);
  const markerPath = path.join(metaDir, DEFAULT_KB_SEED_MARKER);
  if (fs.existsSync(markerPath)) {
    return { seeded: false, createdFiles: [] };
  }

  const createdFiles: string[] = [];
  for (const tpl of STARTER_KB_TEMPLATE_FILES) {
    const absPath = path.resolve(realRoot, tpl.relPath);
    const relCheck = path.relative(realRoot, absPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      continue;
    }
    if (fs.lstatSync(absPath, { throwIfNoEntry: false })) {
      continue;
    }
    const parentDir = path.dirname(absPath);
    fs.mkdirSync(parentDir, { recursive: true });
    if (fs.lstatSync(parentDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      continue;
    }
    fs.writeFileSync(absPath, tpl.content, { encoding: "utf8", flag: "wx" });
    createdFiles.push(tpl.relPath);
  }

  fs.mkdirSync(metaDir, { recursive: true });
  const metaStat = fs.lstatSync(metaDir, { throwIfNoEntry: false });
  if (metaStat && !metaStat.isSymbolicLink() && metaStat.isDirectory()) {
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          version: 1,
          seededAt: new Date().toISOString(),
          files: createdFiles,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }
  return { seeded: true, createdFiles };
}
