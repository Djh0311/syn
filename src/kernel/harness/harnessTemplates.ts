import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ApplyHarnessTemplateRequestSchema,
  BindHarnessTemplateRequestSchema,
  CloneHarnessTemplateRequestSchema,
  HarnessTemplateSchema,
  PreviewHarnessTemplateDiffRequestSchema,
  type ApplyHarnessTemplateRequest,
  type ApplyHarnessTemplateResponse,
  type BindHarnessTemplateRequest,
  type CloneHarnessTemplateRequest,
  type HarnessTemplate,
  type HarnessTemplateDiffPreview,
  type HarnessTemplateItem,
  type HarnessTemplateVersion,
  type InspectHarnessDirRequest,
  type InspectHarnessDirResponse,
  type PreviewHarnessTemplateDiffRequest,
  type ProjectHarnessTemplateAlignment,
} from "../../shared/contracts/projectHarnessVerify";
import { httpError } from "../db";
import {
  deriveHarnessRecognitionState,
  inspectHarnessDirectory as inspectHarnessDirectoryCore,
  scanHarnessDirectory,
  selectBestCandidateTemplateIds,
} from "./harnessDetector";
import {
  checkStrictHarnessDocsInternalPath,
  isStrictHarnessDocsWriteTarget,
} from "./harnessPathClassifier";

export interface TemplateProjectInfo {
  projectId: string;
  name: string;
  cwd: string;
  isSystem?: boolean;
}

const AlignmentRecordSchema = z.object({
  templateId: z.string().min(1),
  installedVersion: z.string().min(1),
  appliedAt: z.string().min(1),
});
const AlignmentMapSchema = z.record(z.string(), AlignmentRecordSchema);
const ClonedTemplatesFileSchema = z.object({
  version: z.literal(1).default(1),
  templates: z.array(HarnessTemplateSchema).default([]),
});

const LOG_CONVENTION_SECTION = [
  "## 运行日志约定",
  "- 每次关键执行、构建、测试或发布后，在阶段文档或交接中如实记录：时间、动作、成败与实测证据。",
  "- 禁止以口头自述或 0 用例跳过充当通过。",
  "",
  "## 附件与 Git 约定",
  "- 聊天上传附件统一落盘到 `.syn/attachments/`，建议在项目 `.gitignore` 中加入 `.syn/attachments/`，避免临时附件污染代码提交。",
].join("\n");

