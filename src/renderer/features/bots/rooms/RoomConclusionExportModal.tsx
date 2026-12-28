import { useEffect, useMemo, useState } from "react";
import { CheckCheck, FolderOutput, Rocket, Save } from "lucide-react";
import {
  resolveRoomConclusionCandidates,
  type ExportRoomConclusionRequest,
  type RoomApprovalRecord,
  type RoomConclusionExportMode,
  type RoomConclusionExportReceipt,
  type RoomConclusionSections,
  type RoomHarnessSyncReceipt,
  type StewardStructuredSummary,
} from "../../../../shared/contracts/rooms";
import type { ProjectRecord } from "../../../../shared/protocol";
import { Btn, Modal, SelectMenu, Tag } from "../../../ui";

export type RoomConclusionExportSubmitResult =
  | RoomConclusionExportReceipt
  | { exportReceipt?: RoomConclusionExportReceipt }
  | null
  | void;

export function formatHarnessSyncSummary(sync: RoomHarnessSyncReceipt): string {
  if (!sync.synced) {
    if (sync.skippedReason === "harness_absent") {
      return "结论文件已保存（该项目尚未初始化 docs/harness 计划目录，未写入项目面板）";
    }
    return `结论文件已保存，但同步至项目面板失败：${sync.skippedReason?.trim() || "写入项目计划时发生冲突或错误"}`;
  }
  const parts: string[] = [
    `新增待办 ${sync.addedTodos} 条`,
    `想法 ${sync.addedIdeas} 条`,
    `拍板升级 ${sync.upgradedToTodos} 条`,
  ];
  const dup = sync.skippedDuplicates > 0 ? `，跳过重复 ${sync.skippedDuplicates} 条` : "";
  return `已同步至项目面板：${parts.join("、")}${dup}`;
}

function extractExportReceipt(result: RoomConclusionExportSubmitResult): RoomConclusionExportReceipt | null {
  if (!result || typeof result !== "object") return null;
  if ("exportReceipt" in result && result.exportReceipt) return result.exportReceipt;
  if ("exportId" in result && "fileRelPath" in result) return result as RoomConclusionExportReceipt;
  return null;
}

export interface RoomConclusionExportModalProps {
  open: boolean;
  roomId: string;
  roundId?: string;
  projects: readonly ProjectRecord[];
  defaultProjectId?: string | null;
  steward?: StewardStructuredSummary | null;
  fallbackText?: string;
  approvalRecord?: RoomApprovalRecord | null;
  lastExportReceipt?: RoomConclusionExportReceipt | null;
  summaryMessageId?: string;
  summaryHash?: string;
  onApproveAll?: (opts: {
    roundId: string;
    summaryMessageId?: string;
    summaryHash?: string;
    approveAll?: boolean;
    approvedItems?: string[];
    bossNote?: string;
  }) => Promise<{ approvedItems: string[]; remainingPending?: string[] } | null | void>;
  onClose: () => void;
  onSubmit: (payload: ExportRoomConclusionRequest) => Promise<RoomConclusionExportSubmitResult>;
}

function createExportDispatchUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function toMultilineText(items: readonly string[]): string {
  return items.map((s) => s.trim()).filter(Boolean).join("\n");
}

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+•]|\d+[.)、])\s*/, "").trim())
    .filter(Boolean);
}

function initialSections(
  steward?: StewardStructuredSummary | null,
  fallbackText?: string,
  approvalRecord?: RoomApprovalRecord | null,
): RoomConclusionSections {
  const suggestions = steward ? [...steward.suggestions, ...steward.divergences] : [];
  const allCandidates = resolveRoomConclusionCandidates(steward, fallbackText);
  if (approvalRecord && approvalRecord.approvedItems.length > 0) {
    const approved = [...approvalRecord.approvedItems];
    const approvedSet = new Set(approved);
    const pending = Array.from(
      new Set([
        ...allCandidates.filter((item) => !approvedSet.has(item)),
        ...(approvalRecord.objectedItems ?? []).filter((item) => !approvedSet.has(item)),
      ]),
    );
    return { approved, pending, suggestions };
  }
  // Without a formal server-side RoomApprovalRecord, model consensus MUST NOT masquerade as approved.
  return {
    approved: [],
    pending: allCandidates,
    suggestions,
  };
}

