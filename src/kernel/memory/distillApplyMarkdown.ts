import path from "node:path";
import {
  type DistillConfidence,
  type DistillMaterialKind,
  type DistillSuggestedTarget,
  type GavelCategory,
  type KbSyncPublishResult,
} from "../../shared/protocol";
import { httpError } from "../db";
import type { ToolboxManager } from "../toolbox";
import { checkSecrets } from "../../shared/redaction";
import {
  DEPRECATED_LEDGER_DOC,
  diff,
  LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT,
  LOCAL_DAILY_SUMMARY_MOUNT,
  LOCAL_DISTILL_FALLBACK_MOUNT,
  LOCAL_DISTILL_MOUNT,
  type MarkdownStore,
} from "./markdownStore";
import { isProtectedRuleDocPath, KB_ESSENCE_PREFIX } from "./markdownStorePaths";
import { PROJECT_CARD_DECISIONS_HEADING_RE } from "./overviewDecisions";
import type { WorkflowStore } from "./workflows";

/** Soft length target for five-section project cards (advisory only; never blocks or forces confirmation). */
export const DISTILL_PROJECT_CARD_SOFT_TARGET_CHARS = 1500;
/** @deprecated Soft target alias retained for legacy callers; no longer enforced as a hard write cap. */
export const DISTILL_PROJECT_CARD_MAX_CHARS = DISTILL_PROJECT_CARD_SOFT_TARGET_CHARS;
export const DISTILL_RECEIPT_MARKER = "覆盖清单与程序事实\n\n```json\n";

export interface DistillApplyDeps {
  store: MarkdownStore;
  workflows?: WorkflowStore;
  toolbox?: ToolboxManager;
  localMachine?: string;
}

export interface DistillRiskInput {
  kind: DistillMaterialKind;
  detail?: string;
  proposedContent: string;
  confidence: DistillConfidence;
  needsConfirmation: boolean;
  suggestedTarget: DistillSuggestedTarget;
  evidence?: { authorVerified?: boolean };
  authorVerified?: boolean;
}

export interface KbWriteAssessment {
  forbidden: boolean;
  status?: 403;
  requiresGavel: boolean;
  gavelCategory?: GavelCategory;
  needsConfirmation: boolean;
  reason?: string;
  targetPath: string;
}

export interface DistillRiskAssessment {
  forbidden: boolean;
  status?: 403;
  requiresGavel: boolean;
  gavelCategory?: GavelCategory;
  needsConfirmation: boolean;
  reason: string;
  targetPath?: string;
}

export interface ApplyDistillItemResult {
  changeId?: string;
  proposalId?: string;
  workflowId?: string;
  toolId?: string;
  note?: string;
  kbSync?: KbSyncPublishResult;
}

