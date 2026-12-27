import { useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import type { ProjectHarnessPlanResolution, ProjectIdeaItem, ProjectSourceLink, ProjectTodoItem } from "../../../shared/contracts/projectHarnessPlan";
import type { ProjectHarnessVerifyState } from "../../../shared/contracts/projectHarnessVerify";
import { deriveThreadDisplayActivity, type ThreadWithActivity } from "../../store/threadActivityState";
import { formatHarnessItemPrompt, insertTextIntoComposer } from "../../store/composerInsert";
import { errorLabel } from "../../store/nodeConnectionStore";
import {
  DEFAULT_PROJECT_PANEL_VIEW,
  projectHarnessKey,
  promoteProjectIdea,
  refreshProjectHarness,
  setProjectPanelViewState,
  useProjectHarnessStore,
  useProjectHarnessSync,
} from "../../store/projectHarnessStore";
import { openFilePreview } from "../../store/workbenchStore";
import { Btn, cn } from "../../ui";
import { THREAD_STATUS_DEFAULT_LABEL, ThreadStatusIndicator } from "../ChatCore/ThreadStatusIndicator";
import { formatProjectDeviceShortLabel } from "../AppShell/projectDeviceLabel";
import type { RightProjectContextState } from "../AppShell/useRightProjectContext";
import { ProjectPanelPipelineView } from "./ProjectPanelPipelineView";
import { ProjectPanelSelector } from "./ProjectPanelSelector";
import { ProjectTaskPacketsSection } from "./ProjectTaskPacketsSection";
import { ProjectVerifySection } from "./ProjectVerifySection";
import {
  deduplicateIdeasAgainstTodos,
  formatCompactTimestamp,
  openAwaitingDecisionTarget,
  openProjectSourceLink,
  resolveVerifyBadgeMeta,
} from "./projectPanelUtils";

export interface ProjectPanelProps {
  active: boolean;
  context: RightProjectContextState;
  onOpenThread: (nodeId: string, threadId: string) => void;
  onClose: () => void;
}

const VERIFY_SUMMARY_SOURCE = "project-verify://rerun";

function syntheticTodo(item: Pick<ProjectTodoItem, "itemId" | "status" | "title" | "source">): ProjectTodoItem {
  return { waitingKind: null, waitingLabel: null, authorKind: null, date: null, decisionId: null,
    discussionRef: null, tags: [], rawLine: "", lineNumber: 1, ...item };
}

export interface ProjectErrorThreadsSummary {
  all: ThreadWithActivity[];
  erroredSubagents: ThreadWithActivity[];
  erroredMainThreads: ThreadWithActivity[];
}

/**
 * Collect all non-archived errored threads (including child subagents) for a project.
 * Keeps running subagents out of `doingItems` while ensuring failed subagents are never hidden.
 */
export function collectProjectErrorThreads(
  threads: readonly ThreadWithActivity[],
  projectId?: string,
): ProjectErrorThreadsSummary {
  if (!projectId) {
    return { all: [], erroredSubagents: [], erroredMainThreads: [] };
  }
  const byId = new Map<string, ThreadWithActivity>();
  for (const thread of threads) {
    if (
      thread.projectId !== projectId ||
      thread.archived ||
      thread.originKind === "room" ||
      thread.status !== "error"
    ) {
      continue;
    }
    byId.set(thread.threadId, thread);
  }
  const all = Array.from(byId.values()).sort((a, b) =>
    (b.lastActivityAt || b.updatedAt || "").localeCompare(a.lastActivityAt || a.updatedAt || ""),
  );
  const erroredSubagents = all.filter((t) => Boolean(t.parentThreadId));
  const erroredMainThreads = all.filter((t) => !t.parentThreadId);
  return { all, erroredSubagents, erroredMainThreads };
}

/** Project facts only: no transcript inference and no writes to the plan. */
export function deriveProjectPanelItems(
  plan: ProjectHarnessPlanResolution | null,
  activeThreads: readonly ThreadWithActivity[],
  projectId?: string,
  verify?: ProjectHarnessVerifyState | null,
) {
  const todos = plan?.todos ?? [];
  const doing = todos.filter((item) => item.status === "in_progress");
  const pendingVerify = todos.filter((item) => item.status === "pending_verify");
  const threadIds = new Set(doing.map((item) => item.source?.href.match(/^thread:\/\/+([^?#]+)/i)?.[1]).filter(Boolean));
  for (const thread of activeThreads) {
    if (thread.projectId !== projectId || thread.parentThreadId || thread.botId || thread.originKind === "bot" || thread.archived) continue;
    if (!(thread.status === "running" || thread.status === "waiting_approval" || thread.backgroundWaiting || thread.backgroundWait?.waiting)) continue;
    if (threadIds.has(thread.threadId)) continue;
    threadIds.add(thread.threadId);
    doing.push(syntheticTodo({ itemId: `active-thread:${thread.threadId}`, status: "in_progress", title: thread.title || thread.threadId,
      source: { label: "打开对话", href: `thread://${thread.threadId}` } }));
  }
  const titleKey = (title: string) => title.trim().replace(/\s+/g, " ");
  const decisionIds = new Set(pendingVerify.map((item) => item.decisionId).filter(Boolean));
  const titles = new Set(pendingVerify.map((item) => titleKey(item.title)));
  for (const item of plan?.awaitingDecisions ?? []) {
    if (item.waitingKind !== "verify" || decisionIds.has(item.decisionId) || titles.has(titleKey(item.title))) continue;
    decisionIds.add(item.decisionId);
    titles.add(titleKey(item.title));
    const source = item.inboxItemId
      ? { label: "查看待验事项", href: `syn://inbox?itemId=${encodeURIComponent(item.inboxItemId)}` }
      : item.source ?? { label: "查看待验事项", href: `${plan?.entryPlanRelPath ?? "docs/harness/plan.md"}#${item.decisionId}` };
    pendingVerify.push({ ...syntheticTodo({ itemId: `awaiting-verify:${item.decisionId}`, status: "pending_verify", title: item.title, source }),
      decisionId: item.decisionId, waitingKind: "verify", waitingLabel: item.waitingLabel });
  }
  // Current protocol uses stale/fail/partial_*; also accept the corresponding dirty/failed/partial names.
  const status: string = verify?.summary.overallStatus ?? "";
  if (verify?.commands.length && ["dirty", "failed", "partial", "stale", "fail", "zero_tests_fail", "incomplete_evidence", "partial_missing", "partial_scope", "checks_only"].includes(status)) {
    const title = status === "dirty" || status === "stale" ? "代码有新改动，尚未通过完整验收"
      : ["failed", "fail", "zero_tests_fail"].includes(status) ? "最近验收未通过，待复验" : "最近验收尚未完整通过，待复验";
    pendingVerify.push(syntheticTodo({ itemId: "verify-summary", status: "pending_verify", title,
      source: { label: "展开验收并重跑", href: VERIFY_SUMMARY_SOURCE } }));
  }
  return { doingItems: doing, verifyItems: pendingVerify,
    todoItems: todos.filter((item) => item.status === "todo"), doneItems: todos.filter((item) => item.status === "done"),
    dedupedIdeas: deduplicateIdeasAgainstTodos(todos, plan?.ideas ?? []) };
}

export function ProjectPanel({ active, context, onOpenThread, onClose }: ProjectPanelProps) {
  const target = context.active;
  const nodeId = target?.nodeId;
  const projectId = target?.projectId;
  const nodeOnline = target?.node.status === "online";

  useProjectHarnessSync(nodeId, projectId, active && Boolean(target));

  const key = nodeId && projectId ? projectHarnessKey(nodeId, projectId) : "";
  const entry = useProjectHarnessStore((s) => (key ? s.entries[key] : undefined));
  const viewState = useProjectHarnessStore((s) => (key ? (s.viewByProject[key] ?? DEFAULT_PROJECT_PANEL_VIEW) : DEFAULT_PROJECT_PANEL_VIEW));
  const [activeThreadsOpen, setActiveThreadsOpen] = useState(false);
  const verifySectionRef = useRef<HTMLDivElement>(null);

  const plan = entry?.plan ?? null;
  const verify = entry?.verify ?? null;

  const { doingItems, verifyItems, todoItems, doneItems, dedupedIdeas } = useMemo(
    () => deriveProjectPanelItems(plan, entry?.activeThreads ?? [], projectId, verify),
    [plan, entry?.activeThreads, projectId, verify],
  );

  const snapshotThreads = target?.node.snapshot?.threads;
  const projectErrorThreads = useMemo(() => {
    const merged = new Map<string, ThreadWithActivity>();
    for (const thread of snapshotThreads ?? []) {
      if (thread.projectId === projectId) merged.set(thread.threadId, thread);
    }
    for (const thread of entry?.activeThreads ?? []) {
      if (thread.projectId === projectId) merged.set(thread.threadId, thread);
    }
    return collectProjectErrorThreads(Array.from(merged.values()), projectId);
  }, [snapshotThreads, entry?.activeThreads, projectId]);

  if (!target || !nodeId || !projectId) {
    return (
      <ProjectPanelSelector
        projects={context.selectableProjects}
        onSelect={context.selectManualProject}
        onClose={onClose}
      />
    );
  }

  const deviceShort = formatProjectDeviceShortLabel(target.node.config.label, target.node.snapshot?.machine?.osKind);
  const planStatus = entry?.planStatus ?? (nodeOnline ? "loading" : "offline");
  const verifyStatus = entry?.verifyStatus ?? (nodeOnline ? "loading" : "offline");
  const verifyBadge = resolveVerifyBadgeMeta(verify, verifyStatus, entry?.verifyError);

  const activeThreads = entry?.activeThreads ?? [];
  const activeThreadsFailed = entry?.activeThreadsStatus === "error" || Boolean(entry?.activeThreadsError);
  const erroredSubagentCount = projectErrorThreads.erroredSubagents.length;
  const erroredMainCount = projectErrorThreads.erroredMainThreads.length;
  const erroredTotalCount = projectErrorThreads.all.length;
  const dropdownThreads: ThreadWithActivity[] = [];
  const dropdownSeen = new Set<string>();
  for (const t of activeThreads) {
    if (dropdownSeen.has(t.threadId)) continue;
    dropdownSeen.add(t.threadId);
    dropdownThreads.push(t);
  }
  for (const t of projectErrorThreads.all) {
    if (dropdownSeen.has(t.threadId)) continue;
    dropdownSeen.add(t.threadId);
    dropdownThreads.push(t);
  }
  const threadActivities = dropdownThreads.map((thread) =>
    deriveThreadDisplayActivity({
      nodeId,
      thread,
      online: nodeOnline,
      hasPendingApproval: target.node.snapshot?.pendingApprovals.some((p) => p.threadId === thread.threadId),
    }),
  );
  const runningThreadCount = threadActivities.filter((a) => a.unifiedStatus === "running").length;
  const approvalThreadCount = threadActivities.filter((a) => a.unifiedStatus === "waiting_approval").length;
  const backgroundThreadCount = threadActivities.filter((a) => a.backgroundWaiting).length;
  const activeThreadStatus =
    approvalThreadCount > 0
      ? "waiting_approval"
      : erroredTotalCount > 0 && runningThreadCount === 0 && backgroundThreadCount === 0
        ? "error"
        : runningThreadCount > 0
          ? "running"
          : backgroundThreadCount > 0
            ? "background_waiting"
            : "idle";
  const activeThreadLabel = activeThreadsFailed
    ? "⚠ 在跑未确认"
    : entry?.activeThreadsStatus === "loading" && dropdownThreads.length === 0
      ? "在跑读取中…"
      : [
          runningThreadCount > 0 ? `在跑 ${runningThreadCount}` : "",
          approvalThreadCount > 0 ? `待批 ${approvalThreadCount}` : "",
          backgroundThreadCount > 0 ? `后台等待 ${backgroundThreadCount}` : "",
          erroredSubagentCount > 0 ? `${erroredSubagentCount} 派工出错` : "",
          erroredMainCount > 0 ? `${erroredMainCount} 对话出错` : "",
        ]
          .filter(Boolean)
          .join(" · ") || "在跑 0";

  const awaiting = plan?.awaitingDecisions ?? [];
  const decisionCount = awaiting.filter((a) => a.waitingKind === "decision").length;
  const verifyWaitCount = awaiting.filter((a) => a.waitingKind === "verify").length;
  const awaitingBreakdown = [
    decisionCount > 0 ? `${decisionCount} 件要定` : "",
    verifyWaitCount > 0 ? `${verifyWaitCount} 件要验` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const activeThread = target.activeThread;

  const handleOpenSource = (source: ProjectSourceLink) => {
    if (source.href === VERIFY_SUMMARY_SOURCE) {
      setProjectPanelViewState(nodeId, projectId, { verifyExpanded: true });
      requestAnimationFrame(() => verifySectionRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
      return;
    }
    openProjectSourceLink(source, { nodeId, projectId, onOpenThread });
  };

  const handleInsertTodo = (item: ProjectTodoItem) => {
    insertTextIntoComposer(
      formatHarnessItemPrompt({
        title: item.title,
        sourceLabel: item.source?.label,
        sourceHref: item.source?.href,
        waitingLabel: item.waitingLabel,
      }),
      { nodeId, projectId, threadId: activeThread?.threadId, mode: "newline" },
    );
  };

  const handleInsertIdea = (item: ProjectIdeaItem) => {
    insertTextIntoComposer(
      formatHarnessItemPrompt({
        title: item.title,
        sourceLabel: item.source?.label ?? item.channelLabel,
        sourceHref: item.source?.href,
      }),
      { nodeId, projectId, threadId: activeThread?.threadId, mode: "newline" },
    );
  };

  const handlePromoteIdea = async (item: ProjectIdeaItem) => {
    try {
      const res = await promoteProjectIdea(nodeId, projectId, item.itemId, item.rawLine);
      toast.success(res.deduplicated ? "该条目已在待办中，已同步最新列表" : "已转为待办");
    } catch (err) {
      toast.error(errorLabel(err));
    }
  };

  const badgeToneClass = {
    ok: "bg-ok/12 text-ok",
    warn: "bg-warn/15 text-warn",
    danger: "bg-destructive/15 text-destructive",
    info: "bg-primary/12 text-primary",
    muted: "bg-secondary text-muted-foreground",
  }[verifyBadge.tone];

  return (
    <div
      data-testid="project-panel-root"
      data-project-bound="true"
      data-project-id={projectId}
      data-node-id={nodeId}
      className="flex h-full min-h-0 flex-col bg-chat text-[13px]"
    >
      {/* Header (.phead) */}
      <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1.5 pt-2.5">
        <span className="min-w-0 truncate text-[13.5px] font-semibold text-foreground" title={target.project.name}>
          {target.project.name}
          <span className="font-normal text-muted-foreground"> · 项目后续</span>
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {deviceShort && (
            <span data-testid="project-panel-device-badge" title={target.node.config.label} className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {deviceShort}
            </span>
          )}
          {context.isManual && (
            <button type="button" onClick={context.clearManualProject} title="切换查看其他项目" className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10">
              切换
            </button>
          )}
          <Btn size="xs" variant="ghost" aria-label="刷新项目面板" title="刷新项目计划与验收状态" disabled={!nodeOnline} onClick={() => void refreshProjectHarness(nodeId, projectId, { silent: false })} className="size-6 justify-center px-0">
            <RefreshCw size={12} />
          </Btn>
          <Btn size="xs" variant="ghost" aria-label="收起右侧栏" title="收起展开面板" onClick={onClose} className="size-6 justify-center px-0">
            <X size={13} />
          </Btn>
        </div>
      </div>

      {/* Offline / Loading / Error top states */}
      {!nodeOnline || planStatus === "offline" ? (
        <div data-testid="project-panel-offline" className="mx-3 my-2 rounded-xl border border-border bg-secondary/60 p-3 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">设备离线</p>
          <p className="mt-1">{target.node.config.label} 当前未连上，无法读取实时项目计划与验收状态。重新连接后将自动刷新。</p>
        </div>
      ) : planStatus === "loading" && !plan ? (
        <div data-testid="project-panel-loading" className="px-3 py-6 text-center text-xs text-muted-foreground">正在读取项目计划与验收状态…</div>
      ) : planStatus === "error" && !plan ? (
        <div data-testid="project-panel-error" className="mx-3 my-2 space-y-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
          <p>读取项目计划失败：{entry?.planError || "请检查节点状态"}</p>
          <Btn size="xs" variant="outline" onClick={() => void refreshProjectHarness(nodeId, projectId, { silent: false })}>重试</Btn>
        </div>
      ) : (
        <>
          {/* Stage & Source Timestamp */}
          <div className="shrink-0 space-y-1 px-3 pb-2">
            {plan?.status === "absent" ? (
              <div className="text-xs text-muted-foreground">该项目尚未配置 docs/harness 计划</div>
            ) : (
              <>
                <div className="flex items-baseline gap-1.5 text-xs">
                  <span className="w-7 shrink-0 text-muted-foreground">阶段</span>
                  <span className="min-w-0 flex-1 truncate text-foreground" title={plan?.currentStage ?? ""}>
                    {plan?.currentStage || "未标注当前阶段"}
                  </span>
                  {plan?.masterPlan && (
                    <button
                      type="button"
                      data-testid="project-master-plan-link"
                      onClick={() =>
                        openFilePreview({
                          nodeId,
                          projectId,
                          threadId: null,
                          relPath: plan.masterPlan!.relPath,
                          anchor: plan.masterPlan!.anchor,
                          preserveMainSelection: true,
                        })
                      }
                      className="shrink-0 text-primary hover:underline"
                    >
                      总纲 ›
                    </button>
                  )}
                </div>

                {plan?.status === "needs_check" && (
                  <div
                    data-testid="project-plan-conflict"
                    className="rounded-lg border border-warn/35 bg-warn/12 px-2 py-1 text-[11px] text-warn"
                  >
                    <div className="flex items-center gap-1 font-medium">
                      <AlertTriangle size={11} className="shrink-0" />
                      <span>计划冲突·待核对</span>
                    </div>
                    {plan.conflicts.slice(0, 3).map((c, idx) => (
                      <div key={idx} className="mt-0.5 text-[10.5px] opacity-90">
                        · {c.message}
                      </div>
                    ))}
                  </div>
                )}

                {(plan?.lastUpdatedLabel || plan?.lastUpdatedAt) && (
                  <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground/85">
                    {plan.lastUpdatedRelPath ? (
                      <button
                        type="button"
                        onClick={() =>
                          openFilePreview({
                            nodeId,
                            projectId,
                            threadId: null,
                            relPath: plan.lastUpdatedRelPath!,
                            preserveMainSelection: true,
                          })
                        }
                        className="truncate hover:text-foreground hover:underline"
                        title={plan.lastUpdatedRelPath}
                      >
                        {plan.lastUpdatedLabel || plan.lastUpdatedRelPath}
                      </button>
                    ) : (
                      <span className="truncate">{plan.lastUpdatedLabel}</span>
                    )}
                    {plan.lastUpdatedAt && (
                      <span className="shrink-0">{formatCompactTimestamp(plan.lastUpdatedAt)}</span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Badges Row (验收 + 在跑) */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 pb-2">
            <button
              type="button"
              data-testid="project-verify-badge"
              data-verify-status={verify?.summary.overallStatus ?? verifyStatus}
              aria-expanded={viewState.verifyExpanded}
              title={verifyBadge.title}
              onClick={() =>
                setProjectPanelViewState(nodeId, projectId, { verifyExpanded: !viewState.verifyExpanded })
              }
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85",
                badgeToneClass,
              )}
            >
              <span>{verifyBadge.label}</span>
            </button>

            <button
              type="button"
              data-testid="project-active-threads-badge"
              data-active-threads-status={entry?.activeThreadsStatus ?? "idle"}
              aria-expanded={activeThreadsOpen}
              title={activeThreadsFailed ? (entry?.activeThreadsError ?? "读取在跑对话失败") : undefined}
              onClick={() => {
                if (activeThreadsFailed && nodeOnline) {
                  void refreshProjectHarness(nodeId, projectId, { silent: false });
                  return;
                }
                setActiveThreadsOpen((open) => !open);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] transition-colors",
                activeThreadsFailed || approvalThreadCount > 0
                  ? "bg-warn/15 text-warn"
                  : erroredTotalCount > 0
                    ? "bg-destructive/15 text-destructive hover:bg-destructive/20"
                    : "bg-secondary text-foreground hover:bg-accent/70",
              )}
            >
              {!activeThreadsFailed && <ThreadStatusIndicator status={activeThreadStatus} />}
              <span>{activeThreadLabel}</span>
            </button>
          </div>

          {activeThreadsOpen && dropdownThreads.length > 0 && (
            <div
              data-testid="project-active-threads-dropdown"
              className="mx-3 mb-2 space-y-1 rounded-xl border border-border bg-card/85 p-2 text-[11px]"
            >
              {dropdownThreads.map((t, index) => {
                const status = threadActivities[index]?.unifiedStatus ?? (t.status === "error" ? "error" : "idle");
                const isSubagent = Boolean(t.parentThreadId);
                const statusText =
                  t.status === "error"
                    ? isSubagent
                      ? "派工出错"
                      : "对话出错"
                    : THREAD_STATUS_DEFAULT_LABEL[status];
                return (
                  <button
                    key={t.threadId}
                    type="button"
                    onClick={() => onOpenThread(nodeId, t.threadId)}
                    title={t.errorMessage ?? t.title ?? t.threadId}
                    className="flex w-full items-start gap-1.5 rounded-lg px-2 py-1 text-left transition-colors hover:bg-accent/60"
                  >
                    <ThreadStatusIndicator status={status} className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        {isSubagent && (
                          <span className="shrink-0 rounded bg-secondary px-1 py-0 text-[9.5px] text-muted-foreground">
                            派工
                          </span>
                        )}
                        <span className="min-w-0 truncate text-foreground">{t.title || t.threadId}</span>
                      </div>
                      {t.status === "error" && t.errorMessage && (
                        <div className="mt-0.5 truncate text-[10px] text-destructive/90">{t.errorMessage}</div>
                      )}
                    </div>
                    <span
                      className={cn(
                        "shrink-0 text-[10px]",
                        t.status === "error" ? "font-medium text-destructive" : "text-muted-foreground",
                      )}
                    >
                      {statusText}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {viewState.verifyExpanded && (
            <div ref={verifySectionRef}>
            <ProjectVerifySection
              nodeId={nodeId}
              projectId={projectId}
              nodeOnline={nodeOnline}
              verify={verify}
              verifyStatus={verifyStatus}
              verifyError={entry?.verifyError ?? null}
              runningCommandIds={entry?.runningCommandIds ?? {}}
              aligningDocs={Boolean(entry?.aligningDocs)}
              logsByRunId={entry?.logsByRunId ?? {}}
              expandedLogRunId={viewState.expandedLogRunId}
              activeThread={activeThread}
            />
            </div>
          )}

          {/* Scrollable Pipeline Body (.body) */}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {/* Compact Errored Subagents / Project Threads Alert */}
            {projectErrorThreads.all.length > 0 && (
              <div
                data-testid="project-error-threads-alert"
                className="mx-1 mb-2 space-y-1 rounded-xl border border-destructive/30 bg-destructive/10 p-2 text-xs"
              >
                <div className="flex items-center gap-1.5 font-medium text-destructive">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span>
                    {erroredSubagentCount > 0
                      ? `${erroredSubagentCount} 个派工子代理出错`
                      : `${erroredMainCount} 个项目对话出错`}
                    {erroredSubagentCount > 0 && erroredMainCount > 0 ? ` · ${erroredMainCount} 个对话出错` : ""}
                  </span>
                </div>
                {projectErrorThreads.all.slice(0, 5).map((t) => {
                  const isSubagent = Boolean(t.parentThreadId);
                  return (
                    <button
                      key={t.threadId}
                      type="button"
                      data-testid={`project-error-thread-${t.threadId}`}
                      title={t.errorMessage ?? t.title ?? t.threadId}
                      onClick={() => onOpenThread(nodeId, t.threadId)}
                      className="flex w-full items-start gap-1.5 rounded-lg bg-card/80 px-2 py-1.5 text-left transition-colors hover:bg-card"
                    >
                      <span className="mt-0.5 shrink-0 rounded bg-destructive/15 px-1.5 py-0 text-[10px] font-semibold text-destructive">
                        {isSubagent ? "派工出错" : "对话出错"}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">{t.title || t.threadId}</div>
                        {t.errorMessage && (
                          <div className="mt-0.5 truncate text-[10.5px] text-destructive/90">{t.errorMessage}</div>
                        )}
                      </div>
                      <span className="mt-0.5 shrink-0 text-[10px] text-primary">查看 ›</span>
                    </button>
                  );
                })}
                {projectErrorThreads.all.length > 5 && (
                  <div className="px-1 text-[10.5px] text-destructive/85">
                    另有 {projectErrorThreads.all.length - 5} 条异常对话，点击上方状态胶囊查看全部
                  </div>
                )}
              </div>
            )}

            {/* N 件等你 Yellow Bar */}
            {awaiting.length > 0 && (
              <div className="mx-1 mb-2">
                <button
                  type="button"
                  data-testid="project-awaiting-bar"
                  aria-expanded={viewState.waitingExpanded}
                  onClick={() =>
                    setProjectPanelViewState(nodeId, projectId, { waitingExpanded: !viewState.waitingExpanded })
                  }
                  className="flex w-full items-center gap-1.5 rounded-xl border border-warn/30 bg-warn/12 px-2.5 py-1.5 text-left text-xs text-warn transition-colors hover:bg-warn/18"
                >
                  <strong className="font-semibold">{awaiting.length} 件等你</strong>
                  {awaitingBreakdown && <span className="text-foreground/80">{awaitingBreakdown}</span>}
                  <span className="ml-auto shrink-0">{viewState.waitingExpanded ? "收起" : "看 ›"}</span>
                </button>
                {viewState.waitingExpanded && (
                  <div
                    data-testid="project-awaiting-list"
                    className="mt-1 space-y-1 rounded-xl border border-warn/25 bg-card p-1.5 text-xs"
                  >
                    {awaiting.map((item) => (
                      <button
                        key={item.decisionId}
                        type="button"
                        data-testid={`project-awaiting-item-${item.decisionId}`}
                        onClick={() => openAwaitingDecisionTarget(item, plan, { nodeId, projectId, onOpenThread })}
                        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent/60"
                      >
                        <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0 text-[10px] font-semibold text-warn">
                          {item.waitingLabel || (item.waitingKind === "verify" ? "等你验" : "等你定")}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                        <span className="shrink-0 text-[10px] text-primary">
                          {item.inboxItemId ? "去待办 ›" : "看原文 ›"}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {plan && plan.status !== "absent" && (
              <ProjectPanelPipelineView
                nodeId={nodeId}
                projectId={projectId}
                nodeOnline={nodeOnline}
                viewState={viewState}
                doingItems={doingItems}
                verifyItems={verifyItems}
                todoItems={todoItems}
                doneItems={doneItems}
                dedupedIdeas={dedupedIdeas}
                recentMistakes={plan.recentMistakes}
                promotingIdeaIds={entry?.promotingIdeaIds ?? {}}
                onInsertTodo={handleInsertTodo}
                onInsertIdea={handleInsertIdea}
                onPromoteIdea={(it) => void handlePromoteIdea(it)}
                onOpenSource={handleOpenSource}
              />
            )}

            {/* Collapsible Task Packets & Handoffs Archive */}
            <ProjectTaskPacketsSection
              nodeId={nodeId}
              projectId={projectId}
              nodeOnline={nodeOnline}
              expanded={viewState.packetsExpanded}
              expandedPacketRelPath={viewState.expandedPacketRelPath}
              packetsStatus={entry?.packetsStatus ?? "idle"}
              packets={entry?.packets ?? []}
              packetsError={entry?.packetsError ?? null}
              packetDetails={entry?.packetDetails ?? {}}
              onOpenSource={handleOpenSource}
              onOpenThread={onOpenThread}
            />
          </div>
        </>
      )}
    </div>
  );
}
