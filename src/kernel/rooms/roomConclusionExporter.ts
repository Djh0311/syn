import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { httpError } from "../db";
import {
  DISCUSSION_ITEM_ANCHOR_SUFFIX_RE,
  computeDiscussionItemAnchorId,
  computeDiscussionItemRef,
  extractDiscussionItemRefs,
  normalizeDiscussionConclusionItemText,
  type ExtractedDiscussionItemRef,
} from "../harness/discussionItemRef";
import { syncRoomConclusionsToProjectHarness } from "../harness/projectPlanWriter";
import {
  ExportRoomConclusionRequestSchema,
  type DiscussionRoom,
  type ExportRoomConclusionRequest,
  type ExportRoomConclusionResponse,
  type RoomApprovalRecord,
  type RoomConclusionExportReceipt,
  type RoomConclusionSections,
  type RoomDispatchStatus,
  type RoomHarnessSyncReceipt,
} from "../../shared/contracts/rooms";
import type { RoomBotMemoryWriter } from "./roomSubchannelTypes";
import type { RoomService } from "./roomService";
import { computeRoomSummaryHash } from "./roomSteward";

export interface ExporterProjectInfo {
  projectId: string;
  name: string;
  cwd: string;
  isSystem?: boolean;
  assistantBotId?: string | null;
}

export interface ExporterBotInfo {
  botId: string;
  name: string;
  enabled: boolean;
  projectId?: string | null;
  isProjectAssistant?: boolean;
}

export interface DispatchReceiptLookupResult {
  found: boolean;
  threadId?: string | null;
  runId?: string;
  queued?: boolean;
  droppedFromQueue?: boolean;
}

const dispatchLockByRoom = new Map<string, Promise<void>>();
const inFlightDispatchByKey = new Map<string, Promise<ExportRoomConclusionResponse>>();

async function withRoomDispatchLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const prev = dispatchLockByRoom.get(roomId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  dispatchLockByRoom.set(roomId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dispatchLockByRoom.get(roomId) === tail) {
      dispatchLockByRoom.delete(roomId);
    }
  }
}

export interface RoomConclusionExporterDeps {
  service: RoomService;
  /** @deprecated Unused; memory writeback happens strictly on boss approval, never on export/save. */
  botMemory?: RoomBotMemoryWriter;
  getProject: (projectId: string) => ExporterProjectInfo | undefined;
  listBots: () => ExporterBotInfo[];
  sendBotMessage: (
    botId: string,
    prompt: string,
    dispatchId: string,
  ) => Promise<{ threadId?: string | null; queued?: boolean; active?: boolean; deduplicated?: boolean }>;
  createThreadAndSend: (input: {
    projectId: string;
    title: string;
    prompt: string;
    dispatchId: string;
    entryId?: string;
    modelId?: string;
  }) => Promise<{ threadId: string; queued?: boolean; active?: boolean; deduplicated?: boolean }>;
  lookupBotDispatchReceipt?: (
    botId: string,
    dispatchId: string,
  ) => DispatchReceiptLookupResult | null | undefined;
  lookupProjectDispatchReceipt?: (
    projectId: string,
    dispatchId: string,
  ) => DispatchReceiptLookupResult | null | undefined;
}

function assertPathInsideRoot(targetPath: string, realRoot: string): void {
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw httpError(403, `导出路径安全校验失败：禁止软链接 (${path.basename(targetPath)})`);
    }
    const realTarget = fs.realpathSync(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw httpError(403, "导出路径安全校验失败：目标越出项目根目录");
    }
    return;
  }
  // Check nearest existing ancestor is inside realRoot and not a symlink
  let cursor = path.dirname(targetPath);
  while (cursor && cursor !== path.dirname(cursor)) {
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw httpError(403, "导出路径安全校验失败：父目录为软链接或非目录");
      }
      const realCursor = fs.realpathSync(cursor);
      const rel = path.relative(realRoot, realCursor);
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        throw httpError(403, "导出路径安全校验失败：父目录越出项目根目录");
      }
      break;
    }
    cursor = path.dirname(cursor);
  }
}

function assertNoSymlinkChain(rootDir: string, relSegments: readonly string[]): void {
  let cursor = rootDir;
  for (const seg of relSegments) {
    cursor = path.join(cursor, seg);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw httpError(403, `导出路径安全校验失败：目录包含软链接 (${seg})`);
    }
  }
}

function atomicWriteUtf8(filePath: string, content: string, realRoot: string): void {
  assertPathInsideRoot(filePath, realRoot);
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw httpError(403, "导出路径安全校验失败：目标文件为硬链接或非普通文件");
  }
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o644);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.error("[RoomConclusionExporter] close tmp failed:", closeErr);
      }
    }
    if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr) {
        console.error("[RoomConclusionExporter] unlink tmp failed:", unlinkErr);
      }
    }
    throw err;
  }
}

function buildSafeSlug(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "discussion";
}