/** Normalize and validate a relative target KB path for distill writes. */
export function normalizeTargetRelPath(relPath: string): string {
  const clean = relPath.normalize("NFC").replace(/\\/g, "/").trim();
  if (!clean || path.win32.isAbsolute(clean) || clean.startsWith("/") || clean.includes("\0")) {
    throw httpError(403, `非法或受保护的目标路径：${relPath}`);
  }
  const normalizedPath = path.posix.normalize(clean).replace(/^\.\//, "");
  const rawParts = normalizedPath.split("/").filter((p) => Boolean(p) && p !== ".");
  if (!rawParts.length || rawParts.some((p) => p === "..")) {
    throw httpError(403, `非法或受保护的目标路径：${relPath}`);
  }
  let idx = 0;
  while (idx < rawParts.length && rawParts[idx] === KB_ESSENCE_PREFIX) {
    idx++;
  }
  const parts = idx > 0 ? rawParts.slice(idx) : rawParts;
  if (!parts.length) {
    throw httpError(403, `非法或受保护的目标路径：${relPath}`);
  }
  return parts.join("/");
}

/** Return true if a relative KB path is protected from direct distill writes. */
export function isForbiddenDistillTargetPath(relPath: string): boolean {
  let key: string;
  try {
    key = normalizeTargetRelPath(relPath);
  } catch {
    return true;
  }
  const lower = key.toLowerCase();
  if (lower === "体检.md" || lower === DEPRECATED_LEDGER_DOC.toLowerCase()) return true;
  const forbiddenPrefixes = [
    "每日任务记录",
    "工具/每日任务记录",
    "情报雷达收件箱",
    "沉淀",
    LOCAL_DISTILL_MOUNT,
    LOCAL_DISTILL_FALLBACK_MOUNT,
    LOCAL_DAILY_SUMMARY_MOUNT,
    LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT,
  ];
  return forbiddenPrefixes.some((prefix) => key === prefix || key.startsWith(prefix + "/"));
}

function formatInsertionBlock(proposedContent: string): string {
  const trimmed = proposedContent.trim();
  if (!trimmed) return "";
  const lines = trimmed.split(/\r?\n/);
  const first = lines[0];
  if (/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/.test(first)) {
    return trimmed;
  }
  if (lines.length === 1) {
    return `- ${trimmed}`;
  }
  return `- ${first}\n${lines.slice(1).map((line) => (line.trim() ? `  ${line}` : "")).join("\n")}`;
}

function stripBulletPrefix(line: string): string {
  return line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
}

function hasDuplicateEntry(lines: string[], startIndex: number, endIndex: number, candidateBlock: string): boolean {
  const candidateLines = candidateBlock
    .split(/\r?\n/)
    .map(stripBulletPrefix)
    .filter(Boolean);
  if (!candidateLines.length) return true;
  const slice = lines.slice(startIndex, endIndex);
  const existingSet = new Set(slice.map(stripBulletPrefix).filter(Boolean));
  if (candidateLines.every((line) => existingSet.has(line))) return true;
  const joinedExisting = slice.join("\n");
  return joinedExisting.includes(candidateBlock.trim());
}

function extractUpsertKey(line: string): { kind: "heading"; level: number; key: string } | { kind: "line"; key: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const hMatch = /^(#{3,6})\s+(.+?)\s*$/.exec(trimmed);
  if (hMatch) {
    return {
      kind: "heading",
      level: hMatch[1].length,
      key: `heading:${hMatch[1].length}:${hMatch[2].trim().toLowerCase()}`,
    };
  }
  const stripped = stripBulletPrefix(trimmed);
  if (!stripped) return null;
  const kvMatch = /^(\*\*[^*\n]{1,40}\*\*|[^：\n:]{1,40}?)\s*(?:：|:(?!\/\/))\s*\S/.exec(stripped);
  if (kvMatch) {
    const prefix = kvMatch[1].replace(/^\*\*|\*\*$/g, "").trim().toLowerCase();
    if (prefix) return { kind: "line", key: `kv:${prefix}` };
  }
  const tagMatch = /^(?:\*\*([^*\n]{1,40})\*\*|\[([^\]\n]{1,40})\])(?:\s|$)/.exec(stripped);
  if (tagMatch) {
    const tag = (tagMatch[1] ?? tagMatch[2] ?? "").trim().toLowerCase();
    if (tag) return { kind: "line", key: `tag:${tag}` };
  }
  const sepMatch = /^([^|\n—–]{1,40}?)\s+(?:—|–|-|\|)\s+\S/.exec(stripped);
  if (sepMatch) {
    const prefix = sepMatch[1].trim().toLowerCase();
    if (prefix) return { kind: "line", key: `sep:${prefix}` };
  }
  return null;
}

function updateFenceState(line: string, fence: string): { nextFence: string; insideFence: boolean } {
  const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
  if (fence) {
    if (fenceMatch && fenceMatch[1].startsWith(fence) && !fenceMatch[2].trim()) {
      return { nextFence: "", insideFence: true };
    }
    return { nextFence: fence, insideFence: true };
  }
  if (fenceMatch) {
    return { nextFence: fenceMatch[1], insideFence: true };
  }
  return { nextFence: "", insideFence: false };
}

function tryUpsertInRange(
  lines: string[],
  rangeStart: number,
  rangeEnd: number,
  blockLines: string[],
): boolean {
  if (!blockLines.length) return false;
  const targetKey = extractUpsertKey(blockLines[0]);
  if (!targetKey) return false;

  let fence = "";
  for (let i = rangeStart; i < rangeEnd; i++) {
    const line = lines[i];
    const fenceState = updateFenceState(line, fence);
    fence = fenceState.nextFence;
    if (fenceState.insideFence) continue;

    const lineKey = extractUpsertKey(line);
    if (!lineKey || lineKey.kind !== targetKey.kind || lineKey.key !== targetKey.key) continue;

    if (targetKey.kind === "heading") {
      let subEnd = rangeEnd;
      let subFence = "";
      for (let j = i + 1; j < rangeEnd; j++) {
        const subLine = lines[j];
        const subFenceState = updateFenceState(subLine, subFence);
        subFence = subFenceState.nextFence;
        if (subFenceState.insideFence) continue;
        const subH = /^(#{1,6})\s+\S/.exec(subLine);
        if (subH && subH[1].length <= targetKey.level) {
          subEnd = j;
          break;
        }
      }
      while (subEnd > i + 1 && !lines[subEnd - 1].trim()) subEnd--;
      lines.splice(i, subEnd - i, ...blockLines);
      return true;
    }

    let itemEnd = i + 1;
    const isBullet = /^(?:[-*+]|\d+[.)])\s+/.test(line.trim());
    if (isBullet || blockLines.length > 1) {
      while (itemEnd < rangeEnd && /^(?: {2,}|\t+)\S/.test(lines[itemEnd])) {
        itemEnd++;
      }
    }
    lines.splice(i, itemEnd - i, ...blockLines);
    return true;
  }
  return false;
}

function finalizeJoinedMarkdown(lines: string[], newline: string): string {
  let joined = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  if (!joined.endsWith("\n")) joined += "\n";
  return joined.replace(/\n/g, newline);
}

/** Insert or upsert a distill block into a Markdown KB document while preserving line endings and avoiding duplicates. */
export function upsertKbDocumentContent(
  existing: string | null,
  relPath: string,
  section: string | undefined,
  proposedContent: string,
  mode: "append_bullet" | "upsert_section" | "propose_whoami" = "append_bullet",
): string {
  const newline = existing?.includes("\r\n") ? "\r\n" : "\n";
  const docTitle = path.posix.basename(relPath, ".md");
  const baseText = (existing ?? `# ${docTitle}\n`).replace(/\r\n/g, "\n");
  const block = formatInsertionBlock(proposedContent).replace(/\r\n/g, "\n");
  if (!block) return existing ?? baseText.replace(/\n/g, newline);

  const lines = baseText.split("\n");
  const blockLines = block.split("\n");
  if (section?.trim()) {
    const rawSection = section.trim();
    const explicitHashMatch = /^(#{2,6})\s+(.+)$/.exec(rawSection);
    const targetLevel = explicitHashMatch ? explicitHashMatch[1].length : 2;
    const targetSection = (explicitHashMatch ? explicitHashMatch[2] : rawSection).trim();
    const isProjectCardDecisionsTarget =
      /^项目卡-[^/]+\.md$/i.test(relPath) &&
      targetLevel === 2 &&
      PROJECT_CARD_DECISIONS_HEADING_RE.test(targetSection);
    let headerIdx = -1;
    let entryHeaderIdx = -1;
    let fence = "";
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceState = updateFenceState(line, fence);
      fence = fenceState.nextFence;
      if (fenceState.insideFence) continue;
      const hMatch = /^(#{2,6})\s+(.+?)\s*$/.exec(line);
      if (!hMatch) continue;
      const level = hMatch[1].length;
      const title = hMatch[2].trim();
      if (isProjectCardDecisionsTarget && level === 2 && entryHeaderIdx < 0 && /^(?:资料入口|索引入口)$/.test(title)) {
        entryHeaderIdx = i;
      }
      if (
        level === targetLevel &&
        (title === targetSection ||
          (isProjectCardDecisionsTarget && PROJECT_CARD_DECISIONS_HEADING_RE.test(title)))
      ) {
        headerIdx = i;
        break;
      }
    }

    if (headerIdx >= 0) {
      let sectionEnd = lines.length;
      fence = "";
      for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        const fenceState = updateFenceState(line, fence);
        fence = fenceState.nextFence;
        if (fenceState.insideFence) continue;
        const hEndMatch = /^(#{1,6})\s+\S/.exec(line);
        if (hEndMatch && hEndMatch[1].length <= targetLevel) {
          sectionEnd = i;
          break;
        }
      }
      if (hasDuplicateEntry(lines, headerIdx + 1, sectionEnd, block)) {
        return existing ?? baseText.replace(/\n/g, newline);
      }
      if (mode === "upsert_section" && tryUpsertInRange(lines, headerIdx + 1, sectionEnd, blockLines)) {
        return finalizeJoinedMarkdown(lines, newline);
      }
      let insertAt = sectionEnd;
      while (insertAt > headerIdx + 1 && !lines[insertAt - 1].trim()) insertAt--;
      const prefixBlank = insertAt === headerIdx + 1 ? [""] : [];
      lines.splice(insertAt, 0, ...prefixBlank, ...blockLines);
      return finalizeJoinedMarkdown(lines, newline);
    }

    if (isProjectCardDecisionsTarget) {
      const headingLine = "## 关键决定与长期约束";
      if (entryHeaderIdx >= 0) {
        lines.splice(entryHeaderIdx, 0, headingLine, "", ...blockLines, "");
        return finalizeJoinedMarkdown(lines, newline);
      }
      const prefix = baseText.trimEnd();
      const next = `${prefix}\n\n${headingLine}\n\n${block}\n`;
      return next.replace(/\n/g, newline);
    }

    const prefix = baseText.trimEnd();
    const headingHashes = "#".repeat(targetLevel);
    const next = `${prefix}\n\n${headingHashes} ${targetSection}\n\n${block}\n`;
    return next.replace(/\n/g, newline);
  }

  if (hasDuplicateEntry(lines, 0, lines.length, block)) {
    return existing ?? baseText.replace(/\n/g, newline);
  }
  if (mode === "upsert_section" && tryUpsertInRange(lines, 0, lines.length, blockLines)) {
    return finalizeJoinedMarkdown(lines, newline);
  }
  const prefix = baseText.trimEnd();
  const next = `${prefix}\n\n${block}\n`;
  return next.replace(/\n/g, newline);
}

function isVetoedLessonsWrite(
  existing: string | null,
  relPath: string,
  section: string | undefined,
  proposedContent: string,
  mode: "append_bullet" | "upsert_section" | "propose_whoami" = "append_bullet",
): boolean {
  if (relPath.toLowerCase() !== "教训.md") return false;
  if (section && /已经否决/.test(section)) return true;
  if (/^#{1,6}\s+[^\n]*已经否决/m.test(proposedContent)) return true;

  const baseText = (existing ?? "# 教训\n").replace(/\r\n/g, "\n");
  const projected = upsertKbDocumentContent(existing, relPath, section, proposedContent, mode).replace(/\r\n/g, "\n");
  if (projected === baseText) return false;

  const addedLineIndices = new Set<number>();
  let lineIdx = 0;
  for (const entry of diff(baseText, projected)) {
    if (entry.type === "del") continue;
    if (entry.type === "add") addedLineIndices.add(lineIdx);
    lineIdx++;
  }

  const projectedLines = projected.split("\n");
  let frontmatter = projectedLines[0]?.trim() === "---";
  let fence = "";
  const headings: (string | undefined)[] = [];
  for (let i = 0; i < projectedLines.length; i++) {
    const line = projectedLines[i];
    if (frontmatter) {
      if (i && line.trim() === "---") frontmatter = false;
      continue;
    }
    const fenceState = updateFenceState(line, fence);
    fence = fenceState.nextFence;
    if (fenceState.insideFence) continue;
    const hMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      headings.length = level;
      headings[level - 1] = hMatch[2].trim();
    }
    if (addedLineIndices.has(i) && line.trim()) {
      if (headings.some((h) => Boolean(h && /已经否决/.test(h)))) {
        return true;
      }
    }
  }
  return false;
}

/** Assess safety, gavel requirement, and confirmation policy for writing to a KB document. */
export function assessKbWrite(
  rawRelPath: string,
  section: string | undefined,
  content: string,
  store: MarkdownStore,
  mode: "append_bullet" | "upsert_section" | "propose_whoami" = "append_bullet",
): KbWriteAssessment {
  let relPath: string;
  try {
    relPath = normalizeTargetRelPath(rawRelPath);
  } catch {
    return {
      forbidden: true,
      status: 403,
      requiresGavel: false,
      needsConfirmation: true,
      reason: `目标路径非法或受保护：${rawRelPath}`,
      targetPath: rawRelPath,
    };
  }

  if (isForbiddenDistillTargetPath(relPath)) {
    return {
      forbidden: true,
      status: 403,
      requiresGavel: false,
      needsConfirmation: true,
      reason: `目标文档 ${relPath} 属系统受保护目录/文档，禁止直接写入`,
      targetPath: relPath,
    };
  }

  if (isProtectedRuleDocPath(relPath)) {
    const lower = relPath.toLowerCase();
    const reason =
      lower === "我是谁.md"
        ? "修改个人核心画像 我是谁.md 需用户确认与落槌审批"
        : lower === "agents.md"
          ? "修改受保护长期规则文档 AGENTS.md 需用户确认与落槌审批"
          : `写入受保护通用工作流文档 ${relPath} 需人工确认与落槌审批`;
    return {
      forbidden: false,
      requiresGavel: true,
      gavelCategory: "identity_or_rules",
      needsConfirmation: true,
      reason,
      targetPath: relPath,
    };
  }

  if (relPath.toLowerCase() === "教训.md") {
    const existing = store.readOptional(relPath);
    if (isVetoedLessonsWrite(existing, relPath, section, content, mode)) {
      return {
        forbidden: false,
        requiresGavel: true,
        gavelCategory: "identity_or_rules",
        needsConfirmation: true,
        reason: "修改 教训.md 中的「已经否决、不要再提的」规矩需落槌审批",
        targetPath: relPath,
      };
    }
  }

  if (relPath === "总览.md" || relPath === "续费与成本台账.md") {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: `${relPath} 为核心台账/总览文档，强制进入待确认清单`,
      targetPath: relPath,
    };
  }

  return {
    forbidden: false,
    requiresGavel: false,
    needsConfirmation: false,
    targetPath: relPath,
  };
}

/** Assess overall risk and confirmation requirements for a distill material item. */
export function assessDistillRisk(item: DistillRiskInput, store: MarkdownStore): DistillRiskAssessment {
  const target = item.suggestedTarget;
  const authorVerified = item.authorVerified ?? item.evidence?.authorVerified ?? true;

  if (target.kind === "kb") {
    const kbRisk = assessKbWrite(target.relPath, target.section, item.proposedContent, store, target.mode);
    if (kbRisk.forbidden || kbRisk.requiresGavel || kbRisk.needsConfirmation) {
      return {
        forbidden: kbRisk.forbidden,
        ...(kbRisk.status ? { status: kbRisk.status } : {}),
        requiresGavel: kbRisk.requiresGavel,
        ...(kbRisk.gavelCategory ? { gavelCategory: kbRisk.gavelCategory } : {}),
        needsConfirmation: kbRisk.needsConfirmation,
        reason: kbRisk.reason ?? "目标文档需要确认",
        targetPath: kbRisk.targetPath,
      };
    }
  }

  if (target.kind === "tool_or_service" && target.kbMirrorPath) {
    const mirrorLine = `- [${target.subKind === "tool" ? "工具" : "远端服务"}] ${target.name}（${target.machine}）：${item.detail ?? item.proposedContent}`;
    const mirrorRisk = assessKbWrite(target.kbMirrorPath, undefined, mirrorLine, store, "append_bullet");
    if (mirrorRisk.forbidden || mirrorRisk.requiresGavel || mirrorRisk.needsConfirmation) {
      return {
        forbidden: mirrorRisk.forbidden,
        ...(mirrorRisk.status ? { status: mirrorRisk.status } : {}),
        requiresGavel: mirrorRisk.requiresGavel,
        ...(mirrorRisk.gavelCategory ? { gavelCategory: mirrorRisk.gavelCategory } : {}),
        needsConfirmation: mirrorRisk.needsConfirmation,
        reason: mirrorRisk.reason ?? `镜像文档 ${target.kbMirrorPath} 需人工确认`,
        targetPath: mirrorRisk.targetPath,
      };
    }
  }

  if (target.kind === "workflow") {
    const isUpdate = target.action === "update";
    return {
      forbidden: false,
      requiresGavel: true,
      gavelCategory: "identity_or_rules",
      needsConfirmation: true,
      reason: isUpdate
        ? target.workflowId
          ? "更新既有通用工作流需用户确认与落槌审批"
          : "更新既有通用工作流缺少明确 ID，需人工确认并指定目标"
        : "新建通用工作流属受保护长期规则文档，需用户确认与落槌审批",
      targetPath: target.docPath || "工作流/",
    };
  }

  if (target.kind === "tool_or_service" && target.subKind === "tool" && Boolean(target.command?.trim())) {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: "本机可执行工具脚本注册进工具箱前需用户确认",
    };
  }

  if (item.confidence !== "high") {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: `置信度为 ${item.confidence}（非 high），需用户确认`,
    };
  }

  if (authorVerified === false) {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: "证据作者未核实（authorVerified=false），需用户确认",
    };
  }

  if (!checkSecrets(item.proposedContent).ok) {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: "待写入内容疑似包含密钥或敏感凭据，需人工检查",
    };
  }

  if (store.getWriteMode() === "read-only") {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: true,
      reason: "当前知识库为只读观察模式（kbWriteMode=read-only），已转入待确认清单",
    };
  }

  if (item.needsConfirmation === false) {
    return {
      forbidden: false,
      requiresGavel: false,
      needsConfirmation: false,
      reason: "低风险高置信度条目，符合自动沉淀条件",
    };
  }

  return {
    forbidden: false,
    requiresGavel: false,
    needsConfirmation: true,
    reason: "模型判断需人工确认",
  };
}