const BUILTIN_TEMPLATES: readonly HarnessTemplate[] = [
  {
    templateId: "lite",
    name: "轻量通用",
    description: "适合中小型项目或非代码项目的极简计划骨架（纯文档，0 脚本/钩子）。",
    source: "builtin",
    sourceProjectId: null,
    sourceProjectName: null,
    latestVersion: "1.0",
    versions: [
      {
        version: "1.0",
        label: "v1.0 基础骨架",
        isLatest: true,
        notes: "包含主计划、想法箱、错题本与交接目录。",
        items: [
          { itemKey: "dir-harness", relPath: "docs/harness", kind: "dir", label: "计划根目录", summary: "存放项目计划与协作文档" },
          {
            itemKey: "file-plan",
            relPath: "docs/harness/plan.md",
            kind: "file",
            label: "项目计划入口",
            summary: "唯一当前阶段与待办清单入口",
            skeletonContent: `# 项目计划\n\n## 当前阶段\n\n- 阶段目标：\n\n## 待办清单\n\n${LOG_CONVENTION_SECTION}\n`,
          },
          {
            itemKey: "file-ideas",
            relPath: "docs/harness/ideas.md",
            kind: "file",
            label: "想法箱",
            summary: "收集灵感、剪藏与待拍板建议",
            skeletonContent: `# 想法箱\n\n> 格式：\`- [YYYY-MM-DD] [本人|AI 提] [来源:...] 想法内容\`\n`,
          },
          {
            itemKey: "file-mistakes",
            relPath: "docs/harness/MISTAKES.md",
            kind: "file",
            label: "错题本",
            summary: "记录踩坑原因与防复发规则",
            skeletonContent: `# 错题本\n\n> 格式：\`## YYYY-MM-DD · 问题标题\`，写清根因、影响与防复发约定。\n`,
          },
          { itemKey: "dir-handoffs", relPath: "docs/harness/handoffs", kind: "dir", label: "交接目录", summary: "存放阶段交接记录" },
        ],
      },
    ],
  },
  {
    templateId: "sw",
    name: "软件开发",
    description: "适合工程研发项目的完整多阶段文档骨架（纯文档，0 脚本/钩子）。",
    source: "builtin",
    sourceProjectId: null,
    sourceProjectName: null,
    latestVersion: "1.1",
    versions: [
      {
        version: "1.0",
        label: "v1.0 标准研发骨架",
        isLatest: false,
        notes: "包含 plan/ideas/MISTAKES 与 leaves/done/stages/handoffs/next 目录。",
        items: [
          { itemKey: "dir-harness", relPath: "docs/harness", kind: "dir", label: "计划根目录", summary: "工程计划文档根目录" },
          {
            itemKey: "file-plan",
            relPath: "docs/harness/plan.md",
            kind: "file",
            label: "项目计划入口",
            summary: "当前阶段入口与待办清单",
            skeletonContent: `# 项目计划\n\n## 当前阶段\n\n- 当前总纲：\`next/\`\n\n## 待办清单\n\n${LOG_CONVENTION_SECTION}\n`,
          },
          {
            itemKey: "file-ideas",
            relPath: "docs/harness/ideas.md",
            kind: "file",
            label: "想法箱",
            summary: "未排期需求、讨论待定项与优化建议",
            skeletonContent: `# 想法箱\n\n> 格式：\`- [YYYY-MM-DD] [本人|AI 提] [来源:...] 想法内容\`\n`,
          },
          {
            itemKey: "file-mistakes",
            relPath: "docs/harness/MISTAKES.md",
            kind: "file",
            label: "错题本",
            summary: "高频踩坑与架构红线沉淀",
            skeletonContent: `# 错题本\n\n> 格式：\`## YYYY-MM-DD · 踩坑标题\`，写清复现路径、根因与防复发措施。\n`,
          },
          { itemKey: "dir-leaves", relPath: "docs/harness/leaves", kind: "dir", label: "进行中任务卡", summary: "存放当前并行或进行中的任务卡" },
          { itemKey: "dir-done", relPath: "docs/harness/done", kind: "dir", label: "已完成任务卡", summary: "归档已验收关闭的任务卡" },
          { itemKey: "dir-stages", relPath: "docs/harness/stages", kind: "dir", label: "阶段文档", summary: "存放各里程碑阶段方案与复盘" },
          { itemKey: "dir-handoffs", relPath: "docs/harness/handoffs", kind: "dir", label: "交接目录", summary: "跨对话交接记录" },
          { itemKey: "dir-next", relPath: "docs/harness/next", kind: "dir", label: "总纲与后续规划", summary: "存放多波次总纲计划" },
        ],
      },
      {
        version: "1.1",
        label: "v1.1 研发骨架（含讨论归档与验收约定）",
        isLatest: true,
        notes: "在 v1.0 基础上补齐 discussions 目录与 VERIFY.md 验收约定说明。",
        items: [
          { itemKey: "dir-harness", relPath: "docs/harness", kind: "dir", label: "计划根目录", summary: "工程计划文档根目录" },
          {
            itemKey: "file-plan",
            relPath: "docs/harness/plan.md",
            kind: "file",
            label: "项目计划入口",
            summary: "当前阶段入口与待办清单",
            skeletonContent: `# 项目计划\n\n## 当前阶段\n\n- 当前总纲：\`next/\`\n\n## 待办清单\n\n${LOG_CONVENTION_SECTION}\n`,
          },
          {
            itemKey: "file-ideas",
            relPath: "docs/harness/ideas.md",
            kind: "file",
            label: "想法箱",
            summary: "未排期需求、讨论待定项与优化建议",
            skeletonContent: `# 想法箱\n\n> 格式：\`- [YYYY-MM-DD] [本人|AI 提] [来源:...] 想法内容\`\n`,
          },
          {
            itemKey: "file-mistakes",
            relPath: "docs/harness/MISTAKES.md",
            kind: "file",
            label: "错题本",
            summary: "高频踩坑与架构红线沉淀",
            skeletonContent: `# 错题本\n\n> 格式：\`## YYYY-MM-DD · 踩坑标题\`，写清复现路径、根因与防复发措施。\n`,
          },
          {
            itemKey: "file-verify",
            relPath: "docs/harness/VERIFY.md",
            kind: "file",
            label: "验收说明",
            summary: "记录全量测试/检查口径与运行日志约定",
            skeletonContent: `# 验收说明\n\n## 验收口径\n- 全量验收命令请在 Syn 项目页手动登记后执行（文档本身不自动执行任何脚本）。\n\n${LOG_CONVENTION_SECTION}\n`,
          },
          { itemKey: "dir-leaves", relPath: "docs/harness/leaves", kind: "dir", label: "进行中任务卡", summary: "存放当前并行或进行中的任务卡" },
          { itemKey: "dir-done", relPath: "docs/harness/done", kind: "dir", label: "已完成任务卡", summary: "归档已验收关闭的任务卡" },
          { itemKey: "dir-stages", relPath: "docs/harness/stages", kind: "dir", label: "阶段文档", summary: "存放各里程碑阶段方案与复盘" },
          { itemKey: "dir-handoffs", relPath: "docs/harness/handoffs", kind: "dir", label: "交接目录", summary: "跨对话交接记录" },
          { itemKey: "dir-next", relPath: "docs/harness/next", kind: "dir", label: "总纲与后续规划", summary: "存放多波次总纲计划" },
          { itemKey: "dir-discussions", relPath: "docs/harness/discussions", kind: "dir", label: "讨论结论归档", summary: "存放多模型讨论组导出的结论文档" },
        ],
      },
    ],
  },
  {
    templateId: "vid",
    name: "视频创作",
    description: "适合短视频/长片制作项目的脚本、分镜、小样对比与审片骨架（纯文档，0 脚本/钩子）。",
    source: "builtin",
    sourceProjectId: null,
    sourceProjectName: null,
    latestVersion: "1.0",
    versions: [
      {
        version: "1.0",
        label: "v1.0 视频创作骨架",
        isLatest: true,
        notes: "覆盖选题、脚本、小样对比审片与交接记录。",
        items: [
          { itemKey: "dir-harness", relPath: "docs/harness", kind: "dir", label: "计划根目录", summary: "视频创作文档根目录" },
          {
            itemKey: "file-plan",
            relPath: "docs/harness/plan.md",
            kind: "file",
            label: "排期与制作计划",
            summary: "选题、脚本、分镜、剪辑与审片排期",
            skeletonContent: `# 视频制作计划\n\n## 当前阶段\n\n- 选题 / 脚本 / 小样对比 / 成片审片\n\n## 待办清单\n\n${LOG_CONVENTION_SECTION}\n`,
          },
          {
            itemKey: "file-ideas",
            relPath: "docs/harness/ideas.md",
            kind: "file",
            label: "选题与灵感箱",
            summary: "存放对标参考、剪藏灵感与备选选题",
            skeletonContent: `# 想法箱\n\n> 格式：\`- [YYYY-MM-DD] [本人|AI 提] [来源:剪藏/原话] 选题或镜头想法\`\n`,
          },
          {
            itemKey: "file-mistakes",
            relPath: "docs/harness/MISTAKES.md",
            kind: "file",
            label: "避坑与审片红线",
            summary: "记录运镜、配音、画质与平台审核避坑经验",
            skeletonContent: `# 错题本\n\n> 格式：\`## YYYY-MM-DD · 避坑标题\`，写清踩坑画面/环节与下次防复发清单。\n`,
          },
          { itemKey: "dir-scripts", relPath: "docs/harness/scripts", kind: "dir", label: "脚本与分镜文档", summary: "存放文案、分镜表与字幕稿（仅文档）" },
          { itemKey: "dir-reviews", relPath: "docs/harness/reviews", kind: "dir", label: "小样对比与审片记录", summary: "记录多版本小样对比与修改意见" },
          { itemKey: "dir-handoffs", relPath: "docs/harness/handoffs", kind: "dir", label: "交接目录", summary: "记录制作进度交接" },
        ],
      },
    ],
  },
];

