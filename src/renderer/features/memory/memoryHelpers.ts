import { z } from "zod";
import type { KbDoc, KbSyncState, KbSyncStatus, MemoryChangeDetail } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";

export const KbDocWithHashSchema = z.object({
  readOnly: z.boolean().optional(),
  relPath: z.string(),
  title: z.string(),
  shelf: z.string(),
  updatedAt: z.string(),
  sizeBytes: z.number(),
  deprecated: z.boolean().optional(),
  deprecationNotice: z.string().optional(),
  content: z.string(),
  fileHash: z.string().optional(),
  stale: z.boolean().optional(),
  syncError: z.string().optional(),
});

export const KbDocSaveResponseSchema = KbDocWithHashSchema.extend({
  changeId: z.string().optional(),
  kbSync: z
    .object({
      status: z.enum(["synced", "pending", "failed", "skipped", "disabled"]).optional(),
      detail: z.string().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});

export function isProtectedKbDoc(relPath: string): boolean {
  const norm = relPath.trim().toLowerCase();
  return norm === "体检.md" || norm === "想法台账.md" || norm.endsWith("/体检.md") || norm.endsWith("/想法台账.md");
}

export function isKbOfflineReadOnly(status?: KbSyncStatus | null): boolean {
  if (!status) return false;
  if (status.writeMode === "read-only") return true;
  if (status.primary && !status.primary.reachable) return true;
  return false;
}

export interface KbDocBaselineResult {
  content: string;
  fileHash?: string;
  degraded: boolean;
}

export async function loadKbDocBaseline(
  nodeId: string,
  relPath: string,
  fallbackContent: string,
  fallbackFileHash?: string,
): Promise<KbDocBaselineResult> {
  try {
    const api = wb.governanceClient(nodeId);
    if (api && typeof api.request === "function") {
      const fresh = await api.request(`/api/kb/doc?path=${encodeURIComponent(relPath)}&fresh=true`, KbDocWithHashSchema);
      if (fresh && typeof fresh.content === "string") {
        return {
          content: fresh.content,
          fileHash: fresh.fileHash ?? fallbackFileHash,
          degraded: Boolean(fresh.stale),
        };
      }
    }
  } catch {
    // Fallback to loaded doc content and fileHash when fresh probe fails or times out so editing is never blocked.
  }
  return {
    content: fallbackContent,
    ...(fallbackFileHash !== undefined ? { fileHash: fallbackFileHash } : {}),
    degraded: true,
  };
}

export async function saveKbDocDirect(
  nodeId: string,
  relPath: string,
  content: string,
  expectedFileHash?: string,
) {
  return await wb.governanceClient(nodeId).request("/api/kb/doc", KbDocSaveResponseSchema, {
    method: "POST",
    body: JSON.stringify({
      relPath,
      content,
      ...(expectedFileHash !== undefined ? { expectedFileHash } : {}),
    }),
  });
}

export interface KbJumpTarget {
  nodeId?: string;
  relPath: string;
  line?: number;
  query?: string;
  snippet?: string;
  seq: number;
}

export type Ask = (nodeId: string, doc: KbDoc) => Promise<void>;

export const PRIMARY_SYNC_STATE_LABELS: Record<KbSyncState, string> = {
  not_git_repo: "未接入 Git",
  read_only: "只读模式",
  up_to_date: "已对齐远端知识主本",
  fast_forwarded: "已快进对齐主本",
  ff_blocked_by_local_changes: "本机镜像有直接改动，阻挡对齐主本",
  fetch_failed: "远端知识主本连续失联",
  diverged: "本机镜像与远端知识主本分叉",
  publish_failed: "未写入远端知识主本（本机没有改动）",
  local_ahead_unpublished: "本机镜像有未对齐提交",
  dirty_working_tree: "本机镜像有直接改动（存在未提交文件）",
  index_rebuild_failed: "知识库索引重建失败",
  inspect_pending: "正在核对远端知识主本状态",
  inspect_failed: "远端知识主本状态检查失败",
  publish_pending: "远端知识主本写入结果核对中",
};

export const LEGACY_SYNC_STATE_LABELS: Record<KbSyncState, string> = {
  not_git_repo: "未接入 Git",
  read_only: "只读模式",
  up_to_date: "已同步",
  fast_forwarded: "已快进同步",
  ff_blocked_by_local_changes: "快进同步被本地改动阻挡",
  fetch_failed: "中心仓连接失败",
  diverged: "本地与中心仓历史分叉",
  publish_failed: "同步发布失败",
  local_ahead_unpublished: "本地提交尚未推送",
  dirty_working_tree: "知识库存在未提交改动",
  index_rebuild_failed: "知识库索引重建失败",
  inspect_pending: "正在检查同步状态",
  inspect_failed: "同步状态检查失败",
  publish_pending: "后台同步进行中",
};

export type KbPrimaryFreshnessInfo =
  | { tier: "none"; headerText: null; bannerText: null }
  | { tier: "online"; headerText: string; bannerText: null }
  | { tier: "gray_le_1h"; headerText: string; bannerText: null }
  | { tier: "amber_1h_4h"; headerText: string; bannerText: string }
  | { tier: "unhealthy"; headerText: string; bannerText: null };

function formatAgoText(ageMs: number): string {
  if (ageMs < 60_000) return "刚刚";
  if (ageMs < 3_600_000) return `${Math.max(1, Math.floor(ageMs / 60_000))} 分钟前`;
  if (ageMs < 86_400_000) return `${Math.max(1, Math.floor(ageMs / 3_600_000))} 小时前`;
  return `${Math.max(1, Math.floor(ageMs / 86_400_000))} 天前`;
}

export function classifyKbPrimaryFreshness(
  status?: KbSyncStatus | null,
  nowMs = Date.now(),
): KbPrimaryFreshnessInfo {
  if (!status) return { tier: "none", headerText: null, bannerText: null };
  if (!status.healthy) return { tier: "unhealthy", headerText: "主本同步异常", bannerText: null };
  const p = status.primary;
  if (!p) return { tier: "none", headerText: null, bannerText: null };

  const offlineSinceMs = p.offlineSinceAt ? Date.parse(p.offlineSinceAt) : Number.NaN;
  const lastContactMs = p.lastContactAt ? Date.parse(p.lastContactAt) : Number.NaN;
  const syncAgeMs =
    typeof p.mirrorAgeMs === "number" && Number.isFinite(p.mirrorAgeMs)
      ? Math.max(0, p.mirrorAgeMs)
      : Number.isFinite(lastContactMs)
        ? Math.max(0, nowMs - lastContactMs)
        : undefined;

  if (p.reachable) {
    let headerText = "远端知识主本 · 刚刚同步";
    if (syncAgeMs !== undefined) {
      if (syncAgeMs < 5_000) headerText = "远端知识主本 · 刚刚同步";
      else if (syncAgeMs < 60_000) headerText = `远端知识主本 · ${Math.floor(syncAgeMs / 1000)} 秒前同步`;
      else if (syncAgeMs < 3_600_000) headerText = `远端知识主本 · ${Math.floor(syncAgeMs / 60_000)} 分钟前同步`;
      else headerText = `远端知识主本 · ${Math.floor(syncAgeMs / 3_600_000)} 小时前同步`;
    }
    return { tier: "online", headerText, bannerText: null };
  }

  const offlineMs = Number.isFinite(offlineSinceMs) ? Math.max(0, nowMs - offlineSinceMs) : 0;
  const lastSyncText = syncAgeMs !== undefined ? formatAgoText(syncAgeMs) : null;
  if (offlineMs > 60 * 60_000) {
    return {
      tier: "amber_1h_4h",
      headerText: lastSyncText ? `远端主本暂未连上 · ${lastSyncText}` : "远端主本暂未连上",
      bannerText: lastSyncText
        ? `远端主本暂未连上，当前读取本机镜像（上次同步 ${lastSyncText}）`
        : "远端主本暂未连上，当前读取本机镜像",
    };
  }
  return {
    tier: "gray_le_1h",
    headerText: lastSyncText ? `离线只读镜像 · 上次同步 ${lastSyncText}` : "离线只读镜像 · 刚刚断开",
    bannerText: null,
  };
}

type DiffLines = MemoryChangeDetail["files"][number]["diffLines"];
export function readableDiff(lines: DiffLines) {
  let hiddenBefore = false,
    hiddenAfter = false;
  let fenceBefore = false,
    fenceAfter = false;
  const hasStart = lines.some((l) => l.text.trim() === "<!-- SYN_LEDGER_DATA_START -->");
  const hasEnd = lines.some((l) => l.text.trim() === "<!-- SYN_LEDGER_DATA_END -->");
  const hideLedger = hasStart && hasEnd;

  const visible = lines.filter(({ type, text }) => {
    const trimmed = text.trim();
    if (hideLedger) {
      const start = trimmed === "<!-- SYN_LEDGER_DATA_START -->";
      const end = trimmed === "<!-- SYN_LEDGER_DATA_END -->";
      const hide = start || end || (type !== "add" && hiddenBefore) || (type !== "del" && hiddenAfter);
      if (start || end) {
        if (type !== "add") hiddenBefore = start;
        if (type !== "del") hiddenAfter = start;
      }
      if (hide) return false;
    }
    if (/^```/.test(trimmed)) {
      if (type !== "add") fenceBefore = !fenceBefore;
      if (type !== "del") fenceAfter = !fenceAfter;
      return false;
    }
    if ((type !== "add" && fenceBefore) || (type !== "del" && fenceAfter)) return false;
    return true;
  });
  const result: DiffLines = [];
  let omitted = 0;
  function flush() {
    if (omitted) result.push({ type: "ctx", text: `⋯ 省略 ${omitted} 行未改动` });
    omitted = 0;
  }
  visible.forEach((line, index) => {
    if (visible.slice(Math.max(0, index - 2), index + 3).some((l) => l.type !== "ctx")) {
      flush();
      result.push(line);
    } else omitted++;
  });
  flush();
  return result;
}

function stripMdSyntax(line: string): string {
  return line
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\\\|/g, "|")
    .trim();
}

function isBoilerplateLine(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (/^```/.test(s)) return true;
  if (/^\|[\s-:|]+\|$/.test(s)) return true;
  if (/^\|\s*(编号|项目|名称|日期)\s*\|/.test(s)) return true;
  if (/^<!--.*-->$/.test(s)) return true;
  if (/^#{1,3}\s+(想法台账|最近动态|总览|我的想法|资产总表|教训库|覆盖清单与程序事实|结论|定论|依据|摘要|文件入口)\s*$/.test(s))
    return true;
  if (/^[\[\]{},]+$/.test(s)) return true;
  return false;
}

function splitEscapedPipe(row: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (row[i] === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += row[i];
    }
  }
  cells.push(cur);
  return cells;
}

function parseReadableItem(raw: string): { project?: string; text: string } | null {
  if (isBoilerplateLine(raw)) return null;
  const s = raw.trim();
  if (s.startsWith("|") && s.endsWith("|")) {
    const cells = splitEscapedPipe(s.slice(1, -1)).map((c) => stripMdSyntax(c));
    if (cells.length >= 3 && /^#?\d+$/.test(cells[0])) {
      return { project: cells[1] || undefined, text: cells[2] || cells.slice(1).join(" · ") };
    }
    const meaningful = cells.filter(Boolean);
    if (!meaningful.length) return null;
    return { text: meaningful.slice(0, 3).join(" · ") };
  }
  const clean = stripMdSyntax(s);
  return clean ? { text: clean } : null;
}

export function summarizeFileDiff(
  relPath: string,
  lines: DiffLines,
): {
  title: string;
  oneLine: string;
  highlights: string[];
} {
  const title = relPath.split(/[\\/]/).pop()?.replace(/\.md$/i, "") || relPath;
  const visible = readableDiff(lines);
  const addedItems = visible
    .filter((l) => l.type === "add")
    .map((l) => parseReadableItem(l.text))
    .filter((x): x is { project?: string; text: string } => !!x);
  const removedItems = visible
    .filter((l) => l.type === "del")
    .map((l) => parseReadableItem(l.text))
    .filter((x): x is { project?: string; text: string } => !!x);

  const projects = [...new Set([...addedItems, ...removedItems].map((i) => i.project).filter(Boolean))] as string[];
  const projectHint =
    projects.length > 0
      ? `（涉及 ${projects.slice(0, 2).join("、")}${projects.length > 2 ? ` 等 ${projects.length} 个项目` : ""}）`
      : "";

  let oneLine: string;
  if (addedItems.length && removedItems.length) {
    oneLine = `更新了 ${Math.max(addedItems.length, removedItems.length)} 处内容${projectHint}`;
  } else if (addedItems.length) {
    const firstSample = addedItems[0].text.slice(0, 42);
    oneLine =
      addedItems.length === 1
        ? `新增：${firstSample}${addedItems[0].text.length > 42 ? "…" : ""}`
        : `新增 ${addedItems.length} 条记录${projectHint}`;
  } else if (removedItems.length) {
    oneLine = `移除 ${removedItems.length} 条记录${projectHint}`;
  } else {
    oneLine = "仅调整格式或内部元数据";
  }

  const formatHighlight = (i: { project?: string; text: string }, prefix = "") => {
    const label = prefix + (i.project ? `${i.project}：${i.text}` : i.text);
    return label.length > 72 ? label.slice(0, 72) + "…" : label;
  };
  const highlights = addedItems.length
    ? addedItems.slice(0, 4).map((i) => formatHighlight(i))
    : removedItems.slice(0, 4).map((i) => formatHighlight(i, "移除："));
  return { title, oneLine, highlights };
}

export function actorLabel(by: string): string {
  return (
    (
      {
        automation: "自动沉淀",
        distill: "收尾沉淀",
        "archive-distill": "归档沉淀",
        "daily-summary": "每日总结",
        user: "手动修改",
      } as Record<string, string>
    )[by] ?? by
  );
}

export type MemoryChangeCategory = "core" | "sync" | "backup";
export type MemoryChangeClassifyInput = {
  paths: readonly string[];
  by: string;
  summary: string;
  source?: string;
  revertable?: boolean;
};

const MEMORY_CHANGE_CATEGORY_LABELS: Record<MemoryChangeCategory, string> = {
  core: "核心结论",
  sync: "例行同步",
  backup: "每日备份",
};
const ROUTINE_MEMORY_FILES = new Set([
  "扫描摘要.md",
  "续费台账.md",
  "续费与成本台账.md",
  "资产总表.md",
  "体检.md",
  "想法台账.md",
  "工作流.md",
  "workflows.md",
].map((name) => name.toLowerCase()));
const ROUTINE_MEMORY_DIRECTORIES = new Set([
  "工具",
  "工作流",
  "每日总结",
  "每日总结-本机",
  "沉淀",
  "本机沉淀",
  "本机沉淀-本机",
  "情报雷达收件箱",
  "每日任务记录",
].map((name) => name.toLowerCase()));

function memoryPathSegments(path: string) {
  return path.replace(/\\/g, "/").split("/").filter(Boolean);
}

function memoryFileName(path: string) {
  return memoryPathSegments(path).at(-1) ?? path;
}

export function memoryDocBase(path: string) {
  return memoryFileName(path).replace(/\.md$/i, "");
}

function isCoreMemoryPath(path: string) {
  const segments = memoryPathSegments(path);
  const base = memoryDocBase(path);
  if (segments.some((s) => s.toLowerCase() === "00-secondme")) return true;
  return (
    base === "我是谁" ||
    base === "总览" ||
    base === "我的想法" ||
    base.startsWith("项目卡-") ||
    base.startsWith("决策") ||
    base.startsWith("教训") ||
    base.startsWith("经验")
  );
}

function isRoutineMemoryPath(path: string) {
  const segments = memoryPathSegments(path);
  const fileName = (segments.at(-1) ?? "").toLowerCase();
  if (ROUTINE_MEMORY_FILES.has(fileName)) return true;
  return segments.slice(0, -1).some((segment) => ROUTINE_MEMORY_DIRECTORIES.has(segment.toLowerCase()));
}

function isRoutineSummaryText(summary: string) {
  const s = (summary ?? "").trim();
  return /^(?:编辑工作流|删除工作流|新建工作流|更新工作流|同步续费|扫描摘要|例行)/.test(s);
}

export function classifyMemoryChange(entry: MemoryChangeClassifyInput): MemoryChangeCategory {
  if (entry.source === "git" || entry.revertable === false) return "backup";
  const paths = entry.paths ?? [];
  const routineActor = entry.by === "daily-summary" || entry.by === "archive-distill";
  const everyPathIsRoutine = paths.length > 0 && paths.every(isRoutineMemoryPath);
  if (routineActor || everyPathIsRoutine) return "sync";
  if (paths.some(isCoreMemoryPath)) return "core";
  if (isRoutineSummaryText(entry.summary)) return "sync";
  if (entry.by === "user") return "core";
  return paths.length === 0 ? "sync" : "core";
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rawMemoryPathDump(summary: string) {
  const tokens = summary
    .split(/[\s,，;；、|]+/)
    .map((token) =>
      token.replace(/^[-+*#>\s"'“”‘’「」()（）\[\]]+|[-+*#>\s"'“”‘’「」()（）\[\]]+$/g, ""),
    )
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((token) => /\.md$/i.test(token));
}

function mechanicalMemorySummary(summary: string) {
  const clean = summary.trim().toLowerCase();
  return (
    /^(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?:\s|$)/.test(clean) ||
    /^(?:auto(?:$|[-_\s:])|sync(?:$|[-_\s:])|distill(?:$|[-_\s:])|chore(?:\s*:|$)|backup(?:$|[-_\s:])|update[sd]?(?:$|[-_\s:])|modified(?:$|[-_\s:])|refresh(?:ed)?(?:$|[-_\s:])|write(?:$|[-_\s:]))/.test(clean) ||
    rawMemoryPathDump(summary)
  );
}

function cleanReadableMemorySummary(entry: MemoryChangeClassifyInput) {
  let clean = stripMdSyntax(entry.summary ?? "").replace(/\s+/g, " ").trim();
  const replacements = new Map<string, string>();
  for (const path of entry.paths ?? []) {
    const base = memoryDocBase(path);
    const fileName = memoryFileName(path);
    for (const token of new Set([path, path.replace(/\\/g, "/"), fileName])) {
      if (token) replacements.set(token, base);
    }
  }
  for (const [token, base] of [...replacements.entries()].sort((a, b) => b[0].length - a[0].length)) {
    const pattern = token.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
    clean = clean.replace(new RegExp(pattern, "gi"), `「${base}」`);
  }
  clean = clean
    .replace(/(?:[^\s/\\，,;；()（）「」]+[\\/])*([^\s/\\，,;；()（）「」]+?)\.md\b/gi, "「$1」")
    .replace(/「」/g, "")
    .replace(/\s+([，。；：、])/g, "$1")
    .replace(/([\u3400-\u9fff])\s+「/g, "$1「")
    .replace(/」\s+([\u3400-\u9fff])/g, "」$1")
    .replace(/\s+/g, " ")
    .trim();
  return clean;
}

function readableMemorySummary(entry: MemoryChangeClassifyInput) {
  const summary = (entry.summary ?? "").trim();
  if (!summary || mechanicalMemorySummary(summary)) return "";
  const clean = cleanReadableMemorySummary(entry);
  return /[\u3400-\u9fff]/.test(clean) ? clean : "";
}

function uniqueMemoryDocNames(paths: readonly string[]) {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const path of paths) {
    const name = memoryDocBase(path);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function pathHasMemoryDirectory(path: string, directory: string) {
  const wanted = directory.toLowerCase();
  return memoryPathSegments(path)
    .slice(0, -1)
    .some((segment) => segment.toLowerCase() === wanted);
}

function synthesizedMemoryHeadline(entry: MemoryChangeClassifyInput, category: MemoryChangeCategory) {
  const names = uniqueMemoryDocNames(entry.paths ?? []);
  const lowerNames = names.map((name) => name.toLowerCase());
  if (category === "backup") {
    const count = new Set(entry.paths ?? []).size;
    return count ? `每日自动备份（涉及 ${count} 篇文档）` : "每日自动备份";
  }

  if (category === "sync") {
    if (lowerNames.includes("工作流") || lowerNames.includes("workflows")) return "微调了常用工作流步骤";
    if (lowerNames.includes("扫描摘要")) return "例行更新了服务器巡检摘要";
    if (names.some((name) => name.includes("续费") && name.includes("台账"))) return "同步了续费台账记录";
    if (lowerNames.includes("资产总表")) return "例行同步了资产总表";
    if (lowerNames.includes("体检")) return "例行更新了体检结果";
    if ((entry.paths ?? []).some((path) => pathHasMemoryDirectory(path, "每日总结") || pathHasMemoryDirectory(path, "每日总结-本机")))
      return "归档了每日总结";
    if ((entry.paths ?? []).some((path) => pathHasMemoryDirectory(path, "每日任务记录"))) return "归档了每日任务记录";
    if ((entry.paths ?? []).some((path) => pathHasMemoryDirectory(path, "情报雷达收件箱"))) return "同步了情报雷达收件箱";
    if (
      (entry.paths ?? []).some(
        (path) =>
          pathHasMemoryDirectory(path, "沉淀") ||
          pathHasMemoryDirectory(path, "本机沉淀") ||
          pathHasMemoryDirectory(path, "本机沉淀-本机"),
      )
    )
      return "归档了对话沉淀素材";
    if ((entry.paths ?? []).some((path) => pathHasMemoryDirectory(path, "工具"))) return "例行同步了工具资料";
    if (!names.length) return "完成了一次例行同步";
    const shown = names.slice(0, 2).join("、");
    return names.length > 2 ? `例行同步了「${shown}」等 ${names.length} 篇文档` : `例行同步了「${shown}」`;
  }

  const whoAmI = lowerNames.includes("我是谁");
  if (whoAmI && names.length === 1) return "更新了你的个人档案「我是谁」";
  if (whoAmI) return "更新了你的个人档案「我是谁」等核心结论";

  const projectConclusions = names.flatMap((name) => {
    if (name.startsWith("项目卡-")) return [name.slice("项目卡-".length) || name];
    if (name === "总览") return ["总览"];
    return [];
  });
  if (projectConclusions.length) return `更新了「${projectConclusions.slice(0, 3).join("、")}」等核心项目结论`;

  const coreNames = names.filter((name) => isCoreMemoryPath(`${name}.md`));
  if (coreNames.length) return `更新了「${coreNames.slice(0, 3).join("、")}」等核心结论`;
  if (!names.length) return "更新了核心记忆结论";
  const shown = names.slice(0, 2).join("、");
  return names.length > 2 ? `更新了「${shown}」等核心结论` : `更新了「${shown}」`;
}

export function humanizeMemoryChangeSummary(entry: MemoryChangeClassifyInput): {
  headline: string;
  categoryLabel: string;
} {
  const category = classifyMemoryChange(entry);
  const categoryLabel = MEMORY_CHANGE_CATEGORY_LABELS[category];
  if (category === "backup") return { headline: synthesizedMemoryHeadline(entry, category), categoryLabel };
  const readable = readableMemorySummary(entry);
  return {
    headline: readable || synthesizedMemoryHeadline(entry, category),
    categoryLabel,
  };
}
