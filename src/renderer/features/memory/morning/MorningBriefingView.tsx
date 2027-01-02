import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { KbDoc, MorningDecisionReceipt, MorningMemoryChange, MorningReport } from "../../../../shared/protocol";
import { getMorningSessionSnapshot, mergeDecisionReceipts, useMorningSessionStore } from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import { cn } from "../../../ui";
import {
  adaptMorningReport, buildGeneralAskContext, buildReadingAskContext, buildStageEntryAskContext,
  extractMorningLeadParagraph, getPreviousIsoDate, isReceiptResolved, localTodayDate,
  resolveChangeDisplayText, stripBriefMarkdown,
  type MorningAskContext, type MorningPendingFollowUpItem, type MorningStageEntry,
} from "./morningAdapter";
import { MorningBriefingBanners } from "./MorningBriefingBanners";
import { MorningGlobalBatchBar } from "./MorningGlobalBatchBar";
import { MorningLeadBand } from "./MorningLeadBand";
import { MorningMasthead } from "./MorningMasthead";
import { MorningMemoryDrawer } from "./MorningMemoryDrawer";
import { MorningQuietDayView } from "./MorningQuietDayView";
import { MorningReadingStream } from "./MorningReadingStream";
import { MorningStageItem } from "./MorningStageItem";

export { extractMorningLeadParagraph, resolveChangeDisplayText, stripBriefMarkdown };

