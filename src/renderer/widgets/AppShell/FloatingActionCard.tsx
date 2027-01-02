import { useContext, useEffect, useRef, useState } from "react";
import { placeTool, useFloatingToolBounds, type ToolPosition } from "./floatingToolBounds";
import { ChevronDown, FolderKanban, FolderTree, GitBranch, Globe, GripVertical, PanelRightClose, Users, Wrench, X } from "lucide-react";
import type { KernelSnapshot, ThreadContextUsageState, ThreadRuntimeInfo, TranscriptItem } from "../../../shared/protocol";
import { usePersistedState } from "../../store/persistedState";
import type { P0BlockerSummary } from "../../store/unifiedInbox";
import { ackNodeAlert, updateThread } from "../../store/workbenchStore";
import { TokenSpeedBadge, useLiveTokenStream } from "../ChatCore/PlanPanel";
import { deriveFloatingContextUsage, FloatingContextUsage } from "./FloatingContextUsage";
import { FloatingQuotaRings } from "./SidebarQuotaStrip";
import { ThreadAccountSwitchRow } from "./ThreadAccountSwitchRow";
import { cn, RightPanelContext, type RightPanelMode } from "../../ui";

type FloatingPanelMode = RightPanelMode;
type IconComponent = typeof FolderTree;

export interface FloatingThreadInfo {
  touchedFiles?: number;
  worktreeActive?: boolean;
  modelId?: string;
  modelLabel?: string;
  messageTurns?: number;
  projectName?: string;
  nodeLabel?: string;
  onlineNodeCount?: number;
  totalNodeCount?: number;
  nodeId?: string;
  threadId?: string;
  isBotThread?: boolean;
  entryId?: string;
  threadStatus?: string;
  currentAccount?: string | null;
  isDraft?: boolean;
  contextUsage?: ThreadContextUsageState;
  runtime?: ThreadRuntimeInfo;
  nodeStatus?: string;
  nodeLastReconnectedAt?: string;
  entries?: readonly KernelSnapshot["entries"][number][];
  usageUsed?: number | null;
  usageSize?: number | null;
  updatedAt?: string;
  running?: boolean;
  canActOnContext?: boolean;
  items?: readonly TranscriptItem[];
}

function dispatchThreadAction(threadId: string, action: "compact" | "handoff") {
  window.dispatchEvent(new CustomEvent("syn-thread-action", { detail: { threadId, action } }));
}

function fallbackToolBounds() {
  const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 720;
  const left = 8;
  const top = 48;
  return {
    left,
    top,
    right: Math.max(left, vw - 12 - 96),
    bottom: Math.max(top, vh - 32 - 8),
  };
}

