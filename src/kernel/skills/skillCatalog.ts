import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SkillDetail,
  SkillsListPayload,
  type ProjectRecord,
  type SkillSourceEntry,
  type SkillSourceKind,
  type SkillSummary,
} from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { resolveSkillDisplay } from "../../shared/skillDisplayCatalog";
import { httpError } from "../db";

const MAX_DIR_DEPTH = 6;
const MAX_FILES_PER_SKILL = 2000;
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
const AGY_CLI_HOMES_RE = /^(.*?)[/\\]\.local[/\\]state[/\\]lenny[/\\]agy-cli-homes(?:[/\\].*)?$/;

const SOURCE_LABELS: Record<SkillSourceKind, string> = {
  agents: "Agents",
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "antigravity-builtin": "Antigravity 内置",
  project: "项目",
};

const SOURCE_PRIORITY: readonly SkillSourceKind[] = [
  "agents",
  "project",
  "claude",
  "codex",
  "gemini",
  "antigravity-builtin",
];

interface WhitelistRoot {
  kind: SkillSourceKind;
  label: string;
  rawPath: string;
  realPath: string;
  scanCodexSystem?: boolean;
  projectId?: string;
  projectName?: string;
}

interface ScannedSkillRecord {
  summary: SkillSummary;
  realSkillMd: string;
}

export interface SkillCatalogOptions {
  machineId: string;
  machineName: string;
  listProjects?: () => ProjectRecord[];
  userHome?: string;
  /** Explicit home list (mainly for deterministic isolated tests). */
  homes?: string[];
  codexHome?: string;
}

function isPathWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isPathWithinAnyRoot(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathWithinRoot(target, root));
}

function redactSkillText(text: string): string {
  return redactSecrets(text);
}

function tryRealDirectory(dirPath: string): string | null {
  try {
    const real = fs.realpathSync(dirPath);
    const stat = fs.statSync(real);
    return stat.isDirectory() ? real : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return null;
    }
    return null;
  }
}

function resolveCandidateHomes(options: SkillCatalogOptions): string[] {
  const rawCandidates: string[] = [];
  if (options.homes && options.homes.length > 0) {
    rawCandidates.push(...options.homes);
  } else {
    if (options.userHome) rawCandidates.push(options.userHome);
    if (process.env.SYN_USER_HOME) rawCandidates.push(process.env.SYN_USER_HOME);
    rawCandidates.push(os.homedir());
    if (process.env.HOME) rawCandidates.push(process.env.HOME);
    if (process.env.USERPROFILE) rawCandidates.push(process.env.USERPROFILE);
    try {
      const infoHome = os.userInfo().homedir;
      if (infoHome) rawCandidates.push(infoHome);
    } catch (err) {
      console.warn("[skills] 读取系统用户信息 HOME 失败，已使用环境变量回退:", err);
    }
  }

  const expanded: string[] = [];
  for (const candidate of rawCandidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    expanded.push(trimmed);
    const agyMatch = AGY_CLI_HOMES_RE.exec(trimmed);
    if (agyMatch?.[1]) {
      expanded.push(agyMatch[1]);
    }
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const dir of expanded) {
    const real = tryRealDirectory(dir);
    if (real && !seen.has(real)) {
      seen.add(real);
      resolved.push(real);
    }
  }
  return resolved;
}

