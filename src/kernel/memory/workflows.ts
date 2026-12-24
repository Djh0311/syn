import { containsSensitivePathReference } from "../../shared/sensitivePaths";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CreateWorkflowRequest,
  UpdateWorkflowRequest,
  type ProjectRecord,
  type WorkflowItem,
  type WorkflowsPayload,
} from "../../shared/protocol";
import { checkSecrets, redactDiagnosticText, redactSecrets } from "../../shared/redaction";
import { MarkdownStore, hashContent } from "./markdownStore";
import { isIgnoredKbSegment } from "./markdownStorePaths";

const WORKFLOW_DIR = "工作流/";
const WORKFLOW_DOC_RE = /^工作流\/.+\.md$/i;
const PROJECT_WORKFLOWS_REL_DIR = path.join("docs", "harness", "workflows");
const MARKER_RE = /<!--\s*syn-wf:([\w-]+)\s*-->/;
const SOURCE_LINE_RE = /^来源[：:]([^\n]*)\n?/;

const invalid = (message: string, status = 400) => Object.assign(Error(message), { status, statusCode: status });
const titleId = (title: string) => createHash("sha256").update(title).digest("hex").slice(0, 12);

function isWithinDir(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function stripCommentsOutsideFences(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fence = "";
  let inComment = false;
  for (const line of lines) {
    const trimmedEnd = line.trimEnd();
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmedEnd);
    if (fence) {
      out.push(line);
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = "";
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      out.push(line);
      continue;
    }
    let current = line;
    if (inComment) {
      const endIdx = current.indexOf("-->");
      if (endIdx < 0) continue;
      current = current.slice(endIdx + 3);
      inComment = false;
    }
    current = current.replace(/<!--[\s\S]*?-->/g, "");
    const openIdx = current.indexOf("<!--");
    if (openIdx >= 0) {
      current = current.slice(0, openIdx);
      inComment = true;
    }
    out.push(current);
  }
  return out.join("\n");
}

function hasUnclosedCodeFence(text: string): boolean {
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = "";
    } else if (delimiter) {
      fence = delimiter[1];
    }
  }
  return fence !== "";
}