const CLONE_EXCLUDED_INSTANCE_DIRS = new Set(["handoffs", "done", "leaves", "discussions"]);
const CLONE_MAX_ITEMS = 64;

function ensureTemplatesDir(dataDir: string): string {
  const absBase = path.resolve(dataDir);
  fs.mkdirSync(absBase, { recursive: true, mode: 0o700 });
  let cur = fs.realpathSync(absBase);
  for (const seg of ["modules", "harness-templates"]) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) fs.mkdirSync(cur, { mode: 0o700 });
    else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw httpError(403, `模板存储目录包含软链接: ${seg}`);
    }
  }
  return cur;
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) {
    throw httpError(403, `模板存储文件安全校验失败: ${path.basename(filePath)}`);
  }
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn("[harnessTemplates] close temp failed:", closeErr);
      }
    }
    if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr) {
        console.warn("[harnessTemplates] unlink temp failed:", unlinkErr);
      }
    }
    throw err;
  }
}

function resolveTemplatesDirReadOnly(dataDir: string): string | null {
  const absBase = path.resolve(dataDir);
  const baseSt = fs.lstatSync(absBase, { throwIfNoEntry: false });
  if (!baseSt || baseSt.isSymbolicLink() || !baseSt.isDirectory()) return null;
  let cur = fs.realpathSync(absBase);
  for (const seg of ["modules", "harness-templates"]) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw httpError(403, `模板存储目录包含软链接: ${seg}`);
    }
  }
  return cur;
}