function collectWhitelistRoots(options: SkillCatalogOptions): WhitelistRoot[] {
  const roots: WhitelistRoot[] = [];
  const seenKey = new Set<string>();

  const addRoot = (entry: Omit<WhitelistRoot, "realPath">) => {
    const realPath = tryRealDirectory(entry.rawPath);
    if (!realPath) return;
    const dedupKey = `${entry.kind}:${entry.projectId ?? ""}:${realPath}`;
    if (seenKey.has(dedupKey)) return;
    seenKey.add(dedupKey);
    roots.push({ ...entry, realPath });
  };

  const homes = resolveCandidateHomes(options);
  for (const home of homes) {
    addRoot({
      kind: "agents",
      label: SOURCE_LABELS.agents,
      rawPath: path.join(home, ".agents", "skills"),
    });
    addRoot({
      kind: "claude",
      label: SOURCE_LABELS.claude,
      rawPath: path.join(home, ".claude", "skills"),
    });
    addRoot({
      kind: "codex",
      label: SOURCE_LABELS.codex,
      rawPath: path.join(home, ".codex", "skills"),
      scanCodexSystem: true,
    });
    addRoot({
      kind: "gemini",
      label: SOURCE_LABELS.gemini,
      rawPath: path.join(home, ".gemini", "config", "skills"),
    });
    addRoot({
      kind: "antigravity-builtin",
      label: SOURCE_LABELS["antigravity-builtin"],
      rawPath: path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"),
    });
  }

  const codexHome = options.codexHome ?? (options.homes ? undefined : process.env.CODEX_HOME);
  if (codexHome?.trim()) {
    addRoot({
      kind: "codex",
      label: SOURCE_LABELS.codex,
      rawPath: path.join(codexHome.trim(), "skills"),
      scanCodexSystem: true,
    });
  }

  let projects: ProjectRecord[] = [];
  if (options.listProjects) {
    try {
      projects = options.listProjects();
    } catch (err) {
      console.warn("[skills] 获取项目列表失败，跳过项目 Skill 扫描:", err);
      projects = [];
    }
  }

  for (const project of projects) {
    if (project.archived || project.isSystem || !project.cwd) continue;
    const realCwd = tryRealDirectory(project.cwd);
    if (!realCwd) continue;
    for (const relSub of [path.join(".agents", "skills"), path.join(".claude", "skills")]) {
      const rawPath = path.join(realCwd, relSub);
      const realPath = tryRealDirectory(rawPath);
      if (!realPath) continue;
      if (!isPathWithinRoot(realPath, realCwd)) {
        console.warn("[skills] 拒绝越界项目技能根目录（软链逃逸）:", project.projectId, rawPath);
        continue;
      }
      const dedupKey = `project:${project.projectId}:${realPath}`;
      if (seenKey.has(dedupKey)) continue;
      seenKey.add(dedupKey);
      roots.push({
        kind: "project",
        label: SOURCE_LABELS.project,
        rawPath,
        realPath,
        projectId: project.projectId,
        projectName: project.name,
      });
    }
  }

  return roots;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      return first === '"' ? inner.replace(/\\(["\\nrt])/g, (_, ch) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch)) : inner.replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseFrontmatterAndFallback(
  rawText: string,
  fallbackName: string,
): { name: string; description: string } {
  const text = rawText.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  let fmName = "";
  let fmDescription = "";
  let bodyStartLine = 0;

  if (lines[0]?.trim() === "---") {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === "---" || t === "...") {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      bodyStartLine = endIdx + 1;
      const fmLines = lines.slice(1, endIdx);
      for (let i = 0; i < fmLines.length; i++) {
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(fmLines[i]);
        if (!match) continue;
        const key = match[1].toLowerCase();
        if (key !== "name" && key !== "description") continue;
        const rawVal = match[2].trim();
        let value = "";
        if (/^[>|][+-]?$/.test(rawVal)) {
          const isFolded = rawVal.startsWith(">");
          const blockLines: string[] = [];
          while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1]) || fmLines[i + 1].trim() === "")) {
            i++;
            blockLines.push(fmLines[i].trim());
          }
          value = (isFolded ? blockLines.join(" ") : blockLines.join("\n")).replace(/\s+/g, " ").trim();
        } else if (rawVal) {
          const contLines = [unquoteYamlScalar(rawVal)];
          while (i + 1 < fmLines.length && /^\s+\S/.test(fmLines[i + 1])) {
            i++;
            contLines.push(fmLines[i].trim());
          }
          value = contLines.join(" ").replace(/\s+/g, " ").trim();
        } else {
          const blockLines: string[] = [];
          while (i + 1 < fmLines.length && /^\s+\S/.test(fmLines[i + 1])) {
            i++;
            blockLines.push(fmLines[i].trim());
          }
          value = unquoteYamlScalar(blockLines.join(" ")).replace(/\s+/g, " ").trim();
        }
        if (key === "name" && value) fmName = value;
        if (key === "description" && value) fmDescription = value;
      }
    }
  }

  let description = fmDescription;
  if (!description) {
    const bodyLines = lines.slice(bodyStartLine);
    for (const line of bodyLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("<!--") || trimmed === "---") continue;
      const cleaned = trimmed
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s*/, "")
        .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
        .replace(/[*_`~]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) {
        description = [...cleaned].slice(0, 240).join("");
        break;
      }
    }
  }

  return {
    name: fmName || fallbackName,
    description: description || "暂无用途说明",
  };
}

function measureSkillDirectory(
  realSkillDir: string,
  allowedRootRealPaths: readonly string[],
): { totalDirSizeBytes: number; fileCount: number } {
  let totalDirSizeBytes = 0;
  let fileCount = 0;
  const visitedDirs = new Set<string>();

  const walk = (currentDir: string, depth: number) => {
    if (depth > MAX_DIR_DEPTH || fileCount >= MAX_FILES_PER_SKILL) return;
    let dirStat: fs.Stats;
    try {
      dirStat = fs.statSync(currentDir);
    } catch (err) {
      console.warn("[skills] 统计技能目录状态失败:", currentDir, err);
      return;
    }
    const dirKey = `${dirStat.dev}:${dirStat.ino}:${currentDir}`;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      console.warn("[skills] 遍历技能子目录失败:", currentDir, err);
      return;
    }

    for (const entry of entries) {
      if (fileCount >= MAX_FILES_PER_SKILL) break;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(currentDir, entry.name);
      let realEntry: string;
      let stat: fs.Stats;
      try {
        realEntry = fs.realpathSync(full);
        stat = fs.statSync(realEntry);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          console.warn("[skills] 跳过不可读技能目录条目:", full, err);
        }
        continue;
      }
      if (!isPathWithinRoot(realEntry, realSkillDir) || !isPathWithinAnyRoot(realEntry, allowedRootRealPaths)) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(realEntry, depth + 1);
      } else if (stat.isFile()) {
        fileCount++;
        totalDirSizeBytes += stat.size;
      }
    }
  };

  walk(realSkillDir, 0);
  return { totalDirSizeBytes, fileCount };
}

function stableSkillId(realSkillMd: string): string {
  return createHash("sha256").update(realSkillMd).digest("hex").slice(0, 16);
}

function choosePrimarySource(
  sources: readonly SkillSourceEntry[],
  realSkillMd: string,
  roots: readonly WhitelistRoot[],
): SkillSourceEntry {
  // Prefer a source whose owning whitelist root actually contains the real SKILL.md target.
  const owningSources = sources.filter((src) =>
    roots.some(
      (r) =>
        r.kind === src.kind &&
        r.projectId === src.projectId &&
        isPathWithinRoot(realSkillMd, r.realPath),
    ),
  );
  const pool = owningSources.length > 0 ? owningSources : sources;
  return [...pool].sort((a, b) => {
    const pa = SOURCE_PRIORITY.indexOf(a.kind);
    const pb = SOURCE_PRIORITY.indexOf(b.kind);
    return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb) || a.path.localeCompare(b.path);
  })[0]!;
}

function collectCandidateSkillDirs(root: WhitelistRoot, allowedRootRealPaths: readonly string[]): string[] {
  const result: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root.realPath, { withFileTypes: true });
  } catch (err) {
    console.warn("[skills] 扫描技能根目录失败:", root.realPath, err);
    return result;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      if (root.scanCodexSystem && entry.name === ".system") {
        const sysDir = path.join(root.realPath, ".system");
        const realSys = tryRealDirectory(sysDir);
        if (!realSys || !isPathWithinAnyRoot(realSys, allowedRootRealPaths)) {
          console.warn("[skills] 拒绝越界 Codex .system 目录:", sysDir);
          continue;
        }
        try {
          for (const sub of fs.readdirSync(realSys, { withFileTypes: true })) {
            if (sub.name.startsWith(".")) continue;
            result.push(path.join(sysDir, sub.name));
          }
        } catch (err) {
          console.warn("[skills] 扫描 Codex .system 目录失败:", realSys, err);
        }
      }
      continue;
    }
    result.push(path.join(root.rawPath, entry.name));
  }
  return result;
}

function scanAllSkills(options: SkillCatalogOptions): {
  records: ScannedSkillRecord[];
  allowedRootRealPaths: string[];
} {
  const roots = collectWhitelistRoots(options);
  const allowedRootRealPaths = [...new Set(roots.map((r) => r.realPath))];
  const byRealSkillMd = new Map<
    string,
    {
      realSkillMd: string;
      realSkillDir: string;
      stat: fs.Stats;
      sources: SkillSourceEntry[];
    }
  >();

  for (const root of roots) {
    const candidateDirs = collectCandidateSkillDirs(root, allowedRootRealPaths);
    for (const candidateDir of candidateDirs) {
      const rawSkillMd = path.join(candidateDir, "SKILL.md");
      let realSkillMd: string;
      let realSkillDir: string;
      let stat: fs.Stats;
      try {
        realSkillMd = fs.realpathSync(rawSkillMd);
        realSkillDir = fs.realpathSync(candidateDir);
        stat = fs.statSync(realSkillMd);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" && (err as NodeJS.ErrnoException)?.code !== "ENOTDIR") {
          console.warn("[skills] 跳过不可读 Skill 条目:", rawSkillMd, err);
        }
        continue;
      }

      if (!stat.isFile()) continue;
      if (
        !isPathWithinAnyRoot(realSkillMd, allowedRootRealPaths) ||
        !isPathWithinAnyRoot(realSkillDir, allowedRootRealPaths)
      ) {
        console.warn("[skills] 拒绝越界软链 Skill 目标:", rawSkillMd, "->", realSkillMd);
        continue;
      }

      const sourceEntry: SkillSourceEntry = {
        kind: root.kind,
        label: root.projectName ? `${root.label} · ${root.projectName}` : root.label,
        path: rawSkillMd,
        ...(root.projectId ? { projectId: root.projectId } : {}),
        ...(root.projectName ? { projectName: root.projectName } : {}),
      };

      const existing = byRealSkillMd.get(realSkillMd);
      if (existing) {
        const dup = existing.sources.some(
          (s) => s.kind === sourceEntry.kind && s.path === sourceEntry.path && s.projectId === sourceEntry.projectId,
        );
        if (!dup) existing.sources.push(sourceEntry);
      } else {
        byRealSkillMd.set(realSkillMd, {
          realSkillMd,
          realSkillDir,
          stat,
          sources: [sourceEntry],
        });
      }
    }
  }

  const records: ScannedSkillRecord[] = [];
  for (const entry of byRealSkillMd.values()) {
    let rawContent = "";
    try {
      if (entry.stat.size <= MAX_SKILL_FILE_BYTES) {
        rawContent = fs.readFileSync(entry.realSkillMd, "utf8");
      }
    } catch (err) {
      console.warn("[skills] 读取 Skill 摘要失败，已跳过:", entry.realSkillMd, err);
      continue;
    }

    const fallbackName = path.basename(entry.realSkillDir);
    const { name, description } = parseFrontmatterAndFallback(
      redactSkillText(rawContent),
      redactSkillText(fallbackName),
    );
    const primary = choosePrimarySource(entry.sources, entry.realSkillMd, roots);
    const { totalDirSizeBytes, fileCount } = measureSkillDirectory(entry.realSkillDir, allowedRootRealPaths);
    const sortedSources: SkillSourceEntry[] = [...entry.sources]
      .sort((a, b) => {
        const pa = SOURCE_PRIORITY.indexOf(a.kind);
        const pb = SOURCE_PRIORITY.indexOf(b.kind);
        return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb) || a.path.localeCompare(b.path);
      })
      .map((s) => ({
        ...s,
        label: redactSkillText(s.label),
        ...(s.projectName ? { projectName: redactSkillText(s.projectName) } : {}),
      }));

    const display = resolveSkillDisplay({ name, description, path: entry.realSkillMd });
    const summary: SkillSummary = {
      id: stableSkillId(entry.realSkillMd),
      name: redactSkillText(name),
      description: redactSkillText(description),
      displayName: redactSkillText(display.displayName),
      summaryZh: redactSkillText(display.summaryZh),
      primarySource: primary.kind,
      primarySourceLabel: redactSkillText(primary.label),
      sources: sortedSources,
      path: entry.realSkillMd,
      sizeBytes: entry.stat.size,
      totalDirSizeBytes,
      fileCount,
      updatedAt: entry.stat.mtime.toISOString(),
      machineId: options.machineId,
      machineName: redactSkillText(options.machineName),
      ...(primary.kind === "project" && primary.projectId
        ? {
            projectId: primary.projectId,
            ...(primary.projectName ? { projectName: redactSkillText(primary.projectName) } : {}),
          }
        : {}),
    };

    records.push({ summary, realSkillMd: entry.realSkillMd });
  }

  records.sort(
    (a, b) =>
      a.summary.name.localeCompare(b.summary.name, "zh-CN") ||
      a.summary.id.localeCompare(b.summary.id),
  );

  return { records, allowedRootRealPaths };
}

export class SkillCatalog {
  constructor(private readonly options: SkillCatalogOptions) {}

  listSkills(): SkillsListPayload {
    const { records } = scanAllSkills(this.options);
    return SkillsListPayload.parse({
      machineId: this.options.machineId,
      machineName: this.options.machineName,
      scannedAt: new Date().toISOString(),
      items: records.map((r) => r.summary),
    });
  }

  readSkillDetail(id: string): SkillDetail {
    const cleanId = id.trim();
    if (!cleanId || !/^[a-f0-9]{8,64}$/i.test(cleanId)) {
      throw httpError(404, "未找到对应的 Skill");
    }
    const { records, allowedRootRealPaths } = scanAllSkills(this.options);
    const target = records.find((r) => r.summary.id === cleanId);
    if (!target) {
      throw httpError(404, "未找到对应的 Skill");
    }

    let verifiedReal: string;
    let stat: fs.Stats;
    try {
      verifiedReal = fs.realpathSync(target.realSkillMd);
      stat = fs.statSync(verifiedReal);
    } catch (err) {
      console.warn("[skills] 读取 Skill 正文前校验失败:", cleanId, err);
      throw httpError(404, "Skill 文件已不存在");
    }

    if (!isPathWithinAnyRoot(verifiedReal, allowedRootRealPaths)) {
      throw httpError(403, "越界 Skill 路径已拒绝");
    }
    if (!stat.isFile()) {
      throw httpError(403, "仅允许读取普通 Skill 文件");
    }
    if (stat.size > MAX_SKILL_FILE_BYTES) {
      throw httpError(413, "Skill 文件过大，拒绝读取");
    }

    const raw = fs.readFileSync(verifiedReal, "utf8");
    const content = redactSkillText(raw);
    return SkillDetail.parse({
      ...target.summary,
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
      content,
    });
  }
}

export function createSkillCatalog(options: SkillCatalogOptions): SkillCatalog {
  return new SkillCatalog(options);
}