function resolveCanonicalTarget(
  room: DiscussionRoom,
  project: ExporterProjectInfo,
  realProjectCwd: string,
  roundId?: string,
): { discussionsDir: string; targetFile: string; fileRelPath: string } {
  const harnessDir = path.join(realProjectCwd, "docs", "harness");
  const harnessStat = fs.lstatSync(harnessDir, { throwIfNoEntry: false });
  const hasHarness = Boolean(harnessStat && !harnessStat.isSymbolicLink() && harnessStat.isDirectory());

  const relSegments = hasHarness ? ["docs", "harness", "discussions"] : ["docs", "discussions"];
  assertNoSymlinkChain(realProjectCwd, relSegments);
  const discussionsDir = path.join(realProjectCwd, ...relSegments);
  fs.mkdirSync(discussionsDir, { recursive: true, mode: 0o755 });
  assertPathInsideRoot(discussionsDir, realProjectCwd);

  const normalizedRoundKey = roundId ?? "latest";
  const previous = (room.exports ?? []).find(
    (e) => e.targetProjectId === project.projectId && (e.roundId ?? "latest") === normalizedRoundKey,
  );
  if (previous) {
    const candidate = path.resolve(realProjectCwd, previous.fileRelPath);
    const rel = path.relative(realProjectCwd, candidate);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      assertPathInsideRoot(candidate, realProjectCwd);
      return {
        discussionsDir: path.dirname(candidate),
        targetFile: candidate,
        fileRelPath: previous.fileRelPath.split(path.sep).join("/"),
      };
    }
  }

  const datePrefix = (room.createdAt || new Date().toISOString()).slice(0, 10);
  const slug = buildSafeSlug(room.title);
  const shortRoomId = room.roomId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "room";
  const scopeHash10 = createHash("sha256")
    .update(`${room.roomId}:${roundId ?? "latest"}`)
    .digest("hex")
    .slice(0, 10);
  const fileName = `${datePrefix}-${slug}-${shortRoomId}-${scopeHash10}.md`;
  const targetFile = path.join(discussionsDir, fileName);
  assertPathInsideRoot(targetFile, realProjectCwd);
  const fileRelPath = path.relative(realProjectCwd, targetFile).split(path.sep).join("/");
  return { discussionsDir, targetFile, fileRelPath };
}

export {
  DISCUSSION_ITEM_ANCHOR_SUFFIX_RE,
  computeDiscussionItemAnchorId,
  computeDiscussionItemRef,
  extractDiscussionItemRefs,
  normalizeDiscussionConclusionItemText,
  type ExtractedDiscussionItemRef,
};

function formatSectionLines(items: readonly string[], emptyLabel: string): string {
  if (!items.length) return `- ${emptyLabel}`;
  return items
    .map((item) => {
      const cleaned = item.replace(DISCUSSION_ITEM_ANCHOR_SUFFIX_RE, "").trim();
      const anchorId = computeDiscussionItemAnchorId(cleaned);
      return `- ${cleaned} <a id="${anchorId}"></a>`;
    })
    .join("\n");
}

