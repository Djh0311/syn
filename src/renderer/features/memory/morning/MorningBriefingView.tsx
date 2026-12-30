import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, ChevronDown, ChevronUp, FileText, MessageSquare, Sparkles } from "lucide-react";
import { toast } from "sonner";
import type {
  KbDoc,
  MorningDecisionReceipt,
  MorningMemoryChange,
  MorningReport,
  OverviewMorningDecisionItem,
} from "../../../../shared/protocol";
import {
  getMorningSessionSnapshot,
  mergeDecisionReceipts,
  useMorningSessionStore,
} from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import { AlertBanner } from "../../../ui/AlertBanner";
import { Btn, Card, Dot, SearchInput, Seg, Tag, cn, formatTime, useUiPersistedState } from "../../../ui";
import {
  CHANGE_CATEGORY_LABELS,
  COMPANION_HIGHLIGHT_SECTION_LABELS,
  MORNING_VIEW_ORDER,
  adaptMorningReport,
  buildGeneralAskContext,
  buildProjectAskContext,
  resolveAskContextByKey,
  type AdaptedMorningReport,
  type MorningAskContext,
  type MorningPendingFollowUpItem,
  type MorningViewId,
} from "./morningAdapter";
import { MorningDecisionCard } from "./MorningDecisionCard";
import {
  MorningChangeRow,
  MorningFeaturedSection,
  MorningLegacyDecisionsCard,
  MorningSourcesCoverageCard,
  buildDecisionContext,
} from "./MorningFeaturedSection";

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

type ActionReceipt = { text: string; auditId: string; undoable?: boolean; decisionId?: string };
type ChangeFilterKey = "all" | "whoami" | "ideas" | "projects";

const isMorningViewId = (v: unknown): v is MorningViewId =>
  typeof v === "string" && (MORNING_VIEW_ORDER as readonly string[]).includes(v);

const isChangeFilterKey = (v: unknown): v is ChangeFilterKey =>
  v === "all" || v === "whoami" || v === "ideas" || v === "projects";

function matchChangeFilter(change: MorningMemoryChange, key: ChangeFilterKey): boolean {
  if (key === "all") return true;
  if (key === "whoami") return change.category === "whoami";
  if (key === "ideas") return change.category === "idea";
  return change.category === "key_decision" || change.category === "workflow" || change.category === "lesson";
}