export interface MorningBriefingViewProps {
  nodeId: string;
  report: MorningReport;
  reload: () => void;
  openMemory?: () => void;
  openKbDoc?: (relPath: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
  askWithDoc?: (nodeId: string, doc: KbDoc) => Promise<void>;
}

const EMPTY_DRAFTS: Record<string, string> = {};
const EMPTY_RECEIPTS: Record<string, MorningDecisionReceipt> = {};

export function MorningBriefingView({
  nodeId, report, reload, openMemory: _openMemory, openKbDoc, openThread, askWithDoc,
}: MorningBriefingViewProps) {
  const [overrideReport, setOverrideReport] = useState<{ nodeId: string; date: string; report: MorningReport } | null>(null);
  const [switchingDate, setSwitchingDate] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [openAnnotatorId, setOpenAnnotatorId] = useState<string | null>(null);
  const [revertedState, setRevertedState] = useState<{ report: MorningReport; entries: string[] }>({ report, entries: [] });
  const [undoBusy, setUndoBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [focusDecisionRequest, setFocusDecisionRequest] = useState<{ decisionId: string; seq: number } | null>(null);

  const effectiveReport = overrideReport && overrideReport.nodeId === nodeId ? overrideReport.report : report;
  const canReturnLatest = Boolean(overrideReport && overrideReport.nodeId === nodeId && overrideReport.date !== report.date);
  const isHistoricalReadOnly = effectiveReport.date < localTodayDate();
  const adapted = useMemo(() => adaptMorningReport(effectiveReport), [effectiveReport]);
  const reportKey = `${nodeId}:${adapted.date}`;

  const sessionSnapshot = useMorningSessionStore((s) => s.sessionsByReportKey[reportKey]);
  const receiptOverrides = useMorningSessionStore((s) => s.receiptOverridesByReportKey[reportKey] ?? EMPTY_RECEIPTS);
  const updateSession = useMorningSessionStore((s) => s.updateSession);
  const setSessionDraft = useMorningSessionStore((s) => s.setDraft);
  const pruneStaleReceiptOverrides = useMorningSessionStore((s) => s.pruneStaleReceiptOverrides);
  const draftsByKey = sessionSnapshot?.draftsByKey ?? EMPTY_DRAFTS;

  const scrollerRef = useRef<HTMLDivElement>(null);

  const reloadCurrent = useCallback(() => {
    if (overrideReport && overrideReport.nodeId === nodeId) {
      const targetDate = overrideReport.date;
      void wb
        .getMorningReport(nodeId, { date: targetDate })
        .then((fresh) => {
          setOverrideReport((cur) =>
            cur && cur.nodeId === nodeId && cur.date === targetDate ? { nodeId, date: targetDate, report: fresh } : cur,
          );
        })
        .catch((err) => {
          console.warn("[MorningBriefingView] 刷新历史晨报失败:", targetDate, err);
        });
    }
    reload();
  }, [nodeId, overrideReport, reload]);

  useEffect(() => {
    pruneStaleReceiptOverrides(reportKey, adapted.decisionReceipts);
  }, [adapted.decisionReceipts, pruneStaleReceiptOverrides, reportKey]);

  useEffect(() => {
    const onMorningSync = () => reloadCurrent();
    window.addEventListener("syn:morning-sync", onMorningSync);
    return () => window.removeEventListener("syn:morning-sync", onMorningSync);
  }, [reloadCurrent]);

  useLayoutEffect(() => {
    const snap = getMorningSessionSnapshot(reportKey);
    if (scrollerRef.current) scrollerRef.current.scrollTop = snap.scrollTop;
  }, [reportKey]);

  const saveScrollBeforeJump = useCallback(() => {
    if (scrollerRef.current) {
      updateSession(reportKey, { scrollTop: scrollerRef.current.scrollTop });
    }
  }, [reportKey, updateSession]);

  const mergedReceipts = useMemo(
    () => mergeDecisionReceipts(adapted.decisionReceipts, receiptOverrides),
    [adapted.decisionReceipts, receiptOverrides],
  );

  const revertedEntries = revertedState.report === effectiveReport ? revertedState.entries : [];
  const activeChangesCount = useMemo(
    () => adapted.changes.filter((c) => !c.reverted && !revertedEntries.includes(c.entryId)).length,
    [adapted.changes, revertedEntries],
  );
  const { resolvedStageCount, openP1Count, openP2Count } = useMemo(
    () => ({
      resolvedStageCount: adapted.stageEntries.filter((e) => isReceiptResolved(mergedReceipts[e.decisionId])).length,
      openP1Count: adapted.p1Entries.filter((e) => !isReceiptResolved(mergedReceipts[e.decisionId])).length,
      openP2Count: adapted.p2Entries.filter((e) => !isReceiptResolved(mergedReceipts[e.decisionId])).length,
    }),
    [adapted.p1Entries, adapted.p2Entries, adapted.stageEntries, mergedReceipts],
  );

  const activePendingFollowUps = useMemo(() => {
    const byId = new Map(adapted.pendingFollowUps.map((item) => [item.decisionId, item]));
    for (const [id, rec] of Object.entries(mergedReceipts)) {
      if (rec.followUp?.phase === "awaiting_confirmation") {
        const matched = adapted.stageEntries.find((e) => e.decisionId === id);
        if (!byId.has(id)) {
          byId.set(id, {
            decisionId: id,
            reportDate: adapted.date,
            projectName: rec.projectName ?? matched?.projectName,
            title: matched?.title ?? rec.decisionText,
            followUp: rec.followUp,
          });
        }
      } else if (byId.has(id) && rec.followUp) {
        byId.delete(id);
      }
    }
    return [...byId.values()];
  }, [adapted.date, adapted.pendingFollowUps, adapted.stageEntries, mergedReceipts]);

  const switchToDate = useCallback(
    async (targetDate: string) => {
      if (switchingDate) return;
      if (targetDate === report.date) {
        setOverrideReport(null);
        setOpenAnnotatorId(null);
        return;
      }
      setSwitchingDate(true);
      setErrorMessage("");
      try {
        const nextReport = await wb.getMorningReport(nodeId, { date: targetDate });
        setOverrideReport({ nodeId, date: targetDate, report: nextReport });
        setOpenAnnotatorId(null);
      } catch (err) {
        toast.info(`未找到 ${targetDate} 的历史晨报（${wb.errorLabel(err)}）`);
      } finally {
        setSwitchingDate(false);
      }
    },
    [nodeId, report.date, switchingDate],
  );

  const jumpToFollowUp = useCallback(
    async (item: MorningPendingFollowUpItem) => {
      if (item.reportDate && item.reportDate !== adapted.date) {
        await switchToDate(item.reportDate);
      }
      setFocusDecisionRequest((prev) => ({ decisionId: item.decisionId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [adapted.date, switchToDate],
  );

  useEffect(() => {
    if (!focusDecisionRequest) return;
    const { decisionId } = focusDecisionRequest;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(decisionId)
        : decisionId.replace(/"/g, '\\"');
    const raf = window.requestAnimationFrame(() => {
      scrollerRef.current
        ?.querySelector<HTMLElement>(`[data-decision-id="${escaped}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusDecisionRequest]);

  const sendAskContext = useCallback(
    async (ctx: MorningAskContext) => {
      if (!askWithDoc || chatBusy) return;
      setChatBusy(true);
      try {
        await askWithDoc(nodeId, {
          relPath: ctx.relPath,
          title: ctx.title,
          shelf: "晨报",
          updatedAt: new Date().toISOString(),
          sizeBytes: ctx.content.length,
          content: ctx.content,
        });
      } catch (err) {
        toast.error(wb.errorLabel(err));
      } finally {
        setChatBusy(false);
      }
    },
    [askWithDoc, chatBusy, nodeId],
  );

  const handleUndoMemoryChange = useCallback(
    async (change: MorningMemoryChange) => {
      if (undoBusy || isHistoricalReadOnly) return;
      setUndoBusy(true);
      setErrorMessage("");
      try {
        const result = await wb.undoMorningChange(nodeId, {
          entryId: change.entryId,
          date: effectiveReport.date,
          expectedFileHash: change.currentFileHash,
        });
        if (result.kbSync?.status === "failed") {
          setErrorMessage(`未写入远端知识主本：${result.kbSync.detail}`);
          return;
        }
        setRevertedState((prev) => ({
          report: effectiveReport,
          entries: prev.report === effectiveReport ? [...prev.entries, change.entryId] : [change.entryId],
        }));
        toast.success("已撤销该条长期记忆改动");
        reloadCurrent();
      } catch (err) {
        if (err && typeof err === "object" && "status" in err && err.status === 409) {
          setErrorMessage("记忆文件刚被更新，已重新读取晨报，请核对后再撤销。");
          reloadCurrent();
        } else {
          setErrorMessage(wb.errorLabel(err));
        }
      } finally {
        setUndoBusy(false);
      }
    },
    [effectiveReport, isHistoricalReadOnly, nodeId, reloadCurrent, undoBusy],
  );

  const renderStageEntry = (entry: MorningStageEntry) => (
    <MorningStageItem
      key={entry.decisionId}
      reportNodeId={nodeId}
      reportDate={adapted.date}
      entry={entry}
      receipt={mergedReceipts[entry.decisionId]}
      isAnnotating={openAnnotatorId === entry.decisionId}
      readOnly={isHistoricalReadOnly}
      draftValue={draftsByKey[`stage:${entry.decisionId}`] ?? ""}
      onDraftChange={(val) => setSessionDraft(reportKey, `stage:${entry.decisionId}`, val)}
      onToggleAnnotator={() => setOpenAnnotatorId((cur) => (cur === entry.decisionId ? null : entry.decisionId))}
      onCloseAnnotator={() => setOpenAnnotatorId((cur) => (cur === entry.decisionId ? null : cur))}
      onSettled={() => reloadCurrent()}
      onBeforeJump={saveScrollBeforeJump}
      onAskEntry={
        askWithDoc
          ? () => void sendAskContext(buildStageEntryAskContext(adapted.date, entry, adapted.relPath))
          : undefined
      }
      openKbDoc={openKbDoc}
      openThread={openThread}
    />
  );

  const renderStageSection = (
    tier: "p1" | "p2",
    title: string,
    hint: string,
    items: readonly MorningStageEntry[],
  ) =>
    items.length > 0 && (
      <section data-testid={`morning-section-${tier}`}>
        <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-semibold tracking-wide text-[#8a867d] dark:text-[#78746b]">
            <span
              className={cn(
                "rounded px-1.5 py-0.5 text-[11px] font-semibold",
                tier === "p1"
                  ? "bg-[#2f5d50]/[0.09] text-[#2f5d50] dark:bg-[#68b29b]/[0.13] dark:text-[#68b29b]"
                  : "bg-[#b5432a]/[0.09] text-[#b5432a] dark:bg-[#e67a63]/[0.14] dark:text-[#e67a63]",
              )}
            >
              {tier.toUpperCase()}
            </span>
            {title}
          </span>
          <span className="text-xs text-[#8a867d] dark:text-[#78746b]">{hint}</span>
        </div>
        <div className="space-y-3">{items.map(renderStageEntry)}</div>
      </section>
    );

  const leadText =
    adapted.leadSummary ||
    (adapted.isQuietDay
      ? "今早没有未收尾的夜间任务，过去 24 小时也没有新突发急事。各项目都在按既有授权稳步推进。"
      : `今早共有 ${adapted.stageEntries.length} 项待你过目与批示，其余动态已按优先级整理在右侧轻读栏。`);

  const showBatchBar = !adapted.isQuietDay && adapted.stageEntries.length > 0;
  const hasReadingContent =
    adapted.p3ReadingItems.length > 0 ||
    adapted.p4ReadingItems.length > 0 ||
    adapted.shelvedItems.length > 0 ||
    adapted.opsAlerts.length > 0 ||
    adapted.missingSources.length > 0;

  const readingStreamEl = (
    <MorningReadingStream
      reportNodeId={nodeId}
      reportDate={adapted.date}
      p3Items={adapted.p3ReadingItems}
      p4Items={adapted.p4ReadingItems}
      shelvedItems={adapted.shelvedItems}
      opsAlerts={adapted.opsAlerts}
      missingSources={adapted.missingSources}
      legacySummarySections={adapted.summarySections}
      receipts={mergedReceipts}
      readOnly={isHistoricalReadOnly}
      onSettled={() => reloadCurrent()}
      onAskReading={
        askWithDoc
          ? (item) => void sendAskContext(buildReadingAskContext(adapted.date, item, adapted.relPath))
          : undefined
      }
      openKbDoc={openKbDoc}
    />
  );

  return (
    <div
      data-testid="morning-briefing-view"
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#faf9f6] text-[#1c1b18] dark:bg-[#141412] dark:text-[#edeae3]"
    >
      <div
        ref={scrollerRef}
        onScroll={(e) => updateSession(reportKey, { scrollTop: e.currentTarget.scrollTop })}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <main className={cn("mx-auto max-w-[1220px] px-5 pt-6 min-[980px]:px-9", showBatchBar ? "pb-36" : "pb-14")}>
          <MorningMasthead
            greeting={adapted.greeting}
            shortDateTitle={adapted.shortDateTitle}
            weekdaySubtitle={adapted.weekdaySubtitle}
            date={adapted.date}
            latestDate={report.date}
            isHistoricalReadOnly={isHistoricalReadOnly}
            canReturnLatest={canReturnLatest}
            switchingDate={switchingDate}
            activeChangesCount={activeChangesCount}
            missingSourcesCount={adapted.missingSources.length}
            missingSources={adapted.missingSources}
            chatBusy={chatBusy}
            hasAskWithDoc={Boolean(askWithDoc)}
            onPrevDay={() => {
              const prev = getPreviousIsoDate(adapted.date);
              if (prev) void switchToDate(prev);
            }}
            onReturnLatest={() => void switchToDate(report.date)}
            onOpenMemoryDrawer={() => setDrawerOpen(true)}
            onJumpMissingSources={() => {
              scrollerRef.current?.querySelector("#morning-section-p5")?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
            onRefresh={reloadCurrent}
            onAskGeneral={() => void sendAskContext(buildGeneralAskContext(adapted))}
          />

          <MorningBriefingBanners
            companionMissingFallback={adapted.companionMissingFallback}
            activePendingFollowUps={activePendingFollowUps}
            errorMessage={errorMessage}
            onJumpToFollowUp={(item) => void jumpToFollowUp(item)}
            onDismissError={() => setErrorMessage("")}
          />

          <MorningLeadBand
            leadText={leadText}
            openP1Count={openP1Count}
            totalP1Count={adapted.p1Entries.length}
            openP2Count={openP2Count}
            totalP2Count={adapted.p2Entries.length}
            p3Count={adapted.p3ReadingItems.length}
            shelvedCount={adapted.shelvedItems.length}
            resolvedStageCount={resolvedStageCount}
            totalStageCount={adapted.stageEntries.length}
          />

          {adapted.isQuietDay ? (
            <MorningQuietDayView
              summarySections={adapted.summarySections}
              hasReadingContent={hasReadingContent}
              readingStream={readingStreamEl}
            />
          ) : (
            <div className="mt-7 grid grid-cols-1 items-start gap-7 min-[980px]:grid-cols-[minmax(0,1.85fr)_minmax(300px,0.95fr)] min-[980px]:gap-10">
              <div data-testid="morning-main-stage" className="min-w-0 space-y-8">
                {renderStageSection("p1", "昨晚交办与夜间交卷", "点「批一句」可直接发预测、改字或重写", adapted.p1Entries)}
                {renderStageSection("p2", "过去 24 小时新突发急事与硬截止", "仅显示新突发与临近截止", adapted.p2Entries)}
              </div>
              {readingStreamEl}
            </div>
          )}
        </main>
      </div>

      {showBatchBar && (
        <MorningGlobalBatchBar
          reportNodeId={nodeId}
          reportDate={adapted.date}
          reportVersion={effectiveReport.companion?.finalizedAt ?? null}
          entries={adapted.stageEntries}
          receipts={mergedReceipts}
          readOnly={isHistoricalReadOnly}
          onBatchSettled={() => {
            setOpenAnnotatorId(null);
            reloadCurrent();
          }}
        />
      )}

      <MorningMemoryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        changes={adapted.changes}
        revertedEntryIds={revertedEntries}
        busy={undoBusy}
        readOnly={isHistoricalReadOnly}
        onUndo={(ch) => void handleUndoMemoryChange(ch)}
        openKbDoc={openKbDoc}
      />
    </div>
  );
}