function findFirstTopHeading(text: string): { start: number; end: number; title: string } | null {
  let fence = "";
  for (const match of text.matchAll(/^([^\n]*)(?:\n|$)/gm)) {
    const value = match[1].trimEnd();
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(value);
    if (fence) {
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = "";
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    const heading = /^#{1,2}[ \t]+(.+)$/.exec(value);
    if (heading) {
      return {
        start: match.index,
        end: match.index + match[0].length,
        title: heading[1].trim(),
      };
    }
  }
  return null;
}

function extractSummary(body: string): string {
  const withoutSource = body.replace(SOURCE_LINE_RE, "").trim();
  if (!withoutSource) return "";
  const paragraphs = withoutSource
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  let target = paragraphs[0] ?? "";
  if (/^#{1,6}\s+/.test(target) && paragraphs[1]) {
    target = `${target} ${paragraphs[1]}`;
  }
  const plain = target
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^\s*(?:\d+[.)]|[-*+>#]+)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...plain].slice(0, 120).join("");
}

function parseSingleWorkflowDoc(relPath: string, text: string): {
  id: string;
  title: string;
  source: string;
  summary: string;
  body: string;
} {
  const heading = findFirstTopHeading(text);
  const rawHeadingTitle = heading?.title ?? "";
  const rawAfterHeading = heading ? text.slice(heading.end) : text;
  const fallbackName = path.posix.basename(relPath.replaceAll("\\", "/"), ".md").trim() || "未命名工作流";
  const title = rawHeadingTitle.replace(MARKER_RE, "").trim() || fallbackName;
  const id = MARKER_RE.exec(rawHeadingTitle)?.[1] ?? MARKER_RE.exec(rawAfterHeading)?.[1] ?? titleId(title);
  const body = stripCommentsOutsideFences(rawAfterHeading).trim();
  const source = SOURCE_LINE_RE.exec(body)?.[1].trim() ?? "";
  const summary = extractSummary(body);
  return { id, title, source, summary, body };
}

function sanitizeWorkflowFileStem(title: string, stableId: string): string {
  const cleaned = title
    .normalize("NFC")
    .trim()
    .replace(/[/\\:*?"<>|\0\r\n]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "");
  const truncated = [...cleaned].slice(0, 60).join("").replace(/[.\s-]+$/g, "");
  if (!truncated || truncated === "." || truncated === ".." || isIgnoredKbSegment(truncated)) {
    return `workflow-${stableId}`;
  }
  return truncated;
}

function allocateWorkflowRelPath(
  title: string,
  stableId: string,
  existingRelPaths: ReadonlySet<string>,
  readOptional: (rel: string) => string | null,
): string {
  const existingLower = new Set([...existingRelPaths].map((p) => p.toLowerCase()));
  const stem = sanitizeWorkflowFileStem(title, stableId);
  const isTaken = (candidate: string) => existingLower.has(candidate.toLowerCase()) || readOptional(candidate) !== null;

  const primary = `${WORKFLOW_DIR}${stem}.md`;
  if (!isTaken(primary)) return primary;

  const withHash = `${WORKFLOW_DIR}${stem}-${stableId.slice(0, 6)}.md`;
  if (!isTaken(withHash)) return withHash;

  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${WORKFLOW_DIR}${stem}-${stableId.slice(0, 6)}-${suffix}.md`;
    if (!isTaken(candidate)) return candidate;
  }
  return `${WORKFLOW_DIR}workflow-${stableId}-${Date.now()}.md`;
}

function formatWorkflowMarkdown(params: {
  id: string;
  title: string;
  origin: string;
  steps: string;
  newline: string;
}): string {
  const { id, title, origin, steps, newline } = params;
  const lines = [`# ${title} <!-- syn-wf:${id} -->`, ""];
  if (origin) lines.push(`来源：${origin}`, "");
  lines.push(steps, "");
  return lines.join("\n").replace(/\r?\n/g, newline);
}

export class WorkflowStore {
  private readonly knownGlobalPaths = new Set<string>();

  constructor(
    private readonly store: MarkdownStore,
    private readonly listProjects?: () => ProjectRecord[],
  ) {}

  private collectGlobalWorkflowRelPaths(): string[] {
    const candidates = new Set<string>();
    const shelves = this.store.listShelves((p) => WORKFLOW_DOC_RE.test(p), true);
    for (const shelf of shelves) {
      for (const doc of shelf.docs) {
        if (WORKFLOW_DOC_RE.test(doc.relPath)) candidates.add(doc.relPath);
      }
    }
    for (const relPath of this.knownGlobalPaths) {
      if (WORKFLOW_DOC_RE.test(relPath)) candidates.add(relPath);
    }
    for (const relPath of this.store.lastSyncResult?.paths ?? []) {
      if (WORKFLOW_DOC_RE.test(relPath)) candidates.add(relPath);
    }
    try {
      const recentHistory = this.store.listHistory().slice(0, 50);
      for (const entry of recentHistory) {
        for (const relPath of entry.paths) {
          if (WORKFLOW_DOC_RE.test(relPath)) candidates.add(relPath);
        }
      }
    } catch (err) {
      console.warn("[workflows] 读取历史索引以补全工作流清单失败，已忽略:", err);
    }
    return [...candidates].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }

  private loadGlobalWorkflows(view: "redacted" | "raw", editId?: string) {
    let rawExisting: string | undefined;
    const relPaths = this.collectGlobalWorkflowRelPaths();
    const items: WorkflowItem[] = [];
    const livePaths = new Set<string>();
    const seenIds = new Set<string>();
    let latestUpdatedAt: string | null = null;

    for (const relPath of relPaths) {
      let doc: ReturnType<MarkdownStore["readDoc"]>;
      try {
        doc = this.store.readDoc(relPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.knownGlobalPaths.delete(relPath);
          continue;
        }
        console.warn("[workflows] 读取通用工作流失败，已跳过:", relPath, err);
        continue;
      }

      livePaths.add(doc.relPath);
      // Derive IDs from the same source in both views, including legacy files without a marker.
      const raw = parseSingleWorkflowDoc(doc.relPath, doc.content);
      const parsed = view === "raw" ? raw : parseSingleWorkflowDoc(doc.relPath, redactSecrets(doc.content));
      let id = raw.id;
      if (seenIds.has(id)) {
        const disambiguated = `${id}-${titleId(doc.relPath).slice(0, 6)}`;
        console.warn(`[workflows] 通用工作流 ID 冲突，已区分: ${id} -> ${disambiguated} (${doc.relPath})`);
        id = disambiguated;
      }
      seenIds.add(id);
      if (view === "raw" && id === editId) rawExisting = doc.content;

      if (!latestUpdatedAt || doc.updatedAt > latestUpdatedAt) {
        latestUpdatedAt = doc.updatedAt;
      }
      items.push({
        id,
        title: parsed.title,
        source: parsed.source,
        summary: parsed.summary,
        body: parsed.body,
        scope: "global",
        filePath: doc.relPath,
        readonly: false,
      });
    }

    return { items, latestUpdatedAt, paths: livePaths, rawExisting };
  }

  private loadProjectWorkflows(globalIds: ReadonlySet<string>): { items: WorkflowItem[]; latestUpdatedAt: string | null } {
    if (!this.listProjects) return { items: [], latestUpdatedAt: null };
    let projects: ProjectRecord[];
    try {
      projects = this.listProjects();
    } catch (err) {
      console.warn("[workflows] 获取项目列表失败，跳过项目工作流扫描:", err);
      return { items: [], latestUpdatedAt: null };
    }

    const activeProjects = projects
      .filter((p) => !p.archived && !p.isSystem && Boolean(p.cwd))
      .sort((a, b) => a.projectId.localeCompare(b.projectId));

    interface RawProjectWorkflowEntry {
      project: ProjectRecord;
      relFilePath: string;
      parsed: ReturnType<typeof parseSingleWorkflowDoc>;
      mtimeIso: string;
    }

    const collected: RawProjectWorkflowEntry[] = [];
    let latestUpdatedAt: string | null = null;

    for (const project of activeProjects) {
      try {
        let realCwd: string;
        try {
          realCwd = fs.realpathSync(project.cwd);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            console.warn("[workflows] 解析项目目录失败，已跳过:", project.projectId, err);
          }
          continue;
        }

        const expectedWorkflowsDir = path.join(realCwd, PROJECT_WORKFLOWS_REL_DIR);
        let curSegmentDir = realCwd;
        let missingSegment = false;
        let invalidSegment = false;
        for (const segment of ["docs", "harness", "workflows"]) {
          curSegmentDir = path.join(curSegmentDir, segment);
          const segStat = fs.lstatSync(curSegmentDir, { throwIfNoEntry: false });
          if (!segStat) {
            missingSegment = true;
            break;
          }
          if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
            invalidSegment = true;
            break;
          }
        }
        if (missingSegment) continue;
        if (invalidSegment) {
          console.warn(
            "[workflows] 拒绝经软链跳转或非目录的项目工作流目录:",
            project.projectId,
            curSegmentDir,
          );
          continue;
        }

        const realWorkflowsDir = fs.realpathSync(expectedWorkflowsDir);
        if (realWorkflowsDir !== expectedWorkflowsDir || !isWithinDir(realCwd, realWorkflowsDir)) {
          console.warn(
            "[workflows] 拒绝真实路径与预期工作流目录不一致的项目目录（软链逃逸）:",
            project.projectId,
            expectedWorkflowsDir,
            realWorkflowsDir,
          );
          continue;
        }
        const wfDirRealStat = fs.statSync(realWorkflowsDir);
        if (!wfDirRealStat.isDirectory()) continue;

        const entries = fs.readdirSync(realWorkflowsDir, { withFileTypes: true });
        const mdEntries = entries
          .filter((e) => !e.name.startsWith(".") && /\.md$/i.test(e.name))
          .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

        for (const entry of mdEntries) {
          const candidatePath = path.join(realWorkflowsDir, entry.name);
          let realFile: string;
          let fileStat: fs.Stats;
          try {
            realFile = fs.realpathSync(candidatePath);
            fileStat = fs.statSync(realFile);
          } catch (err) {
            console.warn("[workflows] 跳过无法读取的项目工作流文件:", candidatePath, err);
            continue;
          }
          if (!isWithinDir(realWorkflowsDir, realFile)) {
            console.warn("[workflows] 拒绝越界项目工作流文件（软链逃逸出 workflows 目录）:", project.projectId, candidatePath);
            continue;
          }
          if (!/\.md$/i.test(realFile) || !fileStat.isFile()) {
            console.warn("[workflows] 拒绝非 .md 或非常规文件项目工作流目标:", project.projectId, candidatePath);
            continue;
          }

          let rawContent: string;
          try {
            rawContent = fs.readFileSync(realFile, "utf8");
          } catch (err) {
            console.warn("[workflows] 读取项目工作流内容失败，已跳过:", candidatePath, err);
            continue;
          }

          const relFilePath = `docs/harness/workflows/${entry.name}`;
          const sanitizedContent = redactSecrets(rawContent);
          const rawParsed = parseSingleWorkflowDoc(relFilePath, sanitizedContent);
          const parsed = {
            ...rawParsed,
            title: redactSecrets(rawParsed.title),
            source: redactSecrets(rawParsed.source),
            summary: redactSecrets(rawParsed.summary),
            body: redactSecrets(rawParsed.body),
          };
          const mtimeIso = fileStat.mtime.toISOString();
          if (!latestUpdatedAt || mtimeIso > latestUpdatedAt) {
            latestUpdatedAt = mtimeIso;
          }
          collected.push({ project, relFilePath, parsed, mtimeIso });
        }
      } catch (err) {
        console.warn("[workflows] 扫描项目工作流异常，已隔离跳过:", project.projectId, err);
      }
    }

    const projectBareIdCount = new Map<string, number>();
    for (const entry of collected) {
      const projKey = `${entry.project.projectId}:${entry.parsed.id}`;
      projectBareIdCount.set(projKey, (projectBareIdCount.get(projKey) ?? 0) + 1);
    }

    const usedIds = new Set<string>(globalIds);
    const items: WorkflowItem[] = [];
    for (const entry of collected) {
      const { project, relFilePath, parsed } = entry;
      const bareId = parsed.id;
      const projKey = `${project.projectId}:${bareId}`;
      let resolvedId =
        (projectBareIdCount.get(projKey) ?? 0) > 1
          ? `${project.projectId}:${bareId}:${titleId(relFilePath).slice(0, 6)}`
          : projKey;
      if (usedIds.has(resolvedId)) {
        resolvedId = `${project.projectId}:${bareId}:${titleId(relFilePath).slice(0, 6)}`;
      }
      if ((projectBareIdCount.get(projKey) ?? 0) > 1) {
        console.warn(
          `[workflows] 同项目工作流 ID 冲突，已采用稳定区分 ID: ${bareId} -> ${resolvedId} (${project.name} / ${relFilePath})`,
        );
      }
      usedIds.add(resolvedId);

      items.push({
        id: resolvedId,
        title: parsed.title,
        source: parsed.source,
        summary: parsed.summary,
        body: parsed.body,
        scope: "project",
        filePath: relFilePath,
        projectId: project.projectId,
        projectName: project.name,
        readonly: true,
      });
    }

    return { items, latestUpdatedAt };
  }

  listWorkflows(): WorkflowsPayload {
    const global = this.loadGlobalWorkflows("redacted");
    const usedIds = new Set(global.items.map((i) => i.id));
    const project = this.loadProjectWorkflows(usedIds);
    const items = [...global.items, ...project.items];
    const exists = items.length > 0;
    let updatedAt: string | null = global.latestUpdatedAt;
    if (project.latestUpdatedAt && (!updatedAt || project.latestUpdatedAt > updatedAt)) {
      updatedAt = project.latestUpdatedAt;
    }
    const kbSync = this.store.lastSyncResult?.paths.some((p) => WORKFLOW_DOC_RE.test(p))
      ? this.store.lastSyncResult
      : undefined;
    return {
      docPath: WORKFLOW_DIR,
      exists,
      updatedAt,
      items,
      ...(kbSync && { kbSync }),
    };
  }

  createWorkflow(input: CreateWorkflowRequest, opts?: { by?: string }): WorkflowsPayload {
    const parsed = CreateWorkflowRequest.parse(input);
    const { title, body, source } = parsed;
    if (MARKER_RE.test(body + title) || title.includes("<!--")) {
      throw invalid("标题或正文中不可手动嵌入工作流内部标识");
    }
    if (hasUnclosedCodeFence(body)) {
      throw invalid("请检查 Markdown 代码围栏是否成对闭合");
    }
    const global = this.loadGlobalWorkflows("raw");
    const stableId = titleId(title);
    if (global.items.some((item) => item.id === stableId)) {
      throw invalid("同名工作流已存在", 409);
    }
    const steps = body.replace(SOURCE_LINE_RE, "").trim();
    const origin = (source ?? SOURCE_LINE_RE.exec(body)?.[1].trim() ?? "").trim();
    const content = formatWorkflowMarkdown({
      id: stableId,
      title,
      origin,
      steps,
      newline: "\n",
    });
    if (!checkSecrets(content).ok) {
      throw invalid("工作流不可包含密文、密码、Token 或卡号");
    }
    const relPath = allocateWorkflowRelPath(title, stableId, global.paths, (rel) => this.store.readOptional(rel));
    const change = this.store.applyBatchChanges(
      [{ relPath, content }],
      { by: opts?.by ?? "user", summary: "新增工作流" },
    );
    this.knownGlobalPaths.add(relPath);
    return { ...this.listWorkflows(), ...(change.kbSync && { kbSync: change.kbSync }) };
  }

  updateWorkflow(id: string, patch: UpdateWorkflowRequest, opts?: { by?: string }): WorkflowsPayload {
    const validatedPatch = UpdateWorkflowRequest.parse(patch);
    const { items, rawExisting } = this.loadGlobalWorkflows("raw", id);
    const existing = items.find(item => item.id === id);
    if (!existing || rawExisting === undefined) {
      const project = this.loadProjectWorkflows(new Set(items.map(item => item.id)));
      if (project.items.some(item => item.id === id)) throw invalid("项目工作流为只读，请在项目目录维护", 403);
      throw invalid("工作流已删除", 404);
    }
    const filePath = existing.filePath;
    if (!filePath || !WORKFLOW_DOC_RE.test(filePath)) {
      throw invalid("工作流文件路径无效", 404);
    }

    const newline = rawExisting.includes("\r\n") ? "\r\n" : "\n";
    const merged = CreateWorkflowRequest.parse({
      title: validatedPatch.title ?? existing.title,
      source: validatedPatch.source !== undefined ? validatedPatch.source : existing.source,
      body: validatedPatch.body ?? existing.body,
    });
    if (MARKER_RE.test(merged.body + merged.title) || merged.title.includes("<!--")) {
      throw invalid("标题或正文中不可手动嵌入工作流内部标识");
    }
    if (hasUnclosedCodeFence(merged.body)) {
      throw invalid("请检查 Markdown 代码围栏是否成对闭合");
    }
    const steps = merged.body.replace(SOURCE_LINE_RE, "").trim();
    const origin = (
      validatedPatch.source !== undefined
        ? validatedPatch.source
        : (SOURCE_LINE_RE.exec(merged.body)?.[1].trim() ?? existing.source)
    ).trim();
    // A rename must also preserve comments, whitespace and examples outside the parsed projection.
    const heading = validatedPatch.body === undefined && validatedPatch.source === undefined
      ? findFirstTopHeading(rawExisting) : null;
    const content = heading
      ? rawExisting.slice(0, heading.start) + `# ${merged.title} <!-- syn-wf:${existing.id} -->` +
        (rawExisting[heading.end - 1] === "\n" ? newline : "") + rawExisting.slice(heading.end)
      : formatWorkflowMarkdown({ id: existing.id, title: merged.title, origin, steps, newline });
    if (!checkSecrets(content).ok) {
      throw invalid("工作流不可包含密文、密码、Token 或卡号");
    }
    const change = this.store.applyBatchChanges(
      [{ relPath: filePath, content, expectedFileHash: hashContent(rawExisting) }],
      { by: opts?.by ?? "user", summary: "编辑工作流" },
    );
    this.knownGlobalPaths.add(filePath);
    return { ...this.listWorkflows(), ...(change.kbSync && { kbSync: change.kbSync }) };
  }

  deleteWorkflow(id: string): WorkflowsPayload {
    const all = this.listWorkflows().items;
    const existing = all.find((item) => item.id === id);
    if (!existing) throw invalid("工作流已删除", 404);
    if (existing.readonly || existing.scope === "project") {
      throw invalid("项目工作流为只读，请在项目目录维护", 403);
    }
    const filePath = existing.filePath;
    if (!filePath || !WORKFLOW_DOC_RE.test(filePath)) {
      throw invalid("工作流文件路径无效", 404);
    }
    const change = this.store.deleteDoc(filePath, { by: "user", summary: "删除工作流" });
    this.knownGlobalPaths.delete(filePath);
    return { ...this.listWorkflows(), ...(change.kbSync && { kbSync: change.kbSync }) };
  }

  resolveWorkflowsForPrompt(ids?: string[], { projectId }: { projectId?: string } = {}): WorkflowItem[] {
    if (!ids?.length) return [];
    const allItems = this.listWorkflows().items.filter((item) =>
      item.scope === "global" || (projectId && item.scope === "project" && item.projectId === projectId),
    );
    const byId = new Map(allItems.map((item) => [item.id, item]));
    const projectByBareId = new Map<string, WorkflowItem[]>();
    for (const item of allItems) {
      if (item.scope !== "project" || !item.projectId) continue;
      const prefix = `${item.projectId}:`;
      if (!item.id.startsWith(prefix)) continue;
      const suffix = item.id.slice(prefix.length);
      const bareId = suffix.includes(":") ? suffix.slice(0, suffix.indexOf(":")) : suffix;
      if (!bareId) continue;
      const list = projectByBareId.get(bareId) ?? [];
      list.push(item);
      projectByBareId.set(bareId, list);
    }
    const resolved: WorkflowItem[] = [];
    const resolvedIds = new Set<string>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const exact = byId.get(id);
      if (exact) {
        if (!resolvedIds.has(exact.id)) {
          resolvedIds.add(exact.id);
          resolved.push(exact);
        }
        continue;
      }
      if (!id.includes(":")) {
        const legacyCandidates = projectByBareId.get(id);
        if (legacyCandidates?.length === 1) {
          const single = legacyCandidates[0];
          if (!resolvedIds.has(single.id)) {
            resolvedIds.add(single.id);
            resolved.push(single);
          }
          continue;
        }
      }
      missing.push(id);
    }
    if (missing.length) {
      console.warn("[workflows] 未找到以下工作流 ID，已跳过:", missing.join(", "));
    }
    return resolved;
  }
}

export function buildWorkflowPromptPrefix(items: WorkflowItem[]) {
  if (!items.length) return "";
  return "[本轮指定工作流]\n\n" + items.map((i) => "## " + i.title + "\n" + i.body).join("\n\n") + "\n\n---\n[用户消息]\n";
}

export function isSafePureLaborWorkflow(workflow: WorkflowItem): boolean {
  if (workflow.scope !== "global") return false;
  return Object.values(workflow).every((value) => typeof value !== "string" ||
    (!value.includes("[REDACTED]") && checkSecrets(value).ok && !containsSensitivePathReference(value) && redactDiagnosticText(value) === value));
}

export function buildSanitizedPureLaborWorkflowPrefix(items: WorkflowItem[]) {
  return buildWorkflowPromptPrefix(items.filter(isSafePureLaborWorkflow));
}