function readClonedTemplates(dataDir: string): HarnessTemplate[] {
  const dir = resolveTemplatesDirReadOnly(dataDir);
  if (!dir) return [];
  const filePath = path.join(dir, "templates.json");
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isSymbolicLink() || !st.isFile()) return [];
  try {
    return ClonedTemplatesFileSchema.parse(JSON.parse(fs.readFileSync(filePath, "utf8"))).templates;
  } catch (err) {
    console.warn("[harnessTemplates] failed to parse cloned templates:", err);
    return [];
  }
}

function writeClonedTemplates(dataDir: string, templates: readonly HarnessTemplate[]): void {
  const dir = ensureTemplatesDir(dataDir);
  atomicWriteJson(path.join(dir, "templates.json"), { version: 1, templates });
}

function readAlignments(dataDir: string): Record<string, z.infer<typeof AlignmentRecordSchema>> {
  const dir = resolveTemplatesDirReadOnly(dataDir);
  if (!dir) return {};
  const filePath = path.join(dir, "alignments.json");
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return {};
  try {
    return AlignmentMapSchema.parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch (err) {
    console.warn("[harnessTemplates] failed to parse alignments:", err);
    return {};
  }
}

function writeAlignments(dataDir: string, map: Record<string, z.infer<typeof AlignmentRecordSchema>>): void {
  const dir = ensureTemplatesDir(dataDir);
  atomicWriteJson(path.join(dir, "alignments.json"), map);
}

export function listHarnessTemplates(dataDir: string): HarnessTemplate[] {
  return [...BUILTIN_TEMPLATES, ...readClonedTemplates(dataDir)];
}

function findTemplateAndVersion(
  dataDir: string,
  templateId: string,
  requestedVersion?: string,
): { template: HarnessTemplate; version: HarnessTemplateVersion } {
  const template = listHarnessTemplates(dataDir).find((t) => t.templateId === templateId);
  if (!template) throw httpError(404, `未找到计划模板: ${templateId}`);
  const targetVer = requestedVersion ?? template.latestVersion;
  const version = template.versions.find((v) => v.version === targetVer);
  if (!version) throw httpError(404, `模板 ${templateId} 不存在版本 ${targetVer}`);
  return { template, version };
}

function assertProjectRootSafe(projectCwd: string): string {
  const abs = path.resolve(projectCwd);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw httpError(400, "项目目录不存在或安全校验失败");
  }
  return fs.realpathSync(abs);
}

function checkItemExistsOnDisk(
  realProjectRoot: string,
  relPath: string,
): { exists: boolean; isDir: boolean; isFile: boolean } {
  const segments = relPath.split("/").filter(Boolean);
  let cur = realProjectRoot;
  let lastStat: fs.Stats | null = null;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { exists: false, isDir: false, isFile: false };
    if (st.isSymbolicLink()) throw httpError(403, `路径包含非法软链接: ${relPath}`);
    lastStat = st;
  }
  return {
    exists: Boolean(lastStat),
    isDir: Boolean(lastStat?.isDirectory()),
    isFile: Boolean(lastStat?.isFile()),
  };
}

function matchesExpectedKind(
  probe: { exists: boolean; isDir: boolean; isFile: boolean },
  kind: HarnessTemplateItem["kind"],
): "matched" | "missing" | "type_mismatch" {
  if (!probe.exists) return "missing";
  if (kind === "dir") return probe.isDir ? "matched" : "type_mismatch";
  return probe.isFile ? "matched" : "type_mismatch";
}