export function stripBriefMarkdown(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)、])\s+/, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/\*\*\s*([\s\S]*?)\s*\*\*/g, "$1")
    .replace(/__\s*([\s\S]*?)\s*__/g, "$1")
    .replace(/~~\s*([\s\S]*?)\s*~~/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/(?:^|\s)\*([^*\n]+)\*(?=\s|$)/g, " $1")
    .replace(/\*{2,}/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMorningLeadParagraph(
  adapted: Pick<AdaptedMorningReport, "markdownContent" | "summaryLines" | "highlights">,
  stripBriefMarkdown: (raw: string) => string,
): string {
  const shorten = (text: string) => {
    const chars = Array.from(text);
    return chars.length > 180 ? chars.slice(0, 179).join("") + "…" : text;
  };
  for (const source of [adapted.markdownContent, adapted.summaryLines.join("\n"), adapted.highlights[0]?.text]) {
    if (!source?.trim()) continue;
    const lines = source.trim().split(/\r?\n/).map((line) => line.trim());
    const frontmatterEnd = lines[0] === "---" ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)$/.test(line)) : -1;
    let section = "";
    let firstBody = "";
    let fence = "";
    for (const line of lines.slice(frontmatterEnd + 1)) {
      if (fence) {
        if (line.startsWith(fence)) fence = "";
        continue;
      }
      fence = /^(`{3,}|~{3,})/.exec(line)?.[0] ?? "";
      if (fence || !line || /^(?:>|[-*_]{3,}$|\||<!--)/.test(line)) continue;
      if (/^##(?:\s|$)/.test(line)) section = line;
      if (/^#{1,6}(?:\s|$)/.test(line)) continue;
      if (!section && /^(?:日期|时间|来源|版本|更新|生成时间|覆盖窗口|模式说明)\s*[:：]/.test(line)) continue;
      const text = stripBriefMarkdown(line);
      if (!text) continue;
      if (!section || section.includes("今日真需出面")) return shorten(text);
      firstBody ||= text;
    }
    if (firstBody) return shorten(firstBody);
  }
  return "";
}

/** Recovers untruncated diff line text when backend summary was sliced, and strips inline Markdown. */
export function resolveChangeDisplayText(change: MorningMemoryChange): string {
  const sourceLines = change.afterLines.length > 0 ? change.afterLines : change.beforeLines;
  const joinedLines = sourceLines.join(" ").replace(/^\s*[-*+]\s+/, "").trim();
  const rawSummary = (change.summary ?? "").trim();
  const fullRaw =
    joinedLines.length > rawSummary.length && rawSummary.length > 0 && joinedLines.startsWith(rawSummary)
      ? joinedLines
      : rawSummary || joinedLines;
  return stripBriefMarkdown(fullRaw);
}

export function MorningBriefingView({
  nodeId,
  report,
  reload,
  openMemory: _openMemory,
  openKbDoc,
  openThread,
  askWithDoc,
}: MorningBriefingViewProps) {
  const [overrideReport, setOverrideReport] = useState<{
    nodeId: string;
    date: string;
    report: MorningReport;
  } | null>(null);
  const [rightPaneCollapsed, setRightPaneCollapsed] = useState(false);
  const [switchingDate, setSwitchingDate] = useState(false);
  const [pendingFollowUpsExpanded, setPendingFollowUpsExpanded] = useState(false);
  const [focusDecisionRequest, setFocusDecisionRequest] = useState<{
    decisionId: string;
    seq: number;
  } | null>(null);

  const effectiveReport = overrideReport && overrideReport.nodeId === nodeId ? overrideReport.report : report;
  const adapted = useMemo(() => adaptMorningReport(effectiveReport), [effectiveReport]);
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
          console.warn("[MorningBriefingView] 刷新历史日期晨报失败:", targetDate, err);
        });
    }
    reload();
  }, [nodeId, overrideReport, reload]);
  const reportKey = `${nodeId}:${adapted.date}`;
  const sessionSnapshot = useMorningSessionStore((s) => s.sessionsByReportKey[reportKey]);
  const receiptOverrides = useMorningSessionStore((s) => s.receiptOverridesByReportKey[reportKey] ?? EMPTY_RECEIPTS);
  const updateSession = useMorningSessionStore((s) => s.updateSession);
  const setSessionDraft = useMorningSessionStore((s) => s.setDraft);
  const pruneStaleReceiptOverrides = useMorningSessionStore((s) => s.pruneStaleReceiptOverrides);

  const [view, setView] = useUiPersistedState<MorningViewId>("syn-ui:morning-view", "overview", isMorningViewId);
  const [detailsOpen, setDetailsOpen] = useUiPersistedState<boolean>(
    "syn-ui:morning-details-open",
    false,
    (v): v is boolean => typeof v === "boolean",
  );
  const [changeFilter, setChangeFilter] = useUiPersistedState<ChangeFilterKey>(
    "syn-ui:morning-change-filter",
    "all",
    isChangeFilterKey,
  );
  const [changeQuery, setChangeQuery] = useState("");
  const selectedProjectId = sessionSnapshot?.selectedProjectId ?? "";
  const setSelectedProjectId = useCallback(
    (id: string) => updateSession(reportKey, { selectedProjectId: id }),
    [reportKey, updateSession],
  );
  const [selectedAskState, setSelectedAskState] = useState<{
    report: MorningReport;
    context: MorningAskContext;
  } | null>(null);
  const inlineDecisionId = sessionSnapshot?.inlineDecisionId ?? "";
  const setInlineDecisionId = useCallback(
    (id: string) => updateSession(reportKey, { inlineDecisionId: id }),
    [reportKey, updateSession],
  );
  const draftsByKey = sessionSnapshot?.draftsByKey ?? EMPTY_DRAFTS;
  const decisionDraft = draftsByKey["overview-inline"] ?? "";
  const setDecisionDraft = useCallback(
    (val: string) => setSessionDraft(reportKey, "overview-inline", val),
    [reportKey, setSessionDraft],
  );
  useEffect(() => {
    pruneStaleReceiptOverrides(reportKey, adapted.decisionReceipts);
  }, [adapted.decisionReceipts, pruneStaleReceiptOverrides, reportKey]);

  const mergedReceipts = useMemo(
    () => mergeDecisionReceipts(adapted.decisionReceipts, receiptOverrides),
    [adapted.decisionReceipts, receiptOverrides],
  );

  const activePendingFollowUps = useMemo(() => {
    const byId = new Map(adapted.pendingFollowUps.map((item) => [item.decisionId, item]));
    for (const [id, rec] of Object.entries(mergedReceipts)) {
      if (rec.followUp?.phase === "awaiting_confirmation") {
        const matchedCard = adapted.featuredDecisions.find((d) => d.decisionId === id);
        const resolvedTitle = matchedCard?.title ?? rec.subQuestionClause ?? rec.sourceText ?? rec.decisionText;
        if (!byId.has(id)) {
          byId.set(id, {
            decisionId: id,
            reportDate: adapted.date,
            projectName: rec.projectName ?? matchedCard?.locator.projectName,
            title: resolvedTitle,
            followUp: rec.followUp,
          });
        } else {
          const prev = byId.get(id)!;
          byId.set(id, { ...prev, title: prev.title || resolvedTitle, followUp: rec.followUp });
        }
      } else if (byId.has(id) && rec.followUp) {
        byId.delete(id);
      }
    }
    return [...byId.values()];
  }, [adapted.date, adapted.featuredDecisions, adapted.pendingFollowUps, mergedReceipts]);

  const jumpToFollowUpCard = useCallback(
    async (item: MorningPendingFollowUpItem) => {
      if (view !== "overview") setView("overview");
      if (item.reportDate && item.reportDate !== adapted.date) {
        if (item.reportDate === report.date) {
          setOverrideReport(null);
        } else {
          setSwitchingDate(true);
          try {
            const targetReport = await wb.getMorningReport(nodeId, { date: item.reportDate });
            setOverrideReport({ nodeId, date: item.reportDate, report: targetReport });
          } catch (e) {
            toast.error(wb.errorLabel(e));
            setSwitchingDate(false);
            return;
          } finally {
            setSwitchingDate(false);
          }
        }
      }
      setFocusDecisionRequest((prev) => ({ decisionId: item.decisionId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [adapted.date, nodeId, report.date, setView, view],
  );

  useEffect(() => {
    if (!focusDecisionRequest || view !== "overview") return;
    const { decisionId } = focusDecisionRequest;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(decisionId)
      : decisionId.replace(/"/g, '\\"');
    const scrollTarget = () => {
      const container = overviewScrollRef.current;
      const target = container?.querySelector<HTMLElement>(`[data-decision-id="${escaped}"]`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        return true;
      }
      return false;
    };
    const raf1 = window.requestAnimationFrame(() => {
      if (!scrollTarget()) {
        window.requestAnimationFrame(() => {
          scrollTarget();
        });
      }
    });
    return () => window.cancelAnimationFrame(raf1);
  }, [adapted.date, focusDecisionRequest, view]);

  const overviewScrollRef = useRef<HTMLDivElement>(null);
  const overviewGridRef = useRef<HTMLDivElement>(null);
  const getOverviewScroller = useCallback(() => {
    const grid = overviewGridRef.current;
    return grid && grid.scrollHeight > grid.clientHeight ? grid : overviewScrollRef.current;
  }, []);
  const projectsScrollRef = useRef<HTMLDivElement>(null);
  const intelScrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const snap = getMorningSessionSnapshot(reportKey);
    const overview = getOverviewScroller();
    if (view === "overview" && overview) {
      overview.scrollTop = snap.scrollTop;
    } else if (view === "projects" && projectsScrollRef.current) {
      projectsScrollRef.current.scrollTop = snap.projectScrollTop ?? 0;
    } else if (view === "intel" && intelScrollRef.current) {
      intelScrollRef.current.scrollTop = snap.intelScrollTop ?? 0;
    }
  }, [getOverviewScroller, reportKey, view]);

  const saveBeforeJump = useCallback(() => {
    const patch: { scrollTop?: number; projectScrollTop?: number; intelScrollTop?: number } = {};
    const overview = getOverviewScroller();
    if (overview) patch.scrollTop = overview.scrollTop;
    if (projectsScrollRef.current) patch.projectScrollTop = projectsScrollRef.current.scrollTop;
    if (intelScrollRef.current) patch.intelScrollTop = intelScrollRef.current.scrollTop;
    if (Object.keys(patch).length > 0) updateSession(reportKey, patch);
  }, [getOverviewScroller, reportKey, updateSession]);
  const [appliedState, setAppliedState] = useState<{ report: MorningReport; decisions: string[]; entries: string[] }>({
    report: effectiveReport,
    decisions: [],
    entries: [],
  });
  const [busy, setBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<ActionReceipt>();

  const appliedDecisions = appliedState.report === effectiveReport ? appliedState.decisions : [];
  const revertedEntries = appliedState.report === effectiveReport ? appliedState.entries : [];
  const visibleDecisions = useMemo(
    () => adapted.overviewDecisions.filter((i) => !appliedDecisions.includes(i.decisionId)),
    [adapted.overviewDecisions, appliedDecisions],
  );
  const activeChangesCount = useMemo(
    () => adapted.changes.filter((c) => !c.reverted && !revertedEntries.includes(c.entryId)).length,
    [adapted.changes, revertedEntries],
  );
  const activeProject = adapted.projects.find((p) => p.id === selectedProjectId) ?? adapted.projects[0] ?? null;

  const filteredChanges = useMemo(() => {
    const q = changeQuery.trim().toLowerCase();
    return adapted.changes.filter((c) => {
      if (!matchChangeFilter(c, changeFilter)) return false;
      if (!q) return true;
      return (
        c.summary.toLowerCase().includes(q) ||
        resolveChangeDisplayText(c).toLowerCase().includes(q) ||
        c.relPath.toLowerCase().includes(q) ||
        (c.section ?? "").toLowerCase().includes(q)
      );
    });
  }, [adapted.changes, changeFilter, changeQuery]);

  const filterCounts = useMemo(
    () => ({
      all: adapted.changes.length,
      whoami: adapted.changes.filter((c) => matchChangeFilter(c, "whoami")).length,
      ideas: adapted.changes.filter((c) => matchChangeFilter(c, "ideas")).length,
      projects: adapted.changes.filter((c) => matchChangeFilter(c, "projects")).length,
    }),
    [adapted.changes],
  );

  useEffect(() => {
    const onMorningSync = () => reloadCurrent();
    window.addEventListener("syn:morning-sync", onMorningSync);
    return () => window.removeEventListener("syn:morning-sync", onMorningSync);
  }, [reloadCurrent]);

  const runMutation = useCallback(
    async (task: () => Promise<void>) => {
      setBusy(true);
      setError("");
      try {
        await task();
        reloadCurrent();
      } catch (e) {
        if (e && typeof e === "object" && "status" in e && e.status === 409) {
          setError("文件或事项刚被改过，已重新读取报告，请核对后再操作。");
          reloadCurrent();
        } else {
          setError(wb.errorLabel(e));
        }
      } finally {
        setBusy(false);
      }
    },
    [reloadCurrent],
  );

  const submitDecision = useCallback(
    (item: OverviewMorningDecisionItem, rawDecision: string) => {
      const trimmed = rawDecision.trim();
      if (!trimmed || busy) return;
      return runMutation(async () => {
        const result = await wb.decideMorningItem(nodeId, {
          source: "overview_md",
          decisionId: item.decisionId,
          decision: trimmed,
          expectedFileHash: item.currentFileHash,
        });
        if (result.kbSync?.status === "failed") {
          setError(`未写入远端知识主本（本机没有改动）：${result.kbSync.detail}`);
          return;
        }
        const isDeferred = result.decisionReceipt?.status === "deferred";
        if (!isDeferred) {
          setAppliedState((prev) => ({
            report: effectiveReport,
            decisions: prev.report === effectiveReport ? [...prev.decisions, item.decisionId] : [item.decisionId],
            entries: prev.report === effectiveReport ? prev.entries : [],
          }));
          setInlineDecisionId("");
        }
        setDecisionDraft("");
        const deferredVerbatim = result.decisionReceipt?.userVerbatim ?? trimmed;
        const targetNote = isDeferred
          ? `已记最新进展：${deferredVerbatim}`
          : result.writtenTo
            ? `已记下你的决定，写入 ${result.writtenTo}`
            : "已记下你的决定";
        const fallbackNote = !isDeferred && result.fallbackReason ? `（${result.fallbackReason}）` : "";
        setReceipt({ text: targetNote + fallbackNote, auditId: result.auditId, undoable: !isDeferred, decisionId: item.decisionId });
        if (result.kbSync?.status === "pending") setError("远端知识主本写入结果核对中，连上后将自动确认");
      });
    },
    [busy, effectiveReport, nodeId, runMutation],
  );

  const undoChange = useCallback(
    (change: MorningMemoryChange) => {
      if (busy) return;
      void runMutation(async () => {
        const result = await wb.undoMorningChange(nodeId, {
          entryId: change.entryId,
          date: effectiveReport.date,
          expectedFileHash: change.currentFileHash,
        });
        if (result.kbSync?.status === "failed") {
          setError(`未写入远端知识主本（本机没有改动）：${result.kbSync.detail}`);
          return;
        }
        setAppliedState((prev) => ({
          report: effectiveReport,
          decisions: prev.report === effectiveReport ? prev.decisions : [],
          entries: prev.report === effectiveReport ? [...prev.entries, change.entryId] : [change.entryId],
        }));
        setReceipt({ text: "这一条已撤销", auditId: result.auditId });
        if (result.kbSync?.status === "pending") setError("远端知识主本写入结果核对中，连上后将自动确认");
      });
    },
    [busy, effectiveReport, nodeId, runMutation],
  );

  const undoReceipt = useCallback(() => {
    if (!receipt || busy) return;
    const current = receipt;
    void runMutation(async () => {
      await wb.undoAudit(nodeId, current.auditId);
      if (current.decisionId) {
        setAppliedState((prev) => ({
          report: effectiveReport,
          decisions: prev.report === effectiveReport ? prev.decisions.filter((id) => id !== current.decisionId) : [],
          entries: prev.report === effectiveReport ? prev.entries : [],
        }));
      }
      setReceipt({ ...current, text: "已撤销刚才的决定", undoable: false });
    });
  }, [busy, effectiveReport, nodeId, receipt, runMutation]);

  const sendToChat = useCallback(
    async (title: string, relPath: string, content: string) => {
      if (!askWithDoc || chatBusy) return;
      setChatBusy(true);
      try {
        await askWithDoc(nodeId, {
          relPath,
          title,
          shelf: "晨报",
          updatedAt: new Date().toISOString(),
          sizeBytes: content.length,
          content,
        });
      } catch (e) {
        toast.error(wb.errorLabel(e));
      } finally {
        setChatBusy(false);
      }
    },
    [askWithDoc, chatBusy, nodeId],
  );

  const isChangeReverted = (c: MorningMemoryChange) => c.reverted || revertedEntries.includes(c.entryId);
  const restoredContext = useMemo(
    () => resolveAskContextByKey(adapted, sessionSnapshot?.selectedContextKey ?? null),
    [adapted, sessionSnapshot?.selectedContextKey],
  );
  const selectedContext = (selectedAskState?.report === effectiveReport ? selectedAskState.context : null) ?? restoredContext;
  const setSelectedContext = useCallback(
    (ctx: MorningAskContext | null) => {
      setSelectedAskState(ctx ? { report: effectiveReport, context: ctx } : null);
      updateSession(reportKey, { selectedContextKey: ctx?.key ?? null });
    },
    [effectiveReport, reportKey, updateSession],
  );
  const activeAskContext = useMemo(() => {
    if (view === "projects" && activeProject) return buildProjectAskContext(adapted, activeProject);
    if (selectedContext) return selectedContext;
    return buildGeneralAskContext(adapted);
  }, [activeProject, adapted, selectedContext, view]);
  const askWithContext = useCallback(
    (ctx: MorningAskContext) => {
      void sendToChat(ctx.title, ctx.relPath, ctx.content);
    },
    [sendToChat],
  );

  const opening = useMemo(() => extractMorningLeadParagraph(adapted, stripBriefMarkdown), [adapted]);
  const isCompanion = adapted.decisionSourceMode === "companion";
  const decisionCount = isCompanion ? adapted.featuredDecisions.length : visibleDecisions.length;
  const featured = isCompanion ? "精选" : "";
  const leadParagraph = opening || (adapted.decisionSourceMode === "markdown_only"
    ? activeChangesCount > 0
      ? `已读取 ${adapted.date} 晨报原稿，长期记忆共有 ${activeChangesCount} 处变动。`
      : `已读取 ${adapted.date} 晨报原稿定稿。`
    : decisionCount > 0
      ? `今早有 ${decisionCount} 项${featured}待你拍板，长期记忆变动 ${activeChangesCount} 处。`
      : activeChangesCount > 0
        ? `今早没有${featured}待拍板事项，长期记忆共有 ${activeChangesCount} 处变动可供核对。`
        : `今早一切平稳，没有${featured}待拍板事项，长期记忆也没有变动。`);
  const rightPaneToggle = (
    <Btn
      size="xs"
      variant="outline"
      data-testid="morning-right-pane-toggle"
      aria-expanded={!rightPaneCollapsed}
      onClick={() => setRightPaneCollapsed((collapsed) => !collapsed)}
    >
      {rightPaneCollapsed ? `展开记忆变动 (${activeChangesCount})` : "收起"}
    </Btn>
  );

  return (
    <div data-testid="morning-briefing-view" className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Clean Top Sub-view Switcher (今日总览 | 项目 | 情报) */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-lg hairline bg-card text-foreground shadow-2xs">
            <Sparkles className="size-3.5" />
          </span>
          <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-foreground">
            {adapted.greeting}，今日晨报
          </h2>
          <time className="num text-xs text-muted-foreground">{adapted.date}</time>
          {overrideReport && overrideReport.nodeId === nodeId && overrideReport.date !== report.date && (
            <Btn
              size="xs"
              variant="outline"
              data-testid="morning-return-latest-date"
              onClick={() => setOverrideReport(null)}
            >
              返回最新 ({report.date})
            </Btn>
          )}
          <Seg
            value={view}
            onChange={setView}
            options={[
              { v: "overview", l: "今日总览" },
              { v: "projects", l: `项目${adapted.projects.length ? ` (${adapted.projects.length})` : ""}` },
              { v: "intel", l: "情报" },
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span
            data-testid="morning-delivery-pill"
            className="inline-flex items-center gap-1.5 rounded-full hairline bg-card px-2.5 py-0.5 text-[11px] text-foreground"
          >
            <Dot c="bg-ok" />
            <span>优先推送 Syn · 同步飞书</span>
          </span>
          {adapted.observedAt && <span className="num text-[11px] text-muted-foreground">观测于 {formatTime(adapted.observedAt)}</span>}
          {askWithDoc && (
            <Btn
              size="xs"
              variant="outline"
              loading={chatBusy}
              data-testid="morning-ask-ai-btn"
              onClick={() => askWithContext(activeAskContext)}
            >
              {!chatBusy && <MessageSquare className="size-3" aria-hidden />}
              {activeAskContext.key === "general" ? "就今日晨报问 AI" : `就「${activeAskContext.label}」问 AI`}
            </Btn>
          )}
        </div>
      </header>

      {(activePendingFollowUps.length > 0 || adapted.legacyLedgerCount > 0 || error || receipt) && (
        <div className="shrink-0 space-y-2 px-5 pt-2.5">
          {activePendingFollowUps.length > 0 && (
            <div
              data-testid="morning-pending-followups-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/35 bg-warn/10 px-3.5 py-2 text-xs text-foreground"
            >
              <span className="font-medium text-warn">
                有 {activePendingFollowUps.length} 项拍板存在「开工前待确认」问题，确认后即刻放行继续：
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {(pendingFollowUpsExpanded ? activePendingFollowUps : activePendingFollowUps.slice(0, 4)).map((item) => {
                  const displayTitle = item.title || item.decisionId;
                  const dateSuffix = item.reportDate && item.reportDate !== adapted.date ? ` (${item.reportDate})` : "";
                  return (
                    <button
                      key={item.decisionId}
                      type="button"
                      disabled={switchingDate}
                      data-testid="morning-pending-followup-jump"
                      onClick={() => void jumpToFollowUpCard(item)}
                      className="max-w-[220px] truncate rounded-md hairline bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-60"
                      title={`${displayTitle}${dateSuffix}`}
                    >
                      {item.projectName ? `${item.projectName} · ` : ""}
                      {displayTitle}
                      {dateSuffix}
                    </button>
                  );
                })}
                {activePendingFollowUps.length > 4 && (
                  <button
                    type="button"
                    data-testid="morning-pending-followups-toggle"
                    onClick={() => setPendingFollowUpsExpanded((prev) => !prev)}
                    className="rounded-md hairline bg-card px-2 py-0.5 text-[11px] font-medium text-warn transition-colors hover:bg-accent"
                  >
                    {pendingFollowUpsExpanded ? "收起" : `展开其余 ${activePendingFollowUps.length - 4} 项`}
                  </button>
                )}
              </div>
            </div>
          )}
          {adapted.legacyLedgerCount > 0 && (
            <AlertBanner variant="warning" compact data-testid="legacy-ledger-decisions-ignored">
              已忽略 {adapted.legacyLedgerCount} 条旧版节点台账条目；旧版节点台账条目已不再作为依据。
            </AlertBanner>
          )}
          {error && (
            <AlertBanner variant="warning" role="alert" onDismiss={() => setError("")}>
              {error}
            </AlertBanner>
          )}
          {receipt && (
            <div
              role="status"
              data-testid="morning-briefing-receipt"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl hairline bg-card px-3.5 py-2 text-xs text-foreground"
            >
              <span title={`记录编号 ${receipt.auditId}`}>{receipt.text}（可在「历史与撤销」里查看）</span>
              {receipt.undoable && (
                <Btn size="xs" variant="outline" loading={busy} onClick={undoReceipt}>
                  撤销
                </Btn>
              )}
            </div>
          )}
        </div>
      )}

      {/* VIEW 1: 今日总览 (42% / 58% when changes exist; widen main content when 0 changes) */}
      {view === "overview" && (
        <div
          data-testid="morning-view-overview"
          ref={overviewGridRef}
          onScroll={(e) => updateSession(reportKey, { scrollTop: e.currentTarget.scrollTop })}
          className={cn(
            "grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-y-auto [overflow-wrap:anywhere] lg:overflow-hidden",
            rightPaneCollapsed ? "lg:grid-cols-1" : adapted.changes.length === 0
              ? "lg:grid-cols-[minmax(0,1fr)_280px]"
              : "lg:grid-cols-[minmax(0,69fr)_minmax(280px,31fr)]",
          )}
        >
          {/* On narrow screens both panes scroll together in the grid. */}
          <div
            ref={overviewScrollRef}
            onScroll={(e) => updateSession(reportKey, { scrollTop: e.currentTarget.scrollTop })}
            data-testid="morning-overview-left"
            className={cn(
              "min-w-0 space-y-3.5 px-5 py-4 lg:min-h-0 lg:overflow-y-auto",
              "[&_article_span.inline-flex]:max-w-full [&_article_span.inline-flex]:whitespace-normal",
              !rightPaneCollapsed && "border-b lg:border-b-0 lg:border-r",
            )}
          >
            <Card className="space-y-3.5 rounded-2xl hairline p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="num text-xs text-muted-foreground">{adapted.dateDisplay}</div>
                  <h3 className="mt-1 text-[16px] font-semibold leading-snug tracking-tight text-foreground">
                    <span>长期记忆变动 {activeChangesCount} 处</span>
                    <span className="mx-1.5 text-muted-foreground">·</span>
                    {adapted.decisionSourceMode === "companion" ? (
                      adapted.featuredDecisions.length > 0 ? (
                        <span className="text-warn">精选待拍板 {adapted.featuredDecisions.length} 项</span>
                      ) : (
                        <span className="text-ok">精选待拍板已清零</span>
                      )
                    ) : adapted.decisionSourceMode === "markdown_only" ? (
                      <span className="text-ok">原稿定稿 {adapted.summarySections.length} 节</span>
                    ) : visibleDecisions.length > 0 ? (
                      <span className="text-warn">待拍板 {visibleDecisions.length} 项</span>
                    ) : (
                      <span className="text-ok">待拍板已清零</span>
                    )}
                  </h3>
                </div>
                {rightPaneCollapsed && rightPaneToggle}
                {adapted.hasDetails && (
                  <Btn
                    size="xs"
                    variant="outline"
                    data-testid="morning-briefing-toggle-details"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen((o) => !o)}
                  >
                    {detailsOpen ? (
                      <>
                        <ChevronUp className="size-3" aria-hidden />
                        收起明细
                      </>
                    ) : (
                      <>
                        <ChevronDown className="size-3" aria-hidden />
                        看明细
                      </>
                    )}
                  </Btn>
                )}
              </div>

              <p className="text-[13px] leading-6 text-foreground/95">{leadParagraph}</p>

              {detailsOpen && (
                <div data-testid="morning-briefing-details" className="space-y-1.5 border-t pt-3 text-xs">
                  <div className="text-[11px] font-medium text-muted-foreground">晨报原文摘要</div>
                  {adapted.summaryLines.length > 0 ? (
                    adapted.summaryLines.map((line, i) => (
                      <p key={i} className="leading-5 text-foreground/90">
                        {stripBriefMarkdown(line)}
                      </p>
                    ))
                  ) : (
                    <p className="text-muted-foreground">暂无更多原文摘要。</p>
                  )}
                </div>
              )}

              {adapted.decisionSourceMode === "legacy_overview" && (
                <div className="space-y-2 border-t pt-3">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>今早摘要重点</span>
                    {adapted.highlights.length > 0 && (
                      <button type="button" onClick={() => setView("intel")} className="hover:text-foreground hover:underline">
                        全部 {adapted.highlights.length} 条 ›
                      </button>
                    )}
                  </div>
                  {adapted.highlights.length > 0 ? (
                    <ol className="space-y-1.5">
                      {adapted.highlights.slice(0, 4).map((hl) => (
                        <li
                          key={hl.index}
                          className="flex items-start gap-2.5 rounded-xl hairline bg-secondary/45 px-3 py-2 text-xs leading-5 text-foreground/95"
                        >
                          <span className="num mt-0.5 shrink-0 rounded bg-card px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                            {String(hl.index).padStart(2, "0")}
                          </span>
                          <div className="min-w-0 flex-1">
                            {hl.section && <span className="mr-1.5 text-[10.5px] font-medium text-muted-foreground">[{hl.section}]</span>}
                            <span>{stripBriefMarkdown(hl.text)}</span>
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <div className="rounded-xl hairline bg-secondary/35 px-3.5 py-2.5 text-xs text-muted-foreground">
                      今日晨报暂无额外文字要点，可查看右侧变动记录。
                    </div>
                  )}
                </div>
              )}
            </Card>

            {adapted.decisionSourceMode === "legacy_overview" ? (
              <MorningLegacyDecisionsCard
                visibleDecisions={visibleDecisions}
                inlineDecisionId={inlineDecisionId}
                decisionDraft={decisionDraft}
                busy={busy}
                openKbDoc={openKbDoc}
                stripBriefMarkdown={stripBriefMarkdown}
                onStartInline={(id) => {
                  setInlineDecisionId(id);
                  setDecisionDraft("");
                }}
                onChangeDraft={setDecisionDraft}
                onCancelInline={() => setInlineDecisionId("")}
                onSubmitDecision={submitDecision}
              />
            ) : (
              <MorningFeaturedSection key={reportKey}
                reportNodeId={nodeId}
                adapted={adapted}
                receiptsByDecisionId={mergedReceipts}
                draftsByKey={draftsByKey}
                onDraftChange={(k, v) => setSessionDraft(reportKey, k, v)}
                onDecisionSettled={() => reloadCurrent()}
                onBeforeJump={saveBeforeJump}
                selectedContextKey={selectedContext?.key ?? null}
                onSelectContext={setSelectedContext}
                onAskContext={askWithDoc ? askWithContext : undefined}
                openKbDoc={openKbDoc}
                openThread={openThread}
                stripBriefMarkdown={stripBriefMarkdown}
                chatBusy={chatBusy}
                focusDecisionRequest={focusDecisionRequest}
              />
            )}
          </div>

          {/* Right Pane: Pinned Filter/Search Header + Independent Scroll List */}
          {!rightPaneCollapsed && (
            <div data-testid="morning-overview-right" className="flex min-w-0 flex-col lg:min-h-0 lg:overflow-y-auto">
              <div className="shrink-0 space-y-2.5 border-b px-3 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">
                    昨晚长期记忆变动（{activeChangesCount} 处）
                  </h3>
                  {rightPaneToggle}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
                  {activeChangesCount > 0 && <span>可逐条撤销</span>}
                  {adapted.changes.length > 0 && (
                    <Btn size="xs" variant="ghost" onClick={() => setView("projects")}>
                      按项目查看 ›
                    </Btn>
                  )}
                </div>
                {adapted.changes.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Seg
                      className="w-full flex-wrap [&>button]:flex-1 [&>button]:basis-1/2"
                      value={changeFilter}
                      onChange={setChangeFilter}
                      options={[
                        { v: "all", l: `全部 (${filterCounts.all})` },
                        { v: "whoami", l: `我是谁 (${filterCounts.whoami})` },
                        { v: "ideas", l: `我的想法 (${filterCounts.ideas})` },
                        { v: "projects", l: `项目卡 (${filterCounts.projects})` },
                      ]}
                    />
                    <SearchInput
                      size="xs"
                      value={changeQuery}
                      onChange={setChangeQuery}
                      placeholder="搜索变动内容或文件名…"
                      aria-label="搜索昨晚记忆变动"
                      className="w-full"
                    />
                  </div>
                )}
              </div>
              <div className="flex-1 space-y-2.5 px-3 py-4 lg:min-h-32 lg:overflow-y-auto">
                {filteredChanges.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {adapted.changes.length === 0 ? "昨晚长期记忆没有变动。" : "没有匹配的记忆变动记录。"}
                  </p>
                ) : (
                  filteredChanges.map((ch) => (
                    <MorningChangeRow
                      key={ch.entryId}
                      change={ch}
                      reverted={isChangeReverted(ch)}
                      busy={busy}
                      onUndo={undoChange}
                      onOpenDoc={openKbDoc}
                      displaySummary={resolveChangeDisplayText(ch)}
                    />
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: 项目 (Independent Dual Column Scroll) */}
      {view === "projects" && (
        <section data-testid="morning-view-projects" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {adapted.projects.length === 0 ? (
            <div className="m-auto px-6 py-12 text-center">
              <BookOpen className="mx-auto size-6 text-muted-foreground" aria-hidden />
              <h4 className="mt-2 text-sm font-medium text-foreground">今天没有项目或知识库文档变动</h4>
              <p className="mt-1 text-xs text-muted-foreground">昨晚沉淀未触发项目卡或记忆文件修改。</p>
            </div>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[28fr_72fr]">
              <aside className="min-h-0 space-y-2 overflow-y-auto border-b bg-background p-4 lg:border-b-0 lg:border-r">
                {adapted.projects.map((proj) => {
                  const projPending = proj.decisions.filter((d) => !appliedDecisions.includes(d.decisionId)).length;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      data-testid="morning-project-item"
                      onClick={() => setSelectedProjectId(proj.id)}
                      className={cn(
                        "w-full rounded-xl p-3 text-left transition-colors",
                        activeProject?.id === proj.id
                          ? "hairline bg-card text-foreground shadow-2xs"
                          : "bg-secondary/40 text-muted-foreground hover:bg-secondary/75 hover:text-foreground",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-foreground">{proj.name}</span>
                        <span className="num text-[10.5px] text-muted-foreground">{proj.changes.length} 改动</span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {proj.featuredDecisions.length > 0 && (
                          <Tag className="bg-warn/12 text-warn">精选 {proj.featuredDecisions.length}</Tag>
                        )}
                        {projPending > 0 && <Tag className="bg-warn/12 text-warn">待拍板 {projPending}</Tag>}
                        {proj.companionHighlights.length > 0 && (
                          <Tag className="bg-secondary text-foreground">重点 {proj.companionHighlights.length}</Tag>
                        )}
                        {proj.categories.slice(0, 2).map((cat) => (
                          <Tag key={cat}>{CHANGE_CATEGORY_LABELS[cat]}</Tag>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </aside>
              <div
                ref={projectsScrollRef}
                onScroll={(e) => updateSession(reportKey, { projectScrollTop: e.currentTarget.scrollTop })}
                className="min-h-0 overflow-y-auto p-5"
              >
                {activeProject && (
                  <Card className="mx-auto flex max-w-[820px] flex-col gap-4 rounded-2xl hairline p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3.5">
                      <div>
                        <h4 className="text-base font-semibold text-foreground">{activeProject.name}</h4>
                        {activeProject.relPath && <p className="mt-0.5 text-xs text-muted-foreground">{activeProject.relPath}</p>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {askWithDoc && (
                          <Btn
                            size="xs"
                            variant="outline"
                            disabled={chatBusy}
                            data-testid="morning-project-ask-ai"
                            onClick={() => askWithContext(buildProjectAskContext(adapted, activeProject))}
                          >
                            <MessageSquare className="size-3" aria-hidden />
                            就该项目问 AI
                          </Btn>
                        )}
                        {openKbDoc && activeProject.relPath && (
                          <Btn size="xs" variant="outline" onClick={() => openKbDoc(activeProject.relPath!)}>
                            <FileText className="size-3" aria-hidden />
                            在知识库打开
                          </Btn>
                        )}
                      </div>
                    </div>
                    {activeProject.featuredDecisions.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-medium text-warn">今日精选待拍板</div>
                        {activeProject.featuredDecisions.map((fd) => {
                          const ctx = buildDecisionContext(adapted, fd);
                          const draftKey = `decision:${fd.decisionId}`;
                          return (
                            <MorningDecisionCard
                              key={fd.decisionId}
                              reportNodeId={nodeId}
                              reportDate={adapted.date}
                              decision={fd}
                              receipt={mergedReceipts[fd.decisionId]}
                              selected={selectedContext?.key === ctx.key}
                              onSelect={() =>
                                setSelectedContext(selectedContext?.key === ctx.key ? null : ctx)
                              }
                              onAskContext={
                                askWithDoc
                                  ? (optLabel) => askWithContext(buildDecisionContext(adapted, fd, optLabel))
                                  : undefined
                              }
                              openKbDoc={openKbDoc}
                              openThread={openThread}
                              onDecisionSettled={() => reloadCurrent()}
                              stripBriefMarkdown={stripBriefMarkdown}
                              chatBusy={chatBusy}
                              draftValue={draftsByKey[draftKey] ?? ""}
                              onDraftChange={(val) => setSessionDraft(reportKey, draftKey, val)}
                              onBeforeJump={saveBeforeJump}
                            />
                          );
                        })}
                      </div>
                    )}
                    {activeProject.companionHighlights.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-medium text-muted-foreground">晨报重点</div>
                        {activeProject.companionHighlights.map((hl) => (
                          <div key={hl.id} className="rounded-xl hairline bg-secondary/40 px-3.5 py-2 text-xs">
                            <Tag className="mb-1 bg-card text-foreground">
                              {COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section]}
                            </Tag>
                            <div className="font-medium text-foreground">{stripBriefMarkdown(hl.title)}</div>
                            <p className="mt-0.5 text-muted-foreground">{stripBriefMarkdown(hl.summary)}</p>
                          </div>
                        ))}
                      </div>
                    )}
                    {activeProject.decisions.filter((d) => !appliedDecisions.includes(d.decisionId)).length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-medium text-warn">关联待拍板</div>
                        {activeProject.decisions
                          .filter((d) => !appliedDecisions.includes(d.decisionId))
                          .map((d) => (
                            <div
                              key={d.decisionId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/25 bg-warn/10 px-3.5 py-2.5 text-xs"
                            >
                              <span
                                title={stripBriefMarkdown(d.text)}
                                className="min-w-0 flex-1 line-clamp-2 text-foreground"
                              >
                                {stripBriefMarkdown(d.text)}
                              </span>
                              {openKbDoc && (
                                <Btn size="xs" variant="outline" onClick={() => openKbDoc(d.projectCardPath ?? d.relPath)}>
                                  打开文档 ›
                                </Btn>
                              )}
                            </div>
                          ))}
                      </div>
                    )}
                    <div className="space-y-2">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        记忆与文档变动（{activeProject.changes.length}）
                      </div>
                      {activeProject.changes.length === 0 ? (
                        <p className="text-xs text-muted-foreground">该项目今日暂无文件改动。</p>
                      ) : (
                        activeProject.changes.map((ch) => (
                          <MorningChangeRow
                            key={ch.entryId}
                            change={ch}
                            reverted={isChangeReverted(ch)}
                            busy={busy}
                            onUndo={undoChange}
                            onOpenDoc={openKbDoc}
                            displaySummary={resolveChangeDisplayText(ch)}
                          />
                        ))
                      )}
                    </div>
                  </Card>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* VIEW 3: 情报 (Independent Dual Column Scroll) */}
      {view === "intel" && (
        <section
          data-testid="morning-view-intel"
          className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[60fr_40fr]"
        >
          <div
            ref={intelScrollRef}
            onScroll={(e) => updateSession(reportKey, { intelScrollTop: e.currentTarget.scrollTop })}
            className="min-h-0 space-y-4 overflow-y-auto border-b p-5 lg:border-b-0 lg:border-r"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold tracking-tight text-foreground">晨报摘要与情报建议</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">完整阅读今日晨报摘要，支持一键带入对话追问细节。</p>
              </div>
              {askWithDoc && (
                <Btn
                  size="sm"
                  variant="solid"
                  loading={chatBusy}
                  data-testid="morning-intel-ask-chat"
                  onClick={() => askWithContext(activeAskContext)}
                >
                  {!chatBusy && <MessageSquare className="size-3.5" aria-hidden />}
                  发到对话追问
                </Btn>
              )}
            </div>
            <Card className="space-y-4 rounded-2xl hairline p-5">
              {adapted.summarySections.length > 0 ? (
                adapted.summarySections.map((sec) => (
                  <div key={sec.heading} className="space-y-2">
                    <h4 className="text-xs font-semibold text-foreground">{sec.heading}</h4>
                    <ul className="space-y-1.5">
                      {sec.items.map((item, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2 rounded-xl hairline bg-secondary/40 px-3 py-2 text-xs leading-5 text-foreground/95"
                        >
                          <span className="num mt-0.5 text-[10.5px] text-muted-foreground">
                            {String(idx + 1).padStart(2, "0")}
                          </span>
                          <span>{stripBriefMarkdown(item)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              ) : (
                <p className="text-xs text-muted-foreground">今日晨报没有额外的文字摘要条目。</p>
              )}
            </Card>
          </div>
          <div className="min-h-0 space-y-3.5 overflow-y-auto p-5">
            <Card className="space-y-2.5 rounded-2xl hairline p-5">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-foreground">待关注建议</h4>
                <Tag>{adapted.proposals.length}</Tag>
              </div>
              {adapted.proposals.length === 0 ? (
                <p className="text-xs text-muted-foreground">暂无额外的画像或知识调整建议。</p>
              ) : (
                <ul className="space-y-2">
                  {adapted.proposals.map((p) => (
                    <li key={p.proposalId} className="rounded-xl hairline bg-secondary/45 px-3 py-2 text-xs">
                      <div className="text-foreground">{stripBriefMarkdown(p.reason)}</div>
                      <div className="num mt-1 text-[10.5px] text-muted-foreground">{formatTime(p.createdAt)}</div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <MorningSourcesCoverageCard adapted={adapted} />
            <Card className="space-y-2 rounded-2xl hairline p-5 text-xs">
              <h4 className="font-semibold text-foreground">晨报元信息</h4>
              <div className="flex items-center justify-between text-muted-foreground">
                <span>推送通道</span>
                <span className="text-foreground">优先推送 Syn · 同步飞书</span>
              </div>
              <div className="flex items-center justify-between text-muted-foreground">
                <span>报告日期</span>
                <span className="num text-foreground">{adapted.date}</span>
              </div>
              {adapted.relPath && (
                <div className="flex items-center justify-between gap-2 text-muted-foreground">
                  <span>原文路径</span>
                  {openKbDoc ? (
                    <button type="button" onClick={() => openKbDoc(adapted.relPath!)} className="truncate text-foreground hover:underline">
                      {adapted.relPath}
                    </button>
                  ) : (
                    <span className="truncate text-foreground">{adapted.relPath}</span>
                  )}
                </div>
              )}
              {adapted.companionRelPath && (
                <div className="flex items-center justify-between gap-2 text-muted-foreground">
                  <span>伴生数据</span>
                  <span className="truncate text-foreground">{adapted.companionRelPath}</span>
                </div>
              )}
            </Card>
          </div>
        </section>
      )}
    </div>
  );
}