export function FloatingActionCard({
  runningCount,
  p0Summary,
  onJumpP0,
  onOpenUsage,
  threadInfo,
  panelExpanded = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  className,
}: {
  runningCount?: number;
  kanbanCount?: number;
  p0Summary?: P0BlockerSummary;
  onJumpP0?: () => void;
  onOpenUsage?: () => void;
  threadInfo?: FloatingThreadInfo;
  /** True when a right-side panel (files / bot / project / subagent / browser) is currently expanded directly underneath this card. */
  panelExpanded?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (next: boolean) => void;
  className?: string;
}) {
  const panel = useContext(RightPanelContext);
  const [localCollapsed, setLocalCollapsed] = usePersistedState(
    "syn-ui:floating-card-collapsed",
    false,
    (v): v is boolean => typeof v === "boolean",
  );
  const [savedPillPos, setSavedPillPos] = usePersistedState<ToolPosition | null>(
    "syn-ui:floating-pill-pos",
    null,
    (v): v is ToolPosition | null =>
      v === null ||
      (typeof v === "object" &&
        typeof (v as ToolPosition).x === "number" &&
        typeof (v as ToolPosition).y === "number" &&
        Number.isFinite((v as ToolPosition).x) &&
        Number.isFinite((v as ToolPosition).y)),
  );
  const [dragPos, setDragPos] = useState<ToolPosition | null>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const dragState = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClick = useRef(false);

  const collapsed = controlledCollapsed ?? localCollapsed;
  const setCollapsed = (next: boolean) => {
    if (onCollapsedChange) onCollapsedChange(next);
    else setLocalCollapsed(next);
  };
  const [infoKey, setInfoKey] = useState<FloatingPanelMode>();
  const subagentActive = panel?.open === true && panel.rightMode === "subagent";
  const [moreEntriesOpen, setMoreEntriesOpen] = useState(() => subagentActive);
  const prevSubagentActiveRef = useRef(subagentActive);
  useEffect(() => {
    if (subagentActive && !prevSubagentActiveRef.current) {
      setMoreEntriesOpen(true);
    }
    prevSubagentActiveRef.current = subagentActive;
  }, [subagentActive]);

  const bounds = useFloatingToolBounds(pillRef, collapsed, threadInfo?.threadId);
  const cancelDrag = () => {
    if (dragState.current) suppressNextClick.current = false;
    dragState.current = null;
    setDragPos(null);
  };

  useEffect(() => {
    if (!collapsed) return;
    window.addEventListener("blur", cancelDrag);
    return () => window.removeEventListener("blur", cancelDrag);
  }, [collapsed]);

  useEffect(() => {
    if (collapsed && bounds && savedPillPos && (!Number.isFinite(savedPillPos.rx) || !Number.isFinite(savedPillPos.ry))) {
      setSavedPillPos(placeTool(bounds, savedPillPos));
    }
  }, [collapsed, bounds, savedPillPos, setSavedPillPos]);

  const activeRunningCount = runningCount ?? panel?.runningCount ?? 0;
  const expertCount = panel?.expertCount ?? 0;
  const expertRunning = panel?.expertRunning === true;
  const pendingExpertProposals = panel?.pendingExpertProposals ?? 0;
  const subagentCount = panel?.subagentCount ?? 0;
  const subagentRunning = panel?.subagentRunning === true;
  const subagentError = panel?.subagentError === true;
  const filesAvailable = panel?.filesAvailable === true;

  const touchedFiles = threadInfo?.touchedFiles ?? 0;
  const threadItems = threadInfo?.items ?? [];
  const liveStream = useLiveTokenStream(Boolean(threadInfo?.running), threadItems);
  const activeThreadId = threadInfo?.threadId;
  const canActOnContext = Boolean(activeThreadId && threadInfo?.canActOnContext);

  const contextUsage = <FloatingContextUsage
    usage={deriveFloatingContextUsage(threadInfo, threadInfo?.runtime, threadInfo?.nodeStatus, threadInfo?.nodeLastReconnectedAt, threadInfo?.entries)}
    onCompact={canActOnContext ? () => dispatchThreadAction(activeThreadId!, "compact") : undefined}
    onHandoff={canActOnContext ? () => dispatchThreadAction(activeThreadId!, "handoff") : undefined}
  />;

  const filesSummary = [
    touchedFiles > 0 ? `改动 ${touchedFiles} 文件` : "浏览项目文件",
    threadInfo?.worktreeActive ? "独立副本" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const expertSummary = expertCount > 0
    ? `当前项目 ${expertCount} 位常驻专家${expertRunning ? "（运行中）" : ""}`
    : "常驻专家子代理与新建提议（与临时子代理独立）";
  const botSummary = panel?.botRunning ? "总控助理运行中" : "总控助理快捷对话";
  const projectSummary = threadInfo?.projectName ? `${threadInfo.projectName} · 阶段、验收与待办` : "项目阶段、验收与后续清单";
  const subagentSummary = subagentCount > 0
    ? (threadInfo?.isBotThread
      ? `直属 ${subagentCount} 个临时子代理（含运行/报错兜底）`
      : `当前子树 ${subagentCount} 个未归档临时子代理`)
    : (threadInfo?.isBotThread ? "查看直属派出的一次性子代理" : "收纳与派生一次性 AI 子对话");
  const browserSummary = "多 Space 隔离 · 一键接管";
  const sideChatSummary = "双窗口并行侧边对话（零污染主窗）";

  const descriptions: Record<FloatingPanelMode, string> = {
    files: `文件 · ${filesSummary}`,
    experts: `专家 · ${expertSummary}`,
    bot: `助理 · ${botSummary}`,
    project: `项目 · ${projectSummary}`,
    subagent: `子代理 · ${subagentSummary}`,
    browser: `浏览器 · ${browserSummary}`,
    sidechat: `侧边对话 · ${sideChatSummary}`,
  };

  const p0Total = p0Summary?.total ?? 0;
  const p0Breakdown = p0Summary
    ? [
        p0Summary.threadErrors > 0 ? `${p0Summary.threadErrors} 报错` : "",
        p0Summary.approvals > 0 ? `${p0Summary.approvals} 审批` : "",
        p0Summary.gavels > 0 ? `${p0Summary.gavels} 落槌` : "",
        p0Summary.redRenewals > 0 ? `${p0Summary.redRenewals} 续费红灯` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const [dismissingP0, setDismissingP0] = useState(false);
  const canDismissP0 = Boolean(p0Summary && p0Total > 0 && p0Summary.approvals === 0 && p0Summary.gavels === 0);

  async function handleDismissP0(e: React.MouseEvent) {
    e.stopPropagation();
    if (!canDismissP0 || !p0Summary || dismissingP0) return;
    setDismissingP0(true);
    try {
      await Promise.allSettled(
        p0Summary.items.map(async (item) => {
          if (item.kind === "thread_error" && item.threadId) {
            await updateThread(item.nodeId, item.threadId, { archived: true }).catch(() => {});
          }
          await ackNodeAlert(item.nodeId, item.alertId ?? item.id).catch(() => {});
        }),
      );
      if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
    } finally {
      setDismissingP0(false);
    }
  }

  const p0Title = `${p0Breakdown || "有紧急阻塞"}，点击直接处理`;
  const modeButtons: { mode: FloatingPanelMode; label: string; icon: IconComponent; testId: string; disabled?: boolean }[] = [
    { mode: "files", label: "文件", icon: FolderTree, testId: "top-right-mode-files", disabled: !filesAvailable },
    { mode: "experts", label: "专家", icon: Users, testId: "top-right-mode-experts" },
    { mode: "project", label: "项目", icon: FolderKanban, testId: "top-right-mode-project" },
    { mode: "browser", label: "浏览器", icon: Globe, testId: "top-right-mode-browser" },
  ];
  const showMoreRow = moreEntriesOpen;
  const hasRunningIndicator = activeRunningCount > 0 || panel?.botRunning === true || expertRunning || subagentRunning;

  if (collapsed) {
    const effectiveBounds = bounds ?? fallbackToolBounds();
    const activePos = placeTool(effectiveBounds, dragPos ?? savedPillPos);
    return (
      <button
        ref={pillRef}
        type="button"
        data-testid="floating-action-card"
        data-floating-state="collapsed"
        data-draggable="true"
        aria-label="展开右侧工具卡（可拖动移动）"
        aria-expanded={false}
        title="点击展开右侧工具卡 · 按住拖动可自由移动"
        style={{ left: activePos.x, top: activePos.y }}
        onPointerDown={(e) => {
          if (e.button !== 0 || dragState.current) return;
          const rect = e.currentTarget.getBoundingClientRect();
          dragState.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            origX: rect.left,
            origY: rect.top,
            moved: false,
          };
          suppressNextClick.current = false;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* Ignore synthetic test events without pointer capture. */
          }
        }}
        onPointerMove={(e) => {
          const d = dragState.current;
          if (!d || d.pointerId !== e.pointerId) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (!d.moved && Math.hypot(dx, dy) < 5) return;
          d.moved = true;
          suppressNextClick.current = true;
          setDragPos({ x: d.origX + dx, y: d.origY + dy });
        }}
        onPointerUp={(e) => {
          const d = dragState.current;
          if (!d || d.pointerId !== e.pointerId) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          cancelDrag();
          if (d.moved || Math.hypot(dx, dy) >= 5) {
            suppressNextClick.current = true;
            setSavedPillPos(placeTool(effectiveBounds, { x: d.origX + dx, y: d.origY + dy }));
          }
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onClick={() => {
          if (suppressNextClick.current) {
            suppressNextClick.current = false;
            return;
          }
          setCollapsed(false);
        }}
        className={cn(
          "fixed z-40 flex h-8 cursor-grab touch-none select-none items-center gap-1.5 rounded-full bg-card px-2.5 text-muted-foreground shadow-md ring-1 ring-border/70 transition-colors hover:bg-accent hover:text-foreground active:cursor-grabbing",
          className,
        )}
      >
        <GripVertical size={11} className="shrink-0 opacity-50" aria-hidden />
        <Wrench size={13} className="shrink-0" aria-hidden />
        <span className="text-[11px] font-medium">工具</span>
        {p0Total > 0 ? (
          <span
            aria-hidden
            title={p0Title}
            className="num inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[9.5px] font-medium leading-none text-white"
          >
            {p0Total > 9 ? "9+" : p0Total}
          </span>
        ) : (
          hasRunningIndicator && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-ok animate-pulse syn-pulse-fast" />
        )}
      </button>
    );
  }

  return (
    <section
      data-testid="floating-action-card"
      data-floating-state="expanded"
      aria-label="悬浮工具卡"
      className={cn(
        "w-full shrink-0 rounded-2xl bg-background/85 px-2.5 py-2 ring-1 ring-border/80 shadow-[0_1px_4px_rgba(0,0,0,0.03)] dark:bg-card dark:shadow-none",
        className,
      )}
    >
      {/* Row 1: 4 Primary Mode Buttons + More Entries Toggle (v) + Card Collapse ([侧栏收起]) */}
      <div className="flex items-center gap-1" onMouseLeave={() => setInfoKey(undefined)}>
        {modeButtons.map(({ mode, label, icon: Icon, testId, disabled }) => {
          const active = panel?.open === true && panel.rightMode === mode;
          return (
            <button
              key={mode}
              type="button"
              data-testid={testId}
              aria-label={label}
              aria-pressed={active}
              disabled={disabled}
              title={disabled ? `${label} · 打开对话后可用` : descriptions[mode]}
              onMouseEnter={() => setInfoKey(mode)}
              onFocus={() => setInfoKey(mode)}
              onBlur={() => setInfoKey(undefined)}
              onClick={() => panel?.openRightMode?.(mode)}
              className={cn(
                "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl py-1.5 px-3 transition-colors",
                active
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground",
              )}
            >
              <Icon size={14} aria-hidden />
              <span className="whitespace-nowrap text-[10.5px] font-medium leading-none">{label}</span>
              {mode === "experts" && (expertRunning || pendingExpertProposals > 0) && !active && (
                <span
                  aria-hidden
                  className={cn(
                    "absolute right-1.5 top-1.5 size-1.5 rounded-full",
                    pendingExpertProposals > 0 ? "bg-warn" : "bg-ok animate-pulse syn-pulse-fast",
                  )}
                />
              )}
              {mode === "experts" && expertCount > 0 && !expertRunning && pendingExpertProposals === 0 && (
                <span
                  aria-hidden
                  className={cn(
                    "num absolute right-1 top-1 min-w-3.5 rounded-full px-1 text-center text-[8.5px] leading-3.5",
                    active ? "bg-primary-foreground/20 text-primary-foreground" : "bg-primary/85 text-primary-foreground",
                  )}
                >
                  {expertCount > 9 ? "9+" : expertCount}
                </span>
              )}
              {mode === "files" && touchedFiles > 0 && !disabled && (
                <span
                  aria-hidden
                  className={cn(
                    "num absolute right-1 top-1 min-w-3.5 rounded-full px-1 text-center text-[8.5px] leading-3.5",
                    active ? "bg-primary-foreground/20 text-primary-foreground" : "bg-primary/85 text-primary-foreground",
                  )}
                >
                  {touchedFiles > 9 ? "9+" : touchedFiles}
                </span>
              )}
            </button>
          );
        })}
        <div className="flex shrink-0 items-center gap-0.5 pl-0.5">
          <button
            type="button"
            data-testid="floating-more-entries-toggle"
            aria-label={showMoreRow ? "收起更多入口" : "展开更多入口"}
            aria-expanded={showMoreRow}
            title={showMoreRow ? "收起更多入口" : "展开更多入口（子代理）"}
            onClick={() => setMoreEntriesOpen((open) => !open)}
            className={cn(
              "relative grid size-7 shrink-0 place-items-center rounded-xl transition-colors",
              showMoreRow
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            <ChevronDown size={14} className={cn("transition-transform", showMoreRow && "rotate-180")} aria-hidden />
            {!showMoreRow && (subagentActive || subagentCount > 0 || subagentError || subagentRunning) && (
              <span
                aria-hidden
                className={cn(
                  "absolute right-1 top-1 size-1.5 rounded-full",
                  subagentError ? "bg-destructive" : subagentRunning ? "bg-ok animate-pulse syn-pulse-fast" : "bg-primary",
                )}
              />
            )}
          </button>
          <button
            type="button"
            data-testid="floating-card-collapse-btn"
            aria-label="收起右侧悬浮卡"
            aria-expanded={true}
            title="收起悬浮卡"
            onClick={() => setCollapsed(true)}
            className="grid size-7 shrink-0 place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <PanelRightClose size={14} aria-hidden />
          </button>
        </div>
      </div>

      {/* Expandable "More Entries" Row (Subagent) */}
      {showMoreRow && (
        <div
          data-testid="floating-more-entries-row"
          className="mt-1.5 flex items-center gap-1.5 border-t border-border/60 pt-1.5"
          onMouseLeave={() => setInfoKey(undefined)}
        >
          <button
            type="button"
            data-testid="top-right-mode-subagent"
            aria-label="子代理"
            aria-pressed={subagentActive}
            title={descriptions.subagent}
            onMouseEnter={() => setInfoKey("subagent")}
            onFocus={() => setInfoKey("subagent")}
            onBlur={() => setInfoKey(undefined)}
            onClick={() => panel?.openRightMode?.("subagent")}
            className={cn(
              "relative flex flex-col items-center justify-center gap-1 rounded-xl py-1.5 px-3 transition-colors",
              subagentActive
                ? "bg-primary text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            <span className="relative inline-flex size-3.5">
              <GitBranch size={14} aria-hidden />
            {subagentCount > 0 && (
              <span
                aria-hidden
                className={cn(
                  "num absolute left-2.5 -top-1 min-w-3.5 rounded-full px-1 text-center text-[9px] font-medium leading-3.5 ring-1 ring-card",
                  subagentError
                    ? "bg-destructive text-white"
                    : subagentRunning
                      ? "bg-ok text-white"
                      : subagentActive
                        ? "bg-primary-foreground/20 text-primary-foreground"
                        : "bg-primary/85 text-primary-foreground",
                )}
              >
                {subagentCount > 9 ? "9+" : subagentCount}
              </span>
            )}
            </span>
            <span className="text-[10.5px] font-medium leading-none">子代理</span>
          </button>
        </div>
      )}

      {/* Row 2+: Live Workspace & Thread Telemetry + Account Switch + P0 Blockers at bottom */}
      <div className="mt-2 space-y-1.5">
        {panelExpanded ? (
          <div className="flex items-center justify-between gap-2 rounded-xl bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground dark:bg-secondary/55">
            <span className="min-w-0 truncate" aria-live="polite">
              {infoKey
                ? descriptions[infoKey]
                : touchedFiles > 0
                  ? `改动 ${touchedFiles} 文件`
                  : threadInfo?.totalNodeCount
                    ? `${threadInfo.onlineNodeCount ?? 0}/${threadInfo.totalNodeCount} 在线`
                    : "工作区就绪"}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {contextUsage}
              <TokenSpeedBadge items={threadItems} liveStream={liveStream} className="whitespace-nowrap tabular-nums text-foreground/85" />
            </div>
          </div>
        ) : (
          <div className="space-y-1.5 text-[11px]">
            <FloatingQuotaRings onOpenUsage={onOpenUsage} />
            <div className="grid grid-cols-2 gap-1.5">
              <div className="flex min-w-0 flex-col rounded-xl bg-card px-2.5 py-1.5 dark:bg-secondary/60">
                <span className="text-[10px] text-muted-foreground">上下文占用</span>
                <div className="mt-0.5 flex min-h-4 items-center font-medium text-foreground">
                  {contextUsage}
                </div>
              </div>
              <div className="flex min-w-0 flex-col rounded-xl bg-card px-2.5 py-1.5 dark:bg-secondary/60">
                <span className="text-[10px] text-muted-foreground">输出速率</span>
                <div className="mt-0.5 flex min-h-4 items-center font-medium text-foreground">
                  <TokenSpeedBadge
                    items={threadItems}
                    liveStream={liveStream}
                    fallback="—"
                    className="num truncate text-[11px] font-medium text-foreground"
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        <ThreadAccountSwitchRow
          nodeId={threadInfo?.nodeId}
          threadId={threadInfo?.threadId}
          entryId={threadInfo?.entryId}
          modelId={threadInfo?.modelId}
          threadStatus={threadInfo?.threadStatus}
          currentAccount={threadInfo?.currentAccount}
          isDraft={threadInfo?.isDraft}
        />

        {p0Total > 0 && (
          <div
            data-testid="floating-p0-blockers"
            className="flex w-full items-center gap-1 rounded-xl bg-destructive/10 text-[11px] font-medium text-destructive"
          >
            <button
              type="button"
              data-testid="floating-p0-jump-btn"
              aria-label={`${p0Total} 项紧急阻塞，点击直接处理`}
              title={p0Title}
              onClick={onJumpP0}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-destructive/15"
            >
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
              <span className="shrink-0">
                <span className="num">{p0Total}</span> 项阻塞
              </span>
              {p0Breakdown && <span className="min-w-0 flex-1 truncate font-normal opacity-85">· {p0Breakdown}</span>}
            </button>
            {canDismissP0 && (
              <button
                type="button"
                data-testid="floating-p0-dismiss-btn"
                aria-label="忽略/归档当前非门禁报错提醒"
                title="忽略/归档当前非门禁报错提醒"
                disabled={dismissingP0}
                onClick={(e) => void handleDismissP0(e)}
                className="mr-1 grid size-5 shrink-0 place-items-center rounded-lg text-destructive/75 transition-colors hover:bg-destructive/20 hover:text-destructive disabled:opacity-45"
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