function collectExtraTopLevelHarnessItems(
  realProjectRoot: string,
  knownRelPaths: ReadonlySet<string>,
): HarnessTemplateItem[] {
  const harnessAbs = path.join(realProjectRoot, "docs", "harness");
  const st = fs.lstatSync(harnessAbs, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  const extras: HarnessTemplateItem[] = [];
  for (const name of fs.readdirSync(harnessAbs).sort()) {
    if (name.startsWith(".")) continue;
    const relPath = `docs/harness/${name}`;
    if (knownRelPaths.has(relPath)) continue;
    const childSt = fs.lstatSync(path.join(harnessAbs, name), { throwIfNoEntry: false });
    if (!childSt || childSt.isSymbolicLink()) continue;
    extras.push({
      itemKey: `extra-${name}`,
      relPath,
      kind: childSt.isDirectory() ? "dir" : "file",
      label: name,
      summary: "项目现有扩展文档/目录（套用模板时原样保留）",
    });
  }
  return extras;
}

/**
 * Clone a pure directory + empty markdown skeleton template from an existing project's `docs/harness/`.
 * Strictly copies 0 document body content, 0 commands, 0 accounts, and 0 executable scripts/hooks.
 */
export function cloneHarnessTemplateFromProject(
  dataDir: string,
  project: TemplateProjectInfo,
  rawReq: CloneHarnessTemplateRequest,
): HarnessTemplate {
  const req = CloneHarnessTemplateRequestSchema.parse(rawReq);
  if (project.isSystem) throw httpError(400, "不能从系统项目克隆模板");
  const realRoot = assertProjectRootSafe(project.cwd);
  const harnessAbs = path.join(realRoot, "docs", "harness");
  const harnessStat = fs.lstatSync(harnessAbs, { throwIfNoEntry: false });
  if (!harnessStat || harnessStat.isSymbolicLink() || !harnessStat.isDirectory()) {
    throw httpError(400, "源项目尚无 docs/harness 目录，无法克隆骨架模板");
  }

  const items: HarnessTemplateItem[] = [
    {
      itemKey: "dir-harness",
      relPath: "docs/harness",
      kind: "dir",
      label: "计划根目录",
      summary: "克隆自源项目的 docs/harness 骨架",
    },
  ];

  const scan = (dirAbs: string, relPrefix: string, depth: number) => {
    if (depth > 3 || items.length >= CLONE_MAX_ITEMS) return;
    for (const name of fs.readdirSync(dirAbs).sort()) {
      if (items.length >= CLONE_MAX_ITEMS) break;
      if (name.startsWith(".")) continue;
      const childAbs = path.join(dirAbs, name);
      const st = fs.lstatSync(childAbs, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      const relPath = `${relPrefix}/${name}`;
      if (st.isDirectory()) {
        items.push({
          itemKey: `dir-${relPath.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
          relPath,
          kind: "dir",
          label: name,
          summary: `目录骨架（${relPath}）`,
        });
        // Do not descend into per-task/discussion/handoff instance directories
        if (!CLONE_EXCLUDED_INSTANCE_DIRS.has(name.toLowerCase())) {
          scan(childAbs, relPath, depth + 1);
        }
      } else if (st.isFile() && name.toLowerCase().endsWith(".md") && depth === 0) {
        const stem = name.replace(/\.md$/i, "");
        items.push({
          itemKey: `file-${stem.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
          relPath,
          kind: "file",
          label: name,
          summary: `空文档骨架（不含源项目正文）`,
          skeletonContent: `# ${stem}\n\n> 由项目骨架克隆生成（零正文/零命令/零账号复制）。\n\n${LOG_CONVENTION_SECTION}\n`,
        });
      }
    }
  };
  scan(harnessAbs, "docs/harness", 0);

  const nowIso = new Date().toISOString();
  const created: HarnessTemplate = {
    templateId: `cloned-${randomUUID().slice(0, 8)}`,
    name: req.name,
    description: req.description?.trim() || `从项目「${project.name}」克隆的纯文档骨架模板`,
    source: "cloned",
    sourceProjectId: project.projectId,
    sourceProjectName: project.name,
    latestVersion: "1.0",
    versions: [
      {
        version: "1.0",
        label: "v1.0 克隆骨架",
        isLatest: true,
        notes: "仅保留 docs/harness 目录层级与空 Markdown 骨架。",
        items,
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const existing = readClonedTemplates(dataDir);
  writeClonedTemplates(dataDir, [...existing, created]);
  return created;
}

function previewHarnessTemplateForDirectory(
  dataDir: string,
  params: {
    projectId: string | null;
    realRoot: string | null;
    templateId: string;
    version?: string;
  },
): HarnessTemplateDiffPreview {
  const { template, version } = findTemplateAndVersion(dataDir, params.templateId, params.version);

  if (!params.realRoot) {
    return {
      projectId: params.projectId,
      templateId: template.templateId,
      templateName: template.name,
      version: version.version,
      alreadyAligned: version.items.length === 0,
      add: [...version.items],
      keep: [],
      extra: [],
    };
  }

  const add: HarnessTemplateItem[] = [];
  const keep: HarnessTemplateItem[] = [];
  const typeConflicts: HarnessTemplateItem[] = [];
  const knownRelPaths = new Set<string>();

  for (const item of version.items) {
    knownRelPaths.add(item.relPath);
    const probe = checkItemExistsOnDisk(params.realRoot, item.relPath);
    const state = matchesExpectedKind(probe, item.kind);
    if (state === "matched") {
      keep.push(item);
    } else if (state === "missing") {
      add.push(item);
    } else {
      typeConflicts.push({
        ...item,
        summary: `磁盘类型冲突：模板要求为${item.kind === "dir" ? "目录" : "文件"}，当前磁盘上是${probe.isDir ? "目录" : "文件"}（绝不自动覆盖，请人工处理）`,
      });
    }
  }
  const extra = [...typeConflicts, ...collectExtraTopLevelHarnessItems(params.realRoot, knownRelPaths)];

  return {
    projectId: params.projectId,
    templateId: template.templateId,
    templateName: template.name,
    version: version.version,
    alreadyAligned: add.length === 0 && typeConflicts.length === 0,
    add,
    keep,
    extra,
  };
}

export function previewProjectHarnessTemplate(
  dataDir: string,
  project: TemplateProjectInfo,
  rawReq: PreviewHarnessTemplateDiffRequest,
): HarnessTemplateDiffPreview {
  const req = PreviewHarnessTemplateDiffRequestSchema.parse(rawReq);
  const realRoot = assertProjectRootSafe(project.cwd);
  return previewHarnessTemplateForDirectory(dataDir, {
    projectId: project.projectId,
    realRoot,
    templateId: req.templateId,
    version: req.version,
  });
}

export function inspectHarnessDirectory(
  dataDir: string,
  projects: readonly TemplateProjectInfo[],
  rawReq: InspectHarnessDirRequest,
): InspectHarnessDirResponse {
  return inspectHarnessDirectoryCore(projects, rawReq, {
    listTemplates: () => listHarnessTemplates(dataDir),
    getProjectAlignment: (p) => getProjectHarnessTemplateAlignment(dataDir, p),
    previewForDirectory: (params) => previewHarnessTemplateForDirectory(dataDir, params),
  });
}

function buildProjectHarnessTemplateAlignment(
  project: TemplateProjectInfo,
  alignments: Record<string, z.infer<typeof AlignmentRecordSchema>>,
  allTemplates: readonly HarnessTemplate[],
): ProjectHarnessTemplateAlignment {
  const rec = alignments[project.projectId];
  const scan = scanHarnessDirectory(project.cwd, { templates: allTemplates });
  const realRoot = scan.realRoot;

  if (!rec) {
    const existingRelPaths = scan.harnessDirExists
      ? ["docs/harness", ...scan.entries.map((entry) => entry.relPath)]
      : [];
    const recognitionState = deriveHarnessRecognitionState({
      hasValidBinding: false,
      missingCount: 0,
      typeMismatchCount: 0,
      hasHarnessContent: scan.hasHarnessContent,
    });
    const candidateTemplateIds =
      recognitionState === "unbound_detected"
        ? selectBestCandidateTemplateIds(scan, allTemplates)
        : [];
    return {
      projectId: project.projectId,
      projectName: project.name,
      templateId: null,
      templateName: null,
      installedVersion: null,
      latestVersion: null,
      status: "uninstalled",
      statusLabel: recognitionState === "unbound_detected" ? "已有文档（未绑定模板）" : "未套用模板",
      existingRelPaths,
      missingRelPaths: [],
      appliedAt: null,
      recognitionState,
      detectedFiles: scan.detectedFiles,
      candidateTemplateIds,
      hasReadablePlan: scan.hasReadablePlan,
    };
  }

  const template = allTemplates.find((t) => t.templateId === rec.templateId);
  if (!template) {
    const recognitionState = deriveHarnessRecognitionState({
      hasValidBinding: false,
      missingCount: 0,
      typeMismatchCount: 0,
      hasHarnessContent: scan.hasHarnessContent,
    });
    const candidateTemplateIds =
      recognitionState === "unbound_detected"
        ? selectBestCandidateTemplateIds(scan, allTemplates)
        : [];
    return {
      projectId: project.projectId,
      projectName: project.name,
      templateId: rec.templateId,
      templateName: null,
      installedVersion: rec.installedVersion,
      latestVersion: null,
      status: "uninstalled",
      statusLabel: "原模板已移除",
      existingRelPaths: [],
      missingRelPaths: [],
      appliedAt: rec.appliedAt,
      recognitionState,
      detectedFiles: scan.detectedFiles,
      candidateTemplateIds,
      hasReadablePlan: scan.hasReadablePlan,
    };
  }

  const installedVer =
    template.versions.find((v) => v.version === rec.installedVersion) ?? template.versions[0]!;
  const latestVer =
    template.versions.find((v) => v.version === template.latestVersion) ?? template.versions[template.versions.length - 1]!;
  const installedPaths = new Set(installedVer.items.map((item) => item.relPath));

  const existingRelPaths: string[] = [];
  const missingRelPaths: string[] = [];
  let typeMismatchCount = 0;

  // Check alignment strictly against the project's currently installed version first
  for (const item of installedVer.items) {
    const probe = realRoot
      ? checkItemExistsOnDisk(realRoot, item.relPath)
      : { exists: false, isDir: false, isFile: false };
    const state = matchesExpectedKind(probe, item.kind);
    if (state === "matched") {
      existingRelPaths.push(item.relPath);
    } else {
      missingRelPaths.push(item.relPath);
      if (state === "type_mismatch") typeMismatchCount++;
    }
  }

  // Track additions introduced in the latest version separately (for `updatable`, not counted as installed `missingRelPaths`)
  let upgradeNewMissingCount = 0;
  for (const item of latestVer.items) {
    if (installedPaths.has(item.relPath)) continue;
    const probe = realRoot
      ? checkItemExistsOnDisk(realRoot, item.relPath)
      : { exists: false, isDir: false, isFile: false };
    const state = matchesExpectedKind(probe, item.kind);
    if (state === "matched") {
      existingRelPaths.push(item.relPath);
    } else {
      upgradeNewMissingCount++;
    }
  }

  let status: ProjectHarnessTemplateAlignment["status"];
  let statusLabel: string;
  if (missingRelPaths.length > 0) {
    status = "missing_items";
    statusLabel =
      typeMismatchCount > 0
        ? `存在 ${typeMismatchCount} 项类型冲突（共 ${missingRelPaths.length} 项待修复）`
        : `当前版本缺少 ${missingRelPaths.length} 项骨架`;
  } else if (rec.installedVersion !== template.latestVersion) {
    status = "updatable";
    statusLabel =
      upgradeNewMissingCount > 0
        ? `可升级到 v${template.latestVersion}（新增 ${upgradeNewMissingCount} 项）`
        : `可升级到 v${template.latestVersion}`;
  } else {
    status = "aligned";
    statusLabel = "已对齐";
  }

  const recognitionState = deriveHarnessRecognitionState({
    hasValidBinding: true,
    missingCount: missingRelPaths.length,
    typeMismatchCount,
    hasHarnessContent: scan.hasHarnessContent,
  });

  return {
    projectId: project.projectId,
    projectName: project.name,
    templateId: template.templateId,
    templateName: template.name,
    installedVersion: rec.installedVersion,
    latestVersion: template.latestVersion,
    status,
    statusLabel,
    existingRelPaths,
    missingRelPaths,
    appliedAt: rec.appliedAt,
    recognitionState,
    detectedFiles: scan.detectedFiles,
    candidateTemplateIds: [],
    hasReadablePlan: scan.hasReadablePlan,
  };
}

export function getProjectHarnessTemplateAlignment(
  dataDir: string,
  project: TemplateProjectInfo,
): ProjectHarnessTemplateAlignment {
  return buildProjectHarnessTemplateAlignment(project, readAlignments(dataDir), listHarnessTemplates(dataDir));
}

export function listHarnessProjectAlignments(
  dataDir: string,
  projects: readonly TemplateProjectInfo[],
): ProjectHarnessTemplateAlignment[] {
  const alignments = readAlignments(dataDir);
  const allTemplates = listHarnessTemplates(dataDir);
  return projects
    .filter((p) => !p.isSystem)
    .map((p) => {
      try {
        return buildProjectHarnessTemplateAlignment(p, alignments, allTemplates);
      } catch (err) {
        console.warn("[harnessTemplates] project alignment inspection failed:", p.projectId, err);
        return {
          projectId: p.projectId,
          projectName: p.name,
          templateId: null,
          installedVersion: null,
          latestVersion: null,
          status: "uninstalled" as const,
          statusLabel: "目录检查失败（请检查权限、软链接或损坏文件）",
          existingRelPaths: [],
          missingRelPaths: [],
        };
      }
    });
}

/**
 * Bind-only: records `(templateId, version)` in `alignments.json` with ZERO writes to the project directory.
 * Returns the live alignment reflecting actual disk state (`bound` or `partial_missing`).
 */
export function bindProjectHarnessTemplate(
  dataDir: string,
  project: TemplateProjectInfo,
  rawReq: BindHarnessTemplateRequest,
): ProjectHarnessTemplateAlignment {
  const req = BindHarnessTemplateRequestSchema.parse(rawReq);
  if (project.isSystem) throw httpError(400, "不能对系统项目绑定计划模板");
  assertProjectRootSafe(project.cwd);
  const { template, version } = findTemplateAndVersion(dataDir, req.templateId, req.version);

  const candidateAlignments = {
    ...readAlignments(dataDir),
    [project.projectId]: {
      templateId: template.templateId,
      installedVersion: version.version,
      appliedAt: new Date().toISOString(),
    },
  };
  const alignment = buildProjectHarnessTemplateAlignment(project, candidateAlignments, listHarnessTemplates(dataDir));
  writeAlignments(dataDir, candidateAlignments);
  return alignment;
}

function ensureSafeParentDirs(realRoot: string, relPath: string): void {
  const segments = relPath.split("/").filter(Boolean);
  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(cur, { mode: 0o755 });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw httpError(403, `目标父目录包含软链接或非目录: ${relPath}`);
    }
  }
}

/**
 * Apply a harness template strictly in add-only mode:
 * re-checks disk immediately before creating each item, NEVER overwrites existing files, NEVER deletes anything.
 */
export function applyProjectHarnessTemplate(
  dataDir: string,
  project: TemplateProjectInfo,
  rawReq: ApplyHarnessTemplateRequest,
): ApplyHarnessTemplateResponse {
  const req = ApplyHarnessTemplateRequestSchema.parse(rawReq);
  if (project.isSystem) throw httpError(400, "不能对系统项目套用计划模板");
  const { template, version } = findTemplateAndVersion(dataDir, req.templateId, req.version);
  const realRoot = assertProjectRootSafe(project.cwd);

  const createdRelPaths: string[] = [];
  const keptRelPaths: string[] = [];
  const plannedCreateItems: HarnessTemplateItem[] = [];

  // Complete read-only preflight: a late conflict must not leave earlier items on disk.
  for (const item of version.items) {
    if (
      !(item.kind === "dir" && item.relPath === "docs/harness") &&
      !checkStrictHarnessDocsInternalPath(realRoot, item.relPath).ok
    ) {
      throw httpError(
        403,
        `模板${item.kind === "file" ? "文件" : "目录"}项越出 docs/harness 安全边界: ${item.relPath}`,
      );
    }
    const liveProbe = checkItemExistsOnDisk(realRoot, item.relPath);
    const liveState = matchesExpectedKind(liveProbe, item.kind);
    if (liveState === "type_mismatch") {
      throw httpError(
        409,
        `目标路径「${item.relPath}」类型与模板冲突（模板需要${item.kind === "dir" ? "目录" : "文件"}，磁盘上是${liveProbe.isDir ? "目录" : "文件"}），已拒绝覆盖`,
      );
    }
    if (item.kind === "file" && !isStrictHarnessDocsWriteTarget(realRoot, item.relPath)) {
      throw httpError(403, `模板文件项越出 docs/harness/*.md 安全边界: ${item.relPath}`);
    }
    if (liveState === "matched") {
      keptRelPaths.push(item.relPath);
    } else {
      plannedCreateItems.push(item);
    }
  }

  const plannedCreateRelPaths = plannedCreateItems.map((item) => item.relPath);
  const expected = new Set(req.expectedCreateRelPaths);
  if (plannedCreateRelPaths.some((relPath) => !expected.has(relPath))) {
    throw httpError(409, "目录内容已变化，存在未预览的缺失项，请重新预览并确认后再应用模板");
  }

  // Validate candidate alignment (including cross-version paths such as newer-version symlinks)
  // in memory BEFORE creating any file/dir or persisting alignments.json.
  const allTemplates = listHarnessTemplates(dataDir);
  const candidateAlignments = {
    ...readAlignments(dataDir),
    [project.projectId]: {
      templateId: template.templateId,
      installedVersion: version.version,
      appliedAt: new Date().toISOString(),
    },
  };
  buildProjectHarnessTemplateAlignment(project, candidateAlignments, allTemplates);

  for (const item of plannedCreateItems) {
    const absPath = path.resolve(realRoot, item.relPath);
    const liveState = matchesExpectedKind(checkItemExistsOnDisk(realRoot, item.relPath), item.kind);
    if (liveState === "type_mismatch") {
      throw httpError(409, `目标路径「${item.relPath}」类型已变化，请重新预览`);
    }
    if (liveState === "matched") {
      keptRelPaths.push(item.relPath);
      continue;
    }

    if (item.kind === "dir") {
      ensureSafeParentDirs(realRoot, item.relPath);
      createdRelPaths.push(item.relPath);
    } else {
      const parentRel = path.posix.dirname(item.relPath);
      ensureSafeParentDirs(realRoot, parentRel);
      const content = item.skeletonContent ?? `# ${item.label}\n\n${LOG_CONVENTION_SECTION}\n`;
      try {
        // Exclusive creation ("wx") guarantees zero overwrite even under race conditions!
        const fd = fs.openSync(absPath, "wx", 0o644);
        try {
          fs.writeFileSync(fd, content, "utf8");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        createdRelPaths.push(item.relPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          keptRelPaths.push(item.relPath);
        } else {
          throw err;
        }
      }
    }
  }

  const alignments = readAlignments(dataDir);
  alignments[project.projectId] = {
    templateId: template.templateId,
    installedVersion: version.version,
    appliedAt: new Date().toISOString(),
  };
  writeAlignments(dataDir, alignments);

  const alignment = getProjectHarnessTemplateAlignment(dataDir, project);
  const diff = previewProjectHarnessTemplate(dataDir, project, {
    projectId: project.projectId,
    templateId: template.templateId,
    version: version.version,
  });

  return {
    applied: true,
    createdRelPaths,
    keptRelPaths,
    alignment,
    diff,
  };
}