export function RoomConclusionExportModal({
  open,
  roomId,
  roundId,
  projects,
  defaultProjectId,
  steward,
  fallbackText,
  approvalRecord,
  lastExportReceipt,
  summaryMessageId,
  summaryHash,
  onApproveAll,
  onClose,
  onSubmit,
}: RoomConclusionExportModalProps) {
  const nonSystemProjects = useMemo(
    () => projects.filter((p) => !p.isSystem),
    [projects],
  );
  const selectableProjects = useMemo(() => {
    const active = nonSystemProjects.filter((p) => !p.archived);
    return active.length > 0 ? active : nonSystemProjects;
  }, [nonSystemProjects]);

  const initialCandidates = useMemo(
    () => initialSections(steward, fallbackText, null).pending,
    [steward, fallbackText],
  );

  const [targetProjectId, setTargetProjectId] = useState("");
  const [approvedText, setApprovedText] = useState("");
  const [pendingText, setPendingText] = useState("");
  const [suggestionsText, setSuggestionsText] = useState("");
  const [bossNote, setBossNote] = useState("");
  const [approvedAllCue, setApprovedAllCue] = useState(false);
  const [hasLocalApproval, setHasLocalApproval] = useState(false);
  const [approving, setApproving] = useState(false);
  const [submittingMode, setSubmittingMode] = useState<RoomConclusionExportMode | null>(null);
  const [activeDispatchId, setActiveDispatchId] = useState<string | null>(null);
  const [completedReceipt, setCompletedReceipt] = useState<RoomConclusionExportReceipt | null>(null);
  const [error, setError] = useState<string>();

  function resetExportSession() {
    setActiveDispatchId(null);
    setCompletedReceipt(null);
  }

  useEffect(() => {
    if (!open) return;
    const preferred =
      (defaultProjectId && selectableProjects.some((p) => p.projectId === defaultProjectId)
        ? defaultProjectId
        : undefined) ?? selectableProjects[0]?.projectId ?? "";
    setTargetProjectId(preferred);
    const seed = initialSections(steward, fallbackText, approvalRecord);
    setApprovedText(toMultilineText(seed.approved));
    setPendingText(toMultilineText(seed.pending));
    setSuggestionsText(toMultilineText(seed.suggestions));
    setBossNote(approvalRecord?.bossNote ?? "");
    setApprovedAllCue(Boolean(approvalRecord && approvalRecord.approvedItems.length > 0 && seed.pending.length === 0));
    setHasLocalApproval(Boolean(approvalRecord && approvalRecord.approvedItems.length > 0));
    setApproving(false);
    setSubmittingMode(null);
    setActiveDispatchId(lastExportReceipt?.dispatchId ?? null);
    setCompletedReceipt(lastExportReceipt ?? null);
    setError(undefined);
  }, [open, defaultProjectId, selectableProjects, steward, fallbackText, approvalRecord, lastExportReceipt]);

  const backlink = roundId
    ? `syn://rooms/${encodeURIComponent(roomId)}?round=${encodeURIComponent(roundId)}`
    : `syn://rooms/${encodeURIComponent(roomId)}`;

  async function handleApproveAll() {
    const curApproved = parseLines(approvedText);
    const curPending = parseLines(pendingText);
    if (curApproved.length === 0 && curPending.length === 0) {
      setError("没有可拍板的条目");
      return;
    }
    if (onApproveAll && roundId) {
      let approvePayload: { approveAll: boolean; approvedItems?: string[] };
      if (curApproved.length > 0) {
        approvePayload = { approveAll: false, approvedItems: curApproved };
      } else {
        const isExactUneditedAll =
          initialCandidates.length > 0 &&
          curPending.length === initialCandidates.length &&
          curPending.every((item, idx) => item === initialCandidates[idx]);
        approvePayload = isExactUneditedAll
          ? { approveAll: true }
          : { approveAll: false, approvedItems: curPending };
      }

      setApproving(true);
      setError(undefined);
      try {
        const result = await onApproveAll({
          roundId,
          ...(summaryMessageId ? { summaryMessageId } : {}),
          ...(summaryHash ? { summaryHash } : {}),
          ...approvePayload,
          ...(bossNote.trim() ? { bossNote: bossNote.trim() } : {}),
        });
        if (result === null) {
          setError("拍板未完成，请核对当前总结版本后重试");
          return;
        }
        if (result && Array.isArray(result.approvedItems)) {
          const approvedSet = new Set(result.approvedItems);
          const nextPending =
            result.remainingPending ?? initialCandidates.filter((item) => !approvedSet.has(item));
          setApprovedText(toMultilineText(result.approvedItems));
          setPendingText(toMultilineText(nextPending));
          setHasLocalApproval(result.approvedItems.length > 0);
          setApprovedAllCue(nextPending.length === 0);
        } else if (approvePayload.approvedItems?.length) {
          const approvedSet = new Set(approvePayload.approvedItems);
          const nextPending = initialCandidates.filter((item) => !approvedSet.has(item));
          setApprovedText(toMultilineText(approvePayload.approvedItems));
          setPendingText(toMultilineText(nextPending));
          setHasLocalApproval(true);
          setApprovedAllCue(nextPending.length === 0);
        } else {
          const merged = Array.from(new Set([...curApproved, ...curPending]));
          setApprovedText(toMultilineText(merged));
          setPendingText("");
          setHasLocalApproval(merged.length > 0);
          setApprovedAllCue(true);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setApproving(false);
      }
      return;
    }
    const merged = Array.from(new Set([...curApproved, ...curPending]));
    setApprovedText(toMultilineText(merged));
    setPendingText("");
    setHasLocalApproval(merged.length > 0);
    setApprovedAllCue(true);
  }

  const hasSummaryContent = Boolean(steward || fallbackText?.trim() || approvalRecord || summaryMessageId);
  const hasServerApproval = Boolean(approvalRecord && approvalRecord.approvedItems.length > 0);
  const isApprovedReady =
    hasSummaryContent &&
    parseLines(approvedText).length > 0 &&
    (!onApproveAll || hasServerApproval || hasLocalApproval || approvedAllCue);

  async function handleExport(
    mode: RoomConclusionExportMode,
    opts?: { retryReceipt?: RoomConclusionExportReceipt; syncHarnessOnly?: boolean },
  ) {
    const effectiveMode = opts?.retryReceipt?.mode ?? mode;
    const syncHarnessOnly = Boolean(opts?.syncHarnessOnly);
    if (!targetProjectId) {
      setError("请选择目标项目");
      return;
    }
    const sections: RoomConclusionSections = {
      approved: parseLines(approvedText),
      pending: parseLines(pendingText),
      suggestions: parseLines(suggestionsText),
    };
    if (effectiveMode === "dispatch_supervisor" && !syncHarnessOnly) {
      if (!hasSummaryContent) {
        setError("请先在讨论组「喊大管家总结」后再拍板派发");
        return;
      }
      if (!isApprovedReady || sections.approved.length === 0) {
        setError("请先点击上方「方案没问题」完成拍板，再交给项目主管开干");
        return;
      }
    }
    const resolvedDispatchId =
      opts?.retryReceipt?.dispatchId ??
      (effectiveMode === "dispatch_supervisor"
        ? (activeDispatchId ?? completedReceipt?.dispatchId ?? createExportDispatchUuid())
        : (activeDispatchId ?? createExportDispatchUuid()));
    setActiveDispatchId(resolvedDispatchId);
    setSubmittingMode(effectiveMode);
    setError(undefined);
    try {
      const effectiveSummaryId = approvalRecord?.summaryMessageId ?? summaryMessageId;
      const result = await onSubmit({
        targetProjectId,
        ...(roundId ? { roundId } : {}),
        ...(effectiveSummaryId ? { summaryMessageId: effectiveSummaryId } : {}),
        mode: effectiveMode,
        dispatchId: resolvedDispatchId,
        ...(syncHarnessOnly ? { syncHarnessOnly: true } : {}),
        approveAllWithoutObjection: false,
        ...(bossNote.trim() ? { bossNote: bossNote.trim() } : {}),
        sections,
      });
      if (result === null) return;
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("syn:harness-refresh"));
      }
      const receipt = extractExportReceipt(result);
      if (receipt?.dispatchId) {
        setActiveDispatchId(receipt.dispatchId);
      }
      if (receipt?.harnessSync) {
        setCompletedReceipt(receipt);
        return;
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmittingMode(null);
    }
  }

  const busy = submittingMode !== null || approving;

  return (
    <Modal wide open={open} onClose={() => { if (!busy) onClose(); }} title="转出结论到项目">
      <div data-testid="room-conclusion-export-modal" className="space-y-3.5 text-xs">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-[220px] flex-1 space-y-1">
            <label className="block text-[11px] font-medium text-muted-foreground">目标项目</label>
            {selectableProjects.length > 0 ? (
              <SelectMenu
                ariaLabel="目标项目"
                disabled={busy}
                value={targetProjectId}
                options={selectableProjects.map((p) => ({
                  value: p.projectId,
                  label: p.name,
                  description: p.cwd,
                }))}
                onChange={(next) => {
                  setTargetProjectId(next);
                  resetExportSession();
                }}
              />
            ) : (
              <div className="rounded-lg border border-dashed border-border bg-secondary/50 px-3 py-2 text-[11px] text-muted-foreground">
                当前机器暂无非系统项目，请先添加项目。
              </div>
            )}
          </div>

          <Btn
            size="sm"
            variant="outline"
            loading={approving}
            disabled={busy || !hasSummaryContent}
            title={!hasSummaryContent ? "请先在讨论组「喊大管家总结」后再拍板" : undefined}
            data-testid="export-approve-all-btn"
            onClick={() => void handleApproveAll()}
          >
            <CheckCheck size={13} />
            方案没问题（无异议项全归入已拍板）
          </Btn>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary/45 px-3 py-1.5 text-[11px] text-muted-foreground">
          <FolderOutput size={12} className="shrink-0" />
          <span>来源回链：</span>
          <code className="truncate font-mono text-[10.5px] text-foreground">{backlink}</code>
          {approvalRecord && approvalRecord.approvedItems.length > 0 ? (
            <Tag className="ml-auto bg-ok/15 text-ok">
              已正式拍板（{approvalRecord.approvedItems.length} 项）
            </Tag>
          ) : approvedAllCue && parseLines(pendingText).length === 0 ? (
            <Tag className="ml-auto bg-ok/15 text-ok">已全归入已拍板</Tag>
          ) : (
            <Tag className="ml-auto bg-warn/12 text-warn">尚未拍板（仅可存档）</Tag>
          )}
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="export-approved-input" className="flex items-center justify-between text-[11px] font-semibold text-foreground">
              <span>已拍板</span>
              <span className="text-[10px] font-normal text-ok">授权主管执行</span>
            </label>
            <textarea
              id="export-approved-input"
              data-testid="export-section-approved"
              rows={6}
              disabled={busy}
              value={approvedText}
              onChange={(e) => {
                setApprovedText(e.target.value);
                setApprovedAllCue(false);
                resetExportSession();
              }}
              placeholder="每行一条已拍板结论…"
              className="w-full resize-y rounded-xl border border-border bg-secondary px-2.5 py-2 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="export-pending-input" className="flex items-center justify-between text-[11px] font-semibold text-foreground">
              <span>待拍板</span>
              <span className="text-[10px] font-normal text-muted-foreground">主管只读参考</span>
            </label>
            <textarea
              id="export-pending-input"
              data-testid="export-section-pending"
              rows={6}
              disabled={busy}
              value={pendingText}
              onChange={(e) => {
                setPendingText(e.target.value);
                setApprovedAllCue(false);
                resetExportSession();
              }}
              placeholder="每行一条待老板确认项…"
              className="w-full resize-y rounded-xl border border-border bg-secondary px-2.5 py-2 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="export-suggestions-input" className="flex items-center justify-between text-[11px] font-semibold text-foreground">
              <span>仅建议</span>
              <span className="text-[10px] font-normal text-muted-foreground">少数派/备选只读</span>
            </label>
            <textarea
              id="export-suggestions-input"
              data-testid="export-section-suggestions"
              rows={6}
              disabled={busy}
              value={suggestionsText}
              onChange={(e) => {
                setSuggestionsText(e.target.value);
                resetExportSession();
              }}
              placeholder="每行一条补充建议或少数派意见…"
              className="w-full resize-y rounded-xl border border-border bg-secondary px-2.5 py-2 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="export-boss-note" className="block text-[11px] font-medium text-muted-foreground">
            老板备注（可选）
          </label>
          <input
            id="export-boss-note"
            type="text"
            disabled={busy}
            value={bossNote}
            onChange={(e) => {
              setBossNote(e.target.value);
              resetExportSession();
            }}
            placeholder="补充给项目主管或后续查阅的说明…"
            className="h-8 w-full rounded-lg border border-border bg-secondary px-2.5 text-xs text-foreground outline-none focus:border-ring"
          />
        </div>

        {completedReceipt?.harnessSync && (() => {
          const sync = completedReceipt.harnessSync;
          const isAbsent = !sync.synced && sync.skippedReason === "harness_absent";
          const isFailed = !sync.synced && !isAbsent;
          const stateAttr = sync.synced ? "synced" : isAbsent ? "harness_absent" : "failed";
          const boxTone = sync.synced
            ? "border-ok/30 bg-ok/10 text-ok"
            : isAbsent
              ? "border-border bg-secondary/70 text-foreground"
              : "border-warn/40 bg-warn/12 text-warn";
          return (
            <div
              data-testid="export-harness-sync-receipt"
              data-sync-state={stateAttr}
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${boxTone}`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">{formatHarnessSyncSummary(sync)}</div>
                <div className="truncate font-mono text-[10.5px] opacity-85">{completedReceipt.fileRelPath}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {isFailed && (
                  <Btn
                    size="xs"
                    variant="solid"
                    loading={submittingMode === completedReceipt.mode}
                    disabled={busy || !targetProjectId}
                    data-testid="export-retry-harness-sync-btn"
                    onClick={() =>
                      void handleExport(completedReceipt.mode, {
                        retryReceipt: completedReceipt,
                        syncHarnessOnly: true,
                      })
                    }
                  >
                    重试同步到项目面板
                  </Btn>
                )}
                <Btn size="xs" variant="outline" disabled={busy} onClick={onClose}>
                  {isFailed ? "稍后处理" : "完成"}
                </Btn>
              </div>
            </div>
          );
        })()}

        {error && (
          <div role="alert" className="rounded-lg bg-destructive/12 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="grid gap-2.5 border-t border-border pt-3 sm:grid-cols-2">
          <div className="space-y-1 rounded-xl border border-primary/35 bg-primary/5 p-2.5">
            <Btn
              variant="solid"
              size="sm"
              loading={submittingMode === "dispatch_supervisor"}
              disabled={busy || !targetProjectId || !isApprovedReady}
              data-testid="export-dispatch-btn"
              onClick={() => void handleExport("dispatch_supervisor")}
              className="w-full justify-center"
            >
              <Rocket size={13} />
              交给项目主管开干
            </Btn>
            <p className="text-center text-[10.5px] text-muted-foreground">
              {!hasSummaryContent
                ? "请先在讨论组「喊大管家总结」并拍板（当前可先存进项目后续）"
                : !isApprovedReady
                  ? "请先点上方「方案没问题」拍板，再交给项目主管开干"
                  : "落盘结论文件并同步至项目面板，仅授权执行「已拍板」项"}
            </p>
          </div>

          <div className="space-y-1 rounded-xl border border-border bg-sidebar p-2.5">
            <Btn
              variant="outline"
              size="sm"
              loading={submittingMode === "save_followup"}
              disabled={busy || !targetProjectId}
              data-testid="export-save-followup-btn"
              onClick={() => void handleExport("save_followup")}
              className="w-full justify-center"
            >
              <Save size={13} />
              先存进项目后续
            </Btn>
            <p className="text-center text-[10.5px] text-muted-foreground">
              落盘结论文件并自动同步至项目面板（待办 / 想法），不启动执行
            </p>
          </div>
        </div>
      </div>
    </Modal>
  );
}