function buildConclusionMarkdown(params: {
  room: DiscussionRoom;
  roundId?: string;
  backlink: string;
  mode: ExportRoomConclusionRequest["mode"];
  exportedAt: string;
  bossNote?: string;
  sections: RoomConclusionSections;
}): string {
  const { room, roundId, backlink, mode, exportedAt, bossNote, sections } = params;
  const header = [
    `# 讨论组结论 · ${room.title}`,
    "",
    `- 讨论组 ID：\`${room.roomId}\``,
    roundId ? `- 轮次 ID：\`${roundId}\`` : "",
    `- 讨论组回链：[返回讨论组](${backlink}) (\`${backlink}\`)`,
    `- 导出模式：${mode === "dispatch_supervisor" ? "交给项目主管开干" : "先存进项目后续"}`,
    `- 导出时间：${exportedAt}`,
    bossNote?.trim() ? `- 老板批注：${bossNote.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return [
    header,
    "",
    "## 已拍板",
    formatSectionLines(sections.approved, "（暂无已拍板事项）"),
    "",
    "## 待拍板",
    formatSectionLines(sections.pending, "（暂无待拍板事项）"),
    "",
    "## 仅建议",
    formatSectionLines(sections.suggestions, "（暂无仅建议事项）"),
    "",
  ].join("\n");
}

function formatIndexStatusLabel(mode: ExportRoomConclusionRequest["mode"], status: RoomDispatchStatus): string {
  if (mode === "save_followup" || status === "not_dispatched") return "已保存（未派发）";
  if (status === "running") return "执行中";
  if (status === "completed") return "已完成";
  if (status === "accepted") return "已派发主管";
  if (status === "queued") return "排队待受理";
  if (status === "failed") return "派发失败";
  return "待核实";
}

function upsertDiscussionsIndex(params: {
  discussionsDir: string;
  realProjectCwd: string;
  fileName: string;
  room: DiscussionRoom;
  backlink: string;
  mode: ExportRoomConclusionRequest["mode"];
  dispatchStatus: RoomDispatchStatus;
  exportedAt: string;
}): void {
  const indexPath = path.join(params.discussionsDir, "INDEX.md");
  assertPathInsideRoot(indexPath, params.realProjectCwd);
  const existing = fs.lstatSync(indexPath, { throwIfNoEntry: false })
    ? fs.readFileSync(indexPath, "utf8")
    : "# 讨论组结论索引\n\n| 讨论组 | 结论文件 | 模式 | 更新时间 | 回链 |\n| --- | --- | --- | --- | --- |\n";

  const modeLabel = formatIndexStatusLabel(params.mode, params.dispatchStatus);
  const row = `| ${params.room.title.replace(/\|/g, "\\|")} | [${params.fileName}](./${params.fileName}) | ${modeLabel} | ${params.exportedAt} | [syn://rooms](${params.backlink}) |`;
  const lines = existing.split(/\r?\n/);
  const marker = `./${params.fileName})`;
  const filtered = lines.filter((line) => !line.includes(marker));
  while (filtered.length > 0 && filtered[filtered.length - 1] === "") filtered.pop();
  filtered.push(row, "");
  atomicWriteUtf8(indexPath, filtered.join("\n"), params.realProjectCwd);
}

function buildSupervisorKickoffPrompt(params: {
  room: DiscussionRoom;
  fileRelPath: string;
  backlink: string;
  approvedSnapshot: readonly string[];
  approvalId: string;
  summaryMessageId: string;
  summaryHash: string;
  dispatchId: string;
  bossNote?: string;
}): string {
  const {
    room,
    fileRelPath,
    backlink,
    approvedSnapshot,
    approvalId,
    summaryMessageId,
    summaryHash,
    dispatchId,
    bossNote,
  } = params;
  const approvedBlock = approvedSnapshot.length
    ? approvedSnapshot.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
    : "（当前无已拍板事项，请仅阅读结论文件并汇报待确认项，勿擅自改动代码）";
  return [
    `多模型讨论组「${room.title}」已导出结论文件：\`${fileRelPath}\``,
    `讨论组回链：${backlink}`,
    `拍板凭证：approvalId=\`${approvalId}\` | summaryMessageId=\`${summaryMessageId}\` | summaryHash=\`${summaryHash.slice(0, 12)}\` | dispatchId=\`${dispatchId}\``,
    bossNote?.trim() ? `老板批注：${bossNote.trim()}` : "",
    "【执行授权红线】",
    "1. 你 **仅被授权执行** 下方不可变「已拍板执行范围快照」及结论文件中的 `## 已拍板` 中已拍板且明确交办的部分；授权内可合理分工（可拆解子代理并行推进，子代理权限不得超过当前主管）。",
    "2. 方向认可（未明确交办开工）、`## 待拍板` 与 `## 仅建议` 严格保持 **只读参考**，未经老板再次确认，严禁越界提前推进或改动代码。",
    "3. 若排队期间结论文件被后续保存更新，仍以本开工单内嵌的「已拍板执行范围快照」为唯一执行边界。",
    "",
    "已拍板清单（不可变快照）：",
    approvedBlock,
    "",
    `请先读取 \`${fileRelPath}\` 完整内容后再开始落地执行。`,
  ]
    .filter(Boolean)
    .join("\n");
}

function findServerApprovalRecord(
  approvals: readonly RoomApprovalRecord[],
  roundId?: string,
): RoomApprovalRecord | undefined {
  if (roundId) {
    return approvals.findLast((a) => a.roundId === roundId);
  }
  return approvals[approvals.length - 1];
}

function buildRoomWithExportFallback(
  room: DiscussionRoom,
  receipt: RoomConclusionExportReceipt,
): DiscussionRoom {
  const prev = room.exports ?? [];
  const idx = prev.findIndex((e) => e.exportId === receipt.exportId);
  const nextExports = idx >= 0 ? prev.map((e, i) => (i === idx ? receipt : e)) : [...prev, receipt];
  return { ...room, exports: nextExports, updatedAt: new Date().toISOString() };
}

async function safeSyncConclusionsToHarness(
  realProjectCwd: string,
  fileRelPath: string,
  exportedAt: string,
  sections: RoomConclusionSections,
): Promise<RoomHarnessSyncReceipt> {
  try {
    return await syncRoomConclusionsToProjectHarness(realProjectCwd, {
      discussionRelPath: fileRelPath,
      exportedAt,
      approved: sections.approved,
      pending: sections.pending,
      suggestions: sections.suggestions,
    });
  } catch (err) {
    console.warn("[RoomConclusionExporter] harness plan sync failed:", err);
    return {
      synced: false,
      addedTodos: 0,
      addedIdeas: 0,
      upgradedToTodos: 0,
      skippedDuplicates: 0,
      skippedReason: err instanceof Error ? err.message : "harness_sync_error",
    };
  }
}

export async function exportRoomConclusion(
  roomId: string,
  rawReq: ExportRoomConclusionRequest,
  deps: RoomConclusionExporterDeps,
): Promise<ExportRoomConclusionResponse> {
  const req = ExportRoomConclusionRequestSchema.parse(rawReq);
  const room = deps.service.getRoom(roomId);
  const meta = deps.service.getRoomMeta(roomId);
  if (req.roundId && !room.messages.some((m) => m.roundId === req.roundId)) {
    throw httpError(404, "指定的讨论轮次不存在");
  }
  if (req.roundId && meta.unrevealedRoundIds.includes(req.roundId)) {
    throw httpError(409, "该轮盲评尚未开牌，不能导出或派发结论");
  }
  const project = deps.getProject(req.targetProjectId);
  if (!project) throw httpError(404, "目标项目不存在");
  if (project.isSystem) throw httpError(400, "不能将讨论结论导出到系统项目");

  const cwdStat = fs.lstatSync(project.cwd, { throwIfNoEntry: false });
  if (!cwdStat || cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) {
    throw httpError(400, "目标项目目录不存在或安全校验失败");
  }
  const realProjectCwd = fs.realpathSync(project.cwd);

  const approval = findServerApprovalRecord(meta.approvals ?? [], req.roundId);
  const exportedAt = new Date().toISOString();
  const backlink = `syn://rooms/${room.roomId}${req.roundId ? `?round=${req.roundId}` : ""}`;
  const { discussionsDir, targetFile, fileRelPath } = resolveCanonicalTarget(
    room,
    project,
    realProjectCwd,
    req.roundId,
  );
  const fileName = path.basename(targetFile);
  const refreshReceiptHarnessSync = async (
    targetRoomId: string,
    receipt: RoomConclusionExportReceipt,
    fallbackApproved: readonly string[],
    demoteUnapproved = false,
  ): Promise<ExportRoomConclusionResponse> => {
    const approvedList = receipt.approvedSnapshot ?? [...fallbackApproved];
    const approvedSet = new Set(approvedList);
    const demoted = demoteUnapproved
      ? req.sections.approved.filter((item) => !req.sections.pending.includes(item))
      : [];
    const retrySections: RoomConclusionSections = {
      approved: approvedList,
      pending:
        req.sections.pending.length > 0 || demoted.length > 0
          ? [...demoted, ...req.sections.pending.filter((item) => !approvedSet.has(item))]
          : (receipt.pendingSnapshot ?? []).filter((item) => !approvedSet.has(item)),
      suggestions:
        req.sections.suggestions.length > 0
          ? [...req.sections.suggestions]
          : [...(receipt.suggestionsSnapshot ?? [])],
    };
    const harnessSync = await safeSyncConclusionsToHarness(
      realProjectCwd,
      receipt.fileRelPath,
      receipt.exportedAt,
      retrySections,
    );
    const updatedReceipt: RoomConclusionExportReceipt = {
      dispatchUpdatedAt: new Date().toISOString(),
      ...receipt,
      harnessSync,
    };
    await deps.service.recordConclusionExport(targetRoomId, updatedReceipt);
    return { ok: true, exportReceipt: updatedReceipt, room: deps.service.getRoom(targetRoomId) };
  };

  if (req.syncHarnessOnly) {
    const normalizedRoundKey = req.roundId ?? "latest";
    return await withRoomDispatchLock(roomId, async () => {
      const freshRoom = deps.service.getRoom(roomId);
      const freshMeta = deps.service.getRoomMeta(roomId);
      const freshApproval = findServerApprovalRecord(freshMeta.approvals ?? [], req.roundId);
      const matchingExports = (freshMeta.exports ?? []).filter(
        (e) =>
          e.targetProjectId === project.projectId &&
          (e.roundId ?? "latest") === normalizedRoundKey &&
          e.mode === req.mode,
      );
      const existingReceipt =
        (req.dispatchId ? matchingExports.findLast((e) => e.dispatchId === req.dispatchId) : undefined) ??
        matchingExports[matchingExports.length - 1] ??
        (freshMeta.exports ?? []).findLast(
          (e) => e.targetProjectId === project.projectId && (e.roundId ?? "latest") === normalizedRoundKey,
        );
      if (!existingReceipt) throw httpError(404, "未找到可重试同步的导出记录");
      return refreshReceiptHarnessSync(
        freshRoom.roomId,
        existingReceipt,
        freshApproval ? freshApproval.approvedItems : [],
        existingReceipt.mode === "save_followup" && !freshApproval,
      );
    });
  }

  if (req.mode === "save_followup") {
    const normalizedRoundKey = req.roundId ?? "latest";
    const existingAcceptedDispatch = (meta.exports ?? []).findLast(
      (e) =>
        e.mode === "dispatch_supervisor" &&
        (e.dispatchStatus === "accepted" || e.dispatchStatus === "running" || e.dispatchStatus === "completed") &&
        e.targetProjectId === project.projectId &&
        (e.roundId ?? "latest") === normalizedRoundKey &&
        (!approval?.approvalId || e.approvalId === approval.approvalId),
    );
    if (existingAcceptedDispatch && !req.verifyOnly && existingAcceptedDispatch.harnessSync?.synced !== true) {
      return await withRoomDispatchLock(roomId, async () => {
        const freshMeta = deps.service.getRoomMeta(roomId);
        const freshAccepted =
          (freshMeta.exports ?? []).findLast((e) => e.exportId === existingAcceptedDispatch.exportId) ??
          existingAcceptedDispatch;
        return refreshReceiptHarnessSync(room.roomId, freshAccepted, approval ? approval.approvedItems : []);
      });
    }

    const serverApproved = approval ? [...approval.approvedItems] : [];
    const approvedSet = new Set(serverApproved);
    const demotedUnapproved = approval
      ? []
      : req.sections.approved.filter((item) => !req.sections.pending.includes(item));
    const effectiveSections: RoomConclusionSections = {
      approved: serverApproved,
      pending: [...demotedUnapproved, ...req.sections.pending.filter((item) => !approvedSet.has(item))],
      suggestions: [...req.sections.suggestions],
    };
    const preserveDispatched = Boolean(existingAcceptedDispatch);
    const md = buildConclusionMarkdown({
      room,
      roundId: req.roundId,
      backlink,
      mode: preserveDispatched ? "dispatch_supervisor" : "save_followup",
      exportedAt,
      bossNote: req.bossNote,
      sections: effectiveSections,
    });
    atomicWriteUtf8(targetFile, md, realProjectCwd);
    upsertDiscussionsIndex({
      discussionsDir,
      realProjectCwd,
      fileName,
      room,
      backlink,
      mode: preserveDispatched ? "dispatch_supervisor" : "save_followup",
      dispatchStatus: preserveDispatched ? (existingAcceptedDispatch?.dispatchStatus ?? "accepted") : "not_dispatched",
      exportedAt,
    });
    const harnessSync = req.verifyOnly
      ? undefined
      : await safeSyncConclusionsToHarness(realProjectCwd, fileRelPath, exportedAt, effectiveSections);
    if (existingAcceptedDispatch) {
      const updatedReceipt: RoomConclusionExportReceipt = {
        dispatchUpdatedAt: new Date().toISOString(),
        ...existingAcceptedDispatch,
        pendingSnapshot: effectiveSections.pending,
        suggestionsSnapshot: effectiveSections.suggestions,
        ...(harnessSync ? { harnessSync } : {}),
        exportedAt,
      };
      await deps.service.recordConclusionExport(room.roomId, updatedReceipt);
      return { ok: true, exportReceipt: updatedReceipt, room: deps.service.getRoom(room.roomId) };
    }
    const receipt: RoomConclusionExportReceipt = {
      dispatchUpdatedAt: new Date().toISOString(),
      exportId: randomUUID(),
      roomId: room.roomId,
      ...(req.roundId ? { roundId: req.roundId } : {}),
      targetProjectId: project.projectId,
      targetProjectName: project.name,
      fileRelPath,
      backlink,
      mode: "save_followup",
      dispatchStatus: "not_dispatched",
      dispatchError: null,
      approvalId: approval?.approvalId ?? null,
      summaryMessageId: approval?.summaryMessageId ?? req.summaryMessageId ?? null,
      summaryHash: approval?.summaryHash ?? null,
      dispatchedThreadId: null,
      dispatchedBotId: null,
      memoryWritebackCount: 0,
      ...(room.evalMode === true ? { memoryWritebackSkippedEval: true } : {}),
      ...(harnessSync ? { harnessSync } : {}),
      exportedAt,
    };
    await deps.service.recordConclusionExport(room.roomId, receipt);
    return { ok: true, exportReceipt: receipt, room: deps.service.getRoom(room.roomId) };
  }

  // dispatch_supervisor: serialize check + intent persistence per room to prevent concurrent duplicate dispatches.
  const normalizedRoundKey = req.roundId ?? "latest";
  type ProbeResult =
    | { found: true; threadId: string | null; runId?: string; queued: boolean; botId: string | null }
    | { found: false; droppedFromQueue: boolean };

  const probeReceipt = (
    targetDispatchId: string,
    origBotId?: string | null,
    currentBotId?: string | null,
    priorThreadId?: string | null,
  ): ProbeResult => {
    let sawDropped = false;
    const checkedBots = new Set<string>();
    const checkBot = (botId?: string | null): ProbeResult | null => {
      if (!botId || checkedBots.has(botId) || !deps.lookupBotDispatchReceipt) return null;
      checkedBots.add(botId);
      const res = deps.lookupBotDispatchReceipt(botId, targetDispatchId);
      if (res?.found) {
        return {
          found: true,
          threadId: res.threadId ?? priorThreadId ?? null,
          runId: res.runId,
          queued: Boolean(res.queued),
          botId,
        };
      }
      if (res?.droppedFromQueue) sawDropped = true;
      return null;
    };
    const fromOrigBot = checkBot(origBotId);
    if (fromOrigBot) return fromOrigBot;
    const fromCurrentBot = checkBot(currentBotId);
    if (fromCurrentBot) return fromCurrentBot;
    if (deps.lookupProjectDispatchReceipt) {
      const fromProject = deps.lookupProjectDispatchReceipt(project.projectId, targetDispatchId);
      if (fromProject?.found) {
        return {
          found: true,
          threadId: fromProject.threadId ?? priorThreadId ?? null,
          runId: fromProject.runId,
          queued: Boolean(fromProject.queued),
          botId: null,
        };
      }
      if (fromProject?.droppedFromQueue) sawDropped = true;
    }
    return { found: false, droppedFromQueue: sawDropped };
  };

  type Phase1Result =
    | { kind: "done"; response: ExportRoomConclusionResponse }
    | { kind: "wait"; promise: Promise<ExportRoomConclusionResponse> }
    | {
        kind: "send";
        freshRoom: DiscussionRoom;
        freshApproval: RoomApprovalRecord;
        supervisorBot: ExporterBotInfo | undefined;
        reusablePrior: RoomConclusionExportReceipt | undefined;
        dispatchId: string;
        intentReceipt: RoomConclusionExportReceipt;
        approvedSnapshot: string[];
        effectiveBossNote: string | undefined;
        inFlightKey: string;
        resolveInFlight: (res: ExportRoomConclusionResponse) => void;
        rejectInFlight: (err: unknown) => void;
      };

  const phase1: Phase1Result = await withRoomDispatchLock(roomId, async () => {
    const freshRoom = deps.service.getRoom(roomId);
    const freshMeta = deps.service.getRoomMeta(roomId);
    if (req.roundId && freshMeta.unrevealedRoundIds.includes(req.roundId)) {
      throw httpError(409, "该轮盲评尚未开牌，不能导出或派发结论");
    }
    const freshApproval = findServerApprovalRecord(freshMeta.approvals ?? [], req.roundId);
    if (!freshApproval || freshApproval.approvedItems.length === 0) {
      throw httpError(409, "该轮尚未正式拍板，请先拍板确认执行项后再交给项目主管开干");
    }
    if (req.summaryMessageId && req.summaryMessageId !== freshApproval.summaryMessageId) {
      throw httpError(409, "总结已更新，请重新查看最新总结并拍板后再派发主管");
    }
    const latestSummary = freshRoom.messages.findLast(
      (m) =>
        m.roundId === freshApproval.roundId &&
        (m.kind === "steward_summary" || m.kind === "judge_summary") &&
        m.status === "ok",
    );
    if (latestSummary && computeRoomSummaryHash(latestSummary) !== freshApproval.summaryHash) {
      throw httpError(409, "总结在拍板后已更新，请重新核对最新总结并拍板后再派发主管");
    }

    if (req.dispatchId) {
      const conflicting = (freshMeta.exports ?? []).find(
        (e) =>
          e.dispatchId === req.dispatchId &&
          ((e.roundId ?? "latest") !== normalizedRoundKey ||
            e.targetProjectId !== project.projectId ||
            (e.approvalId != null && e.approvalId !== freshApproval.approvalId)),
      );
      if (conflicting) {
        throw httpError(409, "该派发编号属于其他轮次或已过期的旧拍板版本，请按最新拍板重新交办");
      }
    }

    const inFlightKey = `${roomId}::${freshApproval.approvalId}::${project.projectId}`;
    const runningPromise = inFlightDispatchByKey.get(inFlightKey);
    if (runningPromise) {
      return { kind: "wait", promise: runningPromise };
    }

    const approvedSnapshot = [...freshApproval.approvedItems];
    const approvedSet = new Set(approvedSnapshot);
    const eligibleProjectAssistants = deps
      .listBots()
      .filter((b) => b.enabled && b.projectId === project.projectId && b.isProjectAssistant === true);
    const supervisorBot =
      (project.assistantBotId
        ? eligibleProjectAssistants.find((b) => b.botId === project.assistantBotId)
        : undefined) ?? eligibleProjectAssistants[0];

    const priorForApprovalAndProject = (freshMeta.exports ?? []).filter(
      (e) =>
        e.mode === "dispatch_supervisor" &&
        e.targetProjectId === project.projectId &&
        e.approvalId === freshApproval.approvalId,
    );
    const activeReceiptForApproval = priorForApprovalAndProject.findLast((e) =>
      ["queued", "accepted", "running", "completed"].includes(e.dispatchStatus ?? ""),
    );
    if (activeReceiptForApproval && (!req.verifyOnly || activeReceiptForApproval.dispatchStatus !== "queued")) {
      let treatAsActive = true;
      if (activeReceiptForApproval.dispatchStatus === "queued" && activeReceiptForApproval.dispatchId) {
        const queuedProbe = probeReceipt(
          activeReceiptForApproval.dispatchId,
          activeReceiptForApproval.dispatchedBotId,
          supervisorBot?.botId,
          activeReceiptForApproval.dispatchedThreadId,
        );
        if (!queuedProbe.found && queuedProbe.droppedFromQueue) {
          treatAsActive = false;
        }
      }
      if (treatAsActive) {
        if (!req.verifyOnly && activeReceiptForApproval.harnessSync?.synced !== true) {
          return {
            kind: "done",
            response: await refreshReceiptHarnessSync(freshRoom.roomId, activeReceiptForApproval, approvedSnapshot),
          };
        }
        return { kind: "done", response: { ok: true, exportReceipt: activeReceiptForApproval, room: freshRoom } };
      }
    }

    const priorForApproval = priorForApprovalAndProject.filter(
      (e) => (e.roundId ?? "latest") === normalizedRoundKey,
    );
    const priorDispatch =
      (req.dispatchId ? priorForApproval.findLast((e) => e.dispatchId === req.dispatchId) : undefined) ??
      priorForApproval[priorForApproval.length - 1];

    const reusablePrior =
      priorDispatch &&
      priorDispatch.dispatchId &&
      (priorDispatch.dispatchStatus === "failed" ||
        priorDispatch.dispatchStatus === "unverified" ||
        priorDispatch.dispatchStatus === "queued")
        ? priorDispatch
        : undefined;

    const isFailedPrior = reusablePrior?.dispatchStatus === "failed";
    if (isFailedPrior && req.verifyOnly) {
      return { kind: "done", response: { ok: true, exportReceipt: reusablePrior, room: freshRoom } };
    }

    const candidateDispatchId = isFailedPrior
      ? (req.dispatchId ?? randomUUID())
      : (req.dispatchId ?? reusablePrior?.dispatchId ?? randomUUID());
    const exportId = reusablePrior?.exportId ?? randomUUID();

    let dispatchId = candidateDispatchId;
    if (isFailedPrior) {
      const priorAttemptExists =
        reusablePrior.dispatchOutcome !== undefined ||
        probeReceipt(
          candidateDispatchId,
          reusablePrior.dispatchedBotId,
          supervisorBot?.botId,
          reusablePrior.dispatchedThreadId,
        ).found;
      if (priorAttemptExists && candidateDispatchId === reusablePrior.dispatchId) {
        dispatchId = randomUUID();
      }
    }
    const shouldProbePrior = !isFailedPrior && Boolean(reusablePrior || req.dispatchId);

    const hasExplicitEdits =
      req.sections.pending.length > 0 ||
      req.sections.suggestions.length > 0 ||
      Boolean(req.bossNote?.trim());
    const effectivePending =
      req.sections.pending.length > 0
        ? req.sections.pending.filter((item) => !approvedSet.has(item))
        : (reusablePrior?.pendingSnapshot ?? []).filter((item) => !approvedSet.has(item));
    const effectiveSuggestions =
      req.sections.suggestions.length > 0
        ? [...req.sections.suggestions]
        : [...(reusablePrior?.suggestionsSnapshot ?? [])];
    const effectiveBossNote = req.bossNote ?? reusablePrior?.bossNote ?? freshApproval.bossNote;
    const effectiveSections: RoomConclusionSections = {
      approved: approvedSnapshot,
      pending: effectivePending,
      suggestions: effectiveSuggestions,
    };

    if (shouldProbePrior) {
      const probed = probeReceipt(
        dispatchId,
        reusablePrior?.dispatchedBotId,
        supervisorBot?.botId,
        reusablePrior?.dispatchedThreadId,
      );
      if (probed.found) {
        const resolvedStatus: RoomDispatchStatus = probed.queued ? "queued" : "accepted";
        if (!req.verifyOnly && !fs.existsSync(targetFile)) {
          const md = buildConclusionMarkdown({
            room: freshRoom,
            roundId: req.roundId,
            backlink,
            mode: "dispatch_supervisor",
            exportedAt,
            bossNote: effectiveBossNote,
            sections: effectiveSections,
          });
          atomicWriteUtf8(targetFile, md, realProjectCwd);
        }
        upsertDiscussionsIndex({
          discussionsDir,
          realProjectCwd,
          fileName,
          room: freshRoom,
          backlink,
          mode: "dispatch_supervisor",
          dispatchStatus: resolvedStatus,
          exportedAt,
        });
        const harnessSync = req.verifyOnly
          ? reusablePrior?.harnessSync
          : reusablePrior?.harnessSync?.synced
            ? reusablePrior.harnessSync
            : await safeSyncConclusionsToHarness(realProjectCwd, fileRelPath, exportedAt, effectiveSections);
        const verifiedReceipt: RoomConclusionExportReceipt = {
          dispatchUpdatedAt: new Date().toISOString(),
          exportId,
          roomId: freshRoom.roomId,
          ...(req.roundId ? { roundId: req.roundId } : {}),
          targetProjectId: project.projectId,
          targetProjectName: project.name,
          fileRelPath,
          backlink,
          mode: "dispatch_supervisor",
          dispatchId,
          dispatchStatus: resolvedStatus,
          dispatchError: null,
          approvalId: freshApproval.approvalId,
          summaryMessageId: freshApproval.summaryMessageId,
          summaryHash: freshApproval.summaryHash,
          approvedSnapshot,
          pendingSnapshot: reusablePrior?.pendingSnapshot ?? effectivePending,
          suggestionsSnapshot: reusablePrior?.suggestionsSnapshot ?? effectiveSuggestions,
          ...(effectiveBossNote ? { bossNote: effectiveBossNote } : {}),
          queued: Boolean(probed.queued),
          dispatchedThreadId: probed.threadId ?? reusablePrior?.dispatchedThreadId ?? null,
          dispatchedBotId: probed.botId,
          memoryWritebackCount: 0,
          ...(freshRoom.evalMode === true ? { memoryWritebackSkippedEval: true } : {}),
          ...(harnessSync ? { harnessSync } : {}),
          exportedAt,
        };
        await deps.service.recordConclusionExport(freshRoom.roomId, verifiedReceipt);
        return {
          kind: "done",
          response: { ok: true, exportReceipt: verifiedReceipt, room: deps.service.getRoom(freshRoom.roomId) },
        };
      }

      if (reusablePrior && reusablePrior.dispatchStatus === "queued" && req.verifyOnly) {
        const droppedReceipt: RoomConclusionExportReceipt = {
          dispatchUpdatedAt: new Date().toISOString(),
          ...reusablePrior,
          dispatchStatus: "failed",
          dispatchError: "排队任务已被取消或因前序异常移出队列，请点击重试派发",
          queued: false,
          exportedAt,
        };
        upsertDiscussionsIndex({
          discussionsDir,
          realProjectCwd,
          fileName,
          room: freshRoom,
          backlink,
          mode: "dispatch_supervisor",
          dispatchStatus: "failed",
          exportedAt,
        });
        await deps.service.recordConclusionExport(freshRoom.roomId, droppedReceipt);
        return {
          kind: "done",
          response: { ok: true, exportReceipt: droppedReceipt, room: deps.service.getRoom(freshRoom.roomId) },
        };
      }
    }

    if (req.verifyOnly) {
      if (reusablePrior) {
        return { kind: "done", response: { ok: true, exportReceipt: reusablePrior, room: freshRoom } };
      }
      const unverifiedOnly: RoomConclusionExportReceipt = {
        dispatchUpdatedAt: new Date().toISOString(),
        exportId,
        roomId: freshRoom.roomId,
        ...(req.roundId ? { roundId: req.roundId } : {}),
        targetProjectId: project.projectId,
        targetProjectName: project.name,
        fileRelPath,
        backlink,
        mode: "dispatch_supervisor",
        dispatchId,
        dispatchStatus: "unverified",
        dispatchError: "暂未查到派发执行回执，未重复发送",
        approvalId: freshApproval.approvalId,
        summaryMessageId: freshApproval.summaryMessageId,
        summaryHash: freshApproval.summaryHash,
        approvedSnapshot,
        pendingSnapshot: effectivePending,
        suggestionsSnapshot: effectiveSuggestions,
        ...(effectiveBossNote ? { bossNote: effectiveBossNote } : {}),
        queued: false,
        dispatchedThreadId: null,
        dispatchedBotId: supervisorBot?.botId ?? null,
        memoryWritebackCount: 0,
        ...(freshRoom.evalMode === true ? { memoryWritebackSkippedEval: true } : {}),
        exportedAt,
      };
      return { kind: "done", response: { ok: true, exportReceipt: unverifiedOnly, room: freshRoom } };
    }

    if (!reusablePrior || hasExplicitEdits || !fs.existsSync(targetFile)) {
      const md = buildConclusionMarkdown({
        room: freshRoom,
        roundId: req.roundId,
        backlink,
        mode: "dispatch_supervisor",
        exportedAt,
        bossNote: effectiveBossNote,
        sections: effectiveSections,
      });
      atomicWriteUtf8(targetFile, md, realProjectCwd);
    }

    upsertDiscussionsIndex({
      discussionsDir,
      realProjectCwd,
      fileName,
      room: freshRoom,
      backlink,
      mode: "dispatch_supervisor",
      dispatchStatus: "queued",
      exportedAt,
    });

    const harnessSync = await safeSyncConclusionsToHarness(realProjectCwd, fileRelPath, exportedAt, effectiveSections);

    const intentReceipt: RoomConclusionExportReceipt = {
      dispatchUpdatedAt: new Date().toISOString(),
      exportId,
      roomId: freshRoom.roomId,
      ...(req.roundId ? { roundId: req.roundId } : {}),
      targetProjectId: project.projectId,
      targetProjectName: project.name,
      fileRelPath,
      backlink,
      mode: "dispatch_supervisor",
      dispatchId,
      dispatchStatus: "queued",
      dispatchError: null,
      approvalId: freshApproval.approvalId,
      summaryMessageId: freshApproval.summaryMessageId,
      summaryHash: freshApproval.summaryHash,
      approvedSnapshot,
      pendingSnapshot: effectivePending,
      suggestionsSnapshot: effectiveSuggestions,
      ...(effectiveBossNote ? { bossNote: effectiveBossNote } : {}),
      queued: true,
      dispatchedThreadId: isFailedPrior ? null : (reusablePrior?.dispatchedThreadId ?? null),
      dispatchedBotId: supervisorBot?.botId ?? null,
      memoryWritebackCount: 0,
      ...(freshRoom.evalMode === true ? { memoryWritebackSkippedEval: true } : {}),
      harnessSync,
      exportedAt,
    };
    await deps.service.recordConclusionExport(freshRoom.roomId, intentReceipt);

    let resolveInFlight!: (res: ExportRoomConclusionResponse) => void;
    let rejectInFlight!: (err: unknown) => void;
    const inFlightPromise = new Promise<ExportRoomConclusionResponse>((resolve, reject) => {
      resolveInFlight = resolve;
      rejectInFlight = reject;
    });
    inFlightPromise.catch((err) => {
      console.warn("[RoomConclusionExporter] in-flight dispatch rejected:", err);
    });
    inFlightDispatchByKey.set(inFlightKey, inFlightPromise);

    return {
      kind: "send",
      freshRoom,
      freshApproval,
      supervisorBot,
      reusablePrior,
      dispatchId,
      intentReceipt,
      approvedSnapshot,
      effectiveBossNote,
      inFlightKey,
      resolveInFlight,
      rejectInFlight,
    };
  });

  if (phase1.kind === "done") return phase1.response;
  if (phase1.kind === "wait") return await phase1.promise;

  const {
    freshRoom,
    freshApproval,
    supervisorBot,
    reusablePrior,
    dispatchId,
    intentReceipt,
    approvedSnapshot,
    effectiveBossNote,
    inFlightKey,
    resolveInFlight,
    rejectInFlight,
  } = phase1;

  try {
    const kickoffPrompt = buildSupervisorKickoffPrompt({
      room: freshRoom,
      fileRelPath,
      backlink,
      approvedSnapshot,
      approvalId: freshApproval.approvalId,
      summaryMessageId: freshApproval.summaryMessageId,
      summaryHash: freshApproval.summaryHash,
      dispatchId,
      bossNote: effectiveBossNote,
    });

    let dispatchedThreadId: string | null = null;
    let dispatchedBotId: string | null = supervisorBot?.botId ?? null;
    let queued = false;
    let dispatchedActive = false;
    let dispatchStatus: RoomDispatchStatus = "unverified";
    let dispatchError: string | null = null;

    try {
      if (supervisorBot) {
        const sent = await deps.sendBotMessage(supervisorBot.botId, kickoffPrompt, dispatchId);
        dispatchedBotId = supervisorBot.botId;
        dispatchedThreadId = sent.threadId ?? null;
        queued = Boolean(sent.queued);
        dispatchedActive = Boolean(sent.active);
      } else {
        const created = await deps.createThreadAndSend({
          projectId: project.projectId,
          title: `执行讨论结论 · ${freshRoom.title}`.slice(0, 80),
          prompt: kickoffPrompt,
          dispatchId,
          entryId: req.supervisorEntryId,
          modelId: req.supervisorModelId,
        });
        dispatchedThreadId = created.threadId || null;
        queued = Boolean(created.queued);
        dispatchedActive = Boolean(created.active);
      }
      dispatchStatus = queued ? "queued" : dispatchedThreadId ? (dispatchedActive ? "running" : "accepted") : "unverified";
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const afterErrProbe = probeReceipt(
        dispatchId,
        reusablePrior?.dispatchedBotId,
        supervisorBot?.botId,
        reusablePrior?.dispatchedThreadId,
      );
      if (afterErrProbe.found) {
        dispatchedThreadId = afterErrProbe.threadId ?? dispatchedThreadId;
        dispatchedBotId = afterErrProbe.botId;
        queued = Boolean(afterErrProbe.queued);
        dispatchStatus = queued ? "queued" : "accepted";
        dispatchError = null;
      } else {
        dispatchStatus = "failed";
        queued = false;
        dispatchError = errMsg;
      }
    }

    const finalReceipt: RoomConclusionExportReceipt = {
      dispatchUpdatedAt: new Date().toISOString(),
      ...intentReceipt,
      dispatchStatus,
      dispatchError,
      queued,
      dispatchedThreadId,
      dispatchedBotId,
    };

    try {
      upsertDiscussionsIndex({
        discussionsDir,
        realProjectCwd,
        fileName,
        room: freshRoom,
        backlink,
        mode: "dispatch_supervisor",
        dispatchStatus,
        exportedAt,
      });
    } catch (indexErr) {
      console.warn("[RoomConclusionExporter] failed to update INDEX.md status:", indexErr);
    }

    let finalResponse: ExportRoomConclusionResponse;
    try {
      await deps.service.recordConclusionExport(freshRoom.roomId, finalReceipt);
      finalResponse = { ok: true, exportReceipt: finalReceipt, room: deps.service.getRoom(freshRoom.roomId) };
    } catch (persistErr) {
      const persistMsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
      console.warn("[RoomConclusionExporter] post-send meta persistence failed, marking unverified:", persistErr);
      const unverifiedReceipt: RoomConclusionExportReceipt = {
        dispatchUpdatedAt: new Date().toISOString(),
        ...finalReceipt,
        dispatchStatus: "unverified",
        dispatchError: `派发已提交，但回执状态落盘失败：${persistMsg}`,
      };
      try {
        upsertDiscussionsIndex({
          discussionsDir,
          realProjectCwd,
          fileName,
          room: freshRoom,
          backlink,
          mode: "dispatch_supervisor",
          dispatchStatus: "unverified",
          exportedAt,
        });
      } catch (idxErr) {
        console.warn("[RoomConclusionExporter] fallback INDEX.md unverified update failed:", idxErr);
      }
      try {
        await deps.service.recordConclusionExport(freshRoom.roomId, unverifiedReceipt);
        finalResponse = { ok: true, exportReceipt: unverifiedReceipt, room: deps.service.getRoom(freshRoom.roomId) };
      } catch (retryPersistErr) {
        console.warn("[RoomConclusionExporter] fallback unverified receipt persist failed:", retryPersistErr);
        finalResponse = {
          ok: true,
          exportReceipt: unverifiedReceipt,
          room: buildRoomWithExportFallback(freshRoom, unverifiedReceipt),
        };
      }
    }
    resolveInFlight(finalResponse);
    return finalResponse;
  } catch (err) {
    rejectInFlight(err);
    throw err;
  } finally {
    inFlightDispatchByKey.delete(inFlightKey);
  }
}
