import { useEffect, useMemo, useState } from "react";
import { Clock, PanelLeftClose, Play, Plus, Settings, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { formatRelativeTime } from "../../../shared/format";
import type { ScheduleRecord } from "../../../shared/protocol";
import { deleteSchedule, errorLabel, runSchedule, updateSchedule, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { AnchoredPopover } from "../../ui/AnchoredPopover";
import { BotEditorForm, isBotNodeFilter, matchesBotNodeFilter, type BotEditor, type BotNodeFilter } from "../../widgets/BotEditorForm";
import { describeScheduleUi, estimateNextCronRun, parseCronToScheduleUi } from "../../widgets/ScheduleFrequencyPicker";
import type { SelectedSchedule } from "../../widgets/AppShell/Sidebar";
import { ThreadBrandIcon } from "../../widgets/BrandIcons";
import { formatSidebarRelativeTime } from "../../widgets/AppShell/SidebarSections";
import {
  Btn,
  Card,
  EmptyState,
  PageHeader,
  PageShell,
  PageSubBar,
  Seg,
  Switch,
  Tag,
  cn,
  formatTime,
  useUiPersistedState,
} from "../../ui";

const fail = (e: unknown) => toast.error(errorLabel(e));
const stepOutcome = { error: "上次出错", ok: "上次成功", cancelled: "上次已取消" } as const;

export type { SelectedSchedule } from "../../widgets/AppShell/Sidebar";

function scheduleFreq(job: ScheduleRecord): string {
  return job.cronText && job.cronText !== job.cron ? job.cronText : describeScheduleUi(parseCronToScheduleUi(job.cron));
}

function ScheduleEnableSwitch({ nodeId, job }: { nodeId: string; job: ScheduleRecord }) {
  return (
    <Switch
      label={(job.enabled ? "暂停 " : "启用 ") + job.name}
      on={job.enabled}
      onChange={(enabled) =>
        void updateSchedule(nodeId, job.scheduleId, { enabled }).then(
          () => toast.success(enabled ? "已启用「" + job.name + "」" : "已暂停「" + job.name + "」"),
          fail,
        )
      }
    />
  );
}

function buildDefaultModelByNode(allNodes: Record<string, NodeView>) {
  const byNode = new Map<string, Record<string, string>>();
  for (const n of Object.values(allNodes)) {
    if (n.status !== "online" || !n.snapshot) continue;
    const map: Record<string, string> = {};
    for (const entry of n.snapshot.entries ?? []) {
      const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
      if (!candidate) continue;
      map[entry.id] = candidate;
      const canonical = normalizeBrandId(entry.id);
      if (canonical !== "unknown" && !map[canonical]) map[canonical] = candidate;
    }
    byNode.set(n.config.nodeId, map);
  }
  return byNode;
}

export function ScheduleSidebarPane({
  mac = false, collapsed = false, onCollapse, selectedSchedule, onSelectSchedule, onEditExternal,
}: {
  mac?: boolean; collapsed?: boolean; onCollapse?: () => void;
  selectedSchedule?: SelectedSchedule; onSelectSchedule: (nodeId: string, scheduleId: string) => void;
  onEditExternal?: { seq: number; editor: BotEditor };
}) {
  const allNodes = useWorkbench((s) => s.nodes);
  const nodes = Object.values(allNodes).filter((n) => n.status === "online" && n.snapshot);
  const multi = nodes.length > 1;
  const defaultModelByNode = useMemo(() => buildDefaultModelByNode(allNodes), [allNodes]);
  const [nodeFilter, setNodeFilter] = useUiPersistedState<BotNodeFilter>("syn-ui:schedule-node-filter", "all", isBotNodeFilter);
  const [editor, setEditor] = useState<BotEditor>();
  const [running, setRunning] = useState<Set<string>>(() => new Set());
  const [threadMenu, setThreadMenu] = useState<{ x: number; y: number; threadId?: string }>();

  useEffect(() => {
    if (onEditExternal) setEditor(onEditExternal.editor);
  }, [onEditExternal?.seq]);

  const scopedNodes = nodes.filter((n) => matchesBotNodeFilter(n, nodeFilter));
  const filterEmpty = nodes.length > 0 && scopedNodes.length === 0;
  const schedules = scopedNodes.flatMap((node) => (node.snapshot?.schedules ?? []).map((job) => ({ node, job })));
  const noMachine = nodes.length ? undefined : "机器未连接，暂时不能新建";

  async function removeSchedule(id: string, j: ScheduleRecord) {
    try {
      await deleteSchedule(id, j.scheduleId);
      toast.success("已将定时任务「" + j.name + "」移入回收站", { description: "可在 30 天内于「历史与撤销 → 回收站」恢复，历史对话已保留" });
    } catch (e) { fail(e); }
  }

  async function runNow(id: string, j: ScheduleRecord) {
    const key = id + ":" + j.scheduleId;
    setRunning((prev) => new Set(prev).add(key));
    try {
      await runSchedule(id, j.scheduleId);
      toast.success("已开始执行「" + j.name + "」");
    } catch (e) { fail(e); } finally {
      setRunning((prev) => { if (!prev.has(key)) return prev; const next = new Set(prev); next.delete(key); return next; });
    }
  }

  async function copyThreadId(threadId: string) {
    setThreadMenu(undefined);
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(threadId);
      else {
        const area = document.createElement("textarea");
        area.value = threadId; area.style.position = "fixed"; area.style.opacity = "0";
        document.body.append(area); area.select(); document.execCommand("copy"); area.remove();
      }
      toast.success("已复制对话 ID");
    } catch { toast.error("复制失败"); }
  }

  return (
    <div data-testid="schedule-sidebar-pane" className="flex min-h-0 flex-1 flex-col">
      <div data-testid="sidebar-top-bar" className="app-drag flex shrink-0 items-center gap-1.5 px-2 pb-1.5 pt-2.5">
        <button
          type="button" disabled={!!noMachine} title={noMachine ?? "新建定时任务"} aria-label="新建定时任务"
          onClick={() => setEditor({ kind: "schedule" })}
          className="app-no-drag flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-accent/70 px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
        >
          <Plus size={14} className="shrink-0 text-primary" />
          <span className="truncate">新建定时任务</span>
        </button>
        <button
          type="button" data-testid="sidebar-collapse-btn" onClick={() => onCollapse?.()}
          title={`收起侧栏（${mac ? "⌘" : "Ctrl+"}B）`} aria-label="收起侧栏" aria-expanded={!collapsed} aria-controls="workbench-sidebar"
          className="app-no-drag grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div data-testid="schedule-sidebar-node-filter" className="shrink-0 px-2.5 pb-2">
        <Seg<BotNodeFilter> value={nodeFilter} onChange={setNodeFilter} options={[{ v: "all", l: "全部" }, { v: "wsl", l: "WSL" }, { v: "mac", l: "Mac" }]} className="grid w-full grid-cols-3" />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!nodes.length ? (
          <EmptyState icon={<Clock size={20} />} title="没有在线机器" hint="连接一台机器后可查看和管理定时任务" />
        ) : filterEmpty ? (
          <EmptyState
            icon={<Clock size={20} />}
            title={`当前没有在线的 ${nodeFilter === "mac" ? "Mac" : "WSL"} 节点`}
            hint="可切换到「全部」查看其他在线机器上的定时任务"
            action={<Btn size="xs" variant="outline" onClick={() => setNodeFilter("all")}>查看全部节点</Btn>}
          />
        ) : !schedules.length ? (
          <EmptyState
            icon={<Clock size={20} />}
            title="还没有定时任务"
            hint="点上方「新建定时任务」，按周期自动执行巡检或汇总"
          />
        ) : (
          <div className="space-y-0.5">
            {schedules.map(({ node, job: j }) => {
              const id = node.config.nodeId;
              const key = `${id}:${j.scheduleId}`;
              const isCurrent = selectedSchedule?.nodeId === id && selectedSchedule.scheduleId === j.scheduleId;
              const isRunning = running.has(key);
              const updatedAt = j.lastRunAt ?? j.updatedAt ?? j.createdAt;
              const previewLine = [multi ? node.config.label : undefined, scheduleFreq(j), j.lastOutcome && j.lastOutcome !== "error" ? stepOutcome[j.lastOutcome] : undefined, j.prompt].filter(Boolean).join(" · ");
              return (
                <div key={key} data-schedule-row={key} className={cn("group/row relative flex items-center", !j.enabled && "opacity-70")}>
                  <button
                    type="button"
                    onClick={() => onSelectSchedule(id, j.scheduleId)}
                    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setThreadMenu({ x: e.clientX, y: e.clientY, threadId: j.lastThreadId ?? undefined }); }}
                    aria-current={isCurrent ? "page" : undefined}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 pr-9 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                  >
                    <ThreadBrandIcon entryId={j.entryId} modelId={j.modelId} defaultModelByEntry={defaultModelByNode.get(id)} className="size-4 shrink-0" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex w-full min-w-0 items-center gap-1.5">
                        {j.lastOutcome === "error" && (
                          <span aria-hidden title="上次出错" className="size-1.5 shrink-0 rounded-full bg-destructive" />
                        )}
                        <span title={j.name} className={cn("min-w-0 flex-1 truncate text-[13px] leading-snug", isCurrent ? "font-medium text-foreground" : "font-normal text-foreground/88")}>
                          {j.name}
                        </span>
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <p title={previewLine} className="min-w-0 flex-1 truncate text-[11px] leading-4 text-muted-foreground/80">
                          {scheduleFreq(j)}{multi ? ` · ${node.config.label}` : ""}
                        </p>
                        <div data-schedule-row-meta className="flex shrink-0 items-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                          {j.lastOutcome === "error" ? (
                            <Tag className="shrink-0 bg-destructive/12 text-destructive text-[10px]">上次出错</Tag>
                          ) : (
                            <Tag className={cn("shrink-0 text-[10px]", j.enabled ? "bg-ok/12 text-ok" : undefined)}>{j.enabled ? "已启用" : "已暂停"}</Tag>
                          )}
                          <span title={formatTime(updatedAt)} className="num shrink-0 text-[11px] text-muted-foreground/75">{formatSidebarRelativeTime(updatedAt)}</span>
                        </div>
                      </div>
                    </div>
                  </button>
                  <div className="absolute right-2 top-2 flex items-center gap-0.5 rounded-md bg-background/85 backdrop-blur-xs" onClick={(e) => e.stopPropagation()}>
                    <button type="button" title={`立即执行「${j.name}」`} aria-label={`立即执行 ${j.name}`} disabled={isRunning} onClick={() => void runNow(id, j)} className="pointer-events-none grid size-5 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus:pointer-events-auto focus:opacity-100 disabled:opacity-40"><Play size={11} /></button>
                    <button type="button" title={`编辑定时任务「${j.name}」`} aria-label={`编辑定时任务 ${j.name}`} onClick={() => setEditor({ kind: "schedule", nodeId: id, job: j })} className="pointer-events-none grid size-5 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus:pointer-events-auto focus:opacity-100"><Settings size={11} /></button>
                    <button type="button" title={`删除定时任务「${j.name}」`} aria-label={`删除定时任务 ${j.name}`} onClick={() => void removeSchedule(id, j)} className="pointer-events-none grid size-5 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus:pointer-events-auto focus:opacity-100"><Trash2 size={11} /></button>
                    <ScheduleEnableSwitch nodeId={id} job={j} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {editor && <BotEditorForm key={`schedule:${editor.nodeId ?? ""}:${editor.kind === "schedule" ? (editor.job?.scheduleId ?? "new") : "new"}`} editor={editor} close={() => setEditor(undefined)} />}
      <AnchoredPopover
        open={Boolean(threadMenu)} onClose={() => setThreadMenu(undefined)} anchorPoint={threadMenu ? { x: threadMenu.x, y: threadMenu.y } : null}
        placement="bottom" align="start" gap={2} topSafeInset={40} avoidSidebar={false} role="menu" ariaLabel="定时任务快捷菜单"
        className="min-w-36 rounded-lg border bg-popover p-1 text-xs shadow-lg"
      >
        <button type="button" role="menuitem" disabled={!threadMenu?.threadId} title={threadMenu?.threadId ? undefined : "这个任务还没有运行过"} onClick={() => threadMenu?.threadId && void copyThreadId(threadMenu.threadId)} className="flex w-full rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45">复制最近对话 ID</button>
        <button type="button" role="menuitem" onClick={() => setThreadMenu(undefined)} className="flex w-full rounded px-2.5 py-1.5 text-left text-muted-foreground hover:bg-accent">取消</button>
      </AnchoredPopover>
    </div>
  );
}

/** Slim top ribbon shown above a schedule's execution thread inside the Schedules main canvas. */
export function BotScheduleRibbon({ node, job, onEdit }: { node: NodeView; job: ScheduleRecord; onEdit: () => void }) {
  const [running, setRunning] = useState(false);
  const id = node.config.nodeId;
  const nextRun = job.enabled ? estimateNextCronRun(job.cron) : null;

  async function triggerRun() {
    setRunning(true);
    try { await runSchedule(id, job.scheduleId); toast.success("已开始执行「" + job.name + "」"); }
    catch (e) { fail(e); } finally { setRunning(false); }
  }

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-sidebar/55 px-4 py-1.5 text-xs">
      <Clock size={13} className="shrink-0 text-muted-foreground" />
      <span className="font-medium text-foreground">{job.name}</span>
      <Tag>{scheduleFreq(job)}</Tag>
      {nextRun && <span className="text-[11px] text-muted-foreground" title={`下次预计运行：${nextRun.toLocaleString("zh-CN")}`}>下次 {formatTime(nextRun)}</span>}
      {job.lastRunAt && <span className="text-[11px] text-muted-foreground" title={formatTime(job.lastRunAt)}>上次 {formatRelativeTime(job.lastRunAt)}</span>}
      <div className="ml-auto flex items-center gap-2">
        <ScheduleEnableSwitch nodeId={id} job={job} />
        <Btn size="xs" variant="outline" loading={running} onClick={() => void triggerRun()}>{!running && <Play size={11} />}立即执行</Btn>
        <Btn size="xs" onClick={onEdit}>编辑任务</Btn>
      </div>
    </div>
  );
}

/** Main canvas shown when a schedule is selected and has not run yet. */
export function BotScheduleStage({
  node, job, onEdit, onOpenThread,
}: {
  node: NodeView; job: ScheduleRecord; onEdit: () => void; onOpenThread?: (nodeId: string, threadId: string) => void;
}) {
  const [running, setRunning] = useState(false);
  const id = node.config.nodeId;
  const project = node.snapshot?.projects.find((p) => p.projectId === job.projectId)?.name;
  const nextRun = job.enabled ? estimateNextCronRun(job.cron) : null;
  const hasLastThread = Boolean(job.lastThreadId && node.snapshot?.threads.some((t) => t.threadId === job.lastThreadId));

  async function triggerRun() {
    setRunning(true);
    try { await runSchedule(id, job.scheduleId); toast.success("已开始执行「" + job.name + "」"); }
    catch (e) { fail(e); } finally { setRunning(false); }
  }

  return (
    <PageShell
      data-testid="schedules-stage"
      className="@container text-[13px]"
      contentClassName="flex min-h-full items-center justify-center p-6"
      header={<PageHeader title={job.name} sub={<Tag>{job.enabled ? "已启用" : "已暂停"}</Tag>} />}
      subBar={
        <PageSubBar
          left={
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <ScheduleEnableSwitch nodeId={id} job={job} />
              <span>{job.enabled ? "定时任务已启用" : "定时任务已暂停"}</span>
            </span>
          }
          right={
            <>
              {hasLastThread && job.lastThreadId && onOpenThread && (
                <Btn size="xs" variant="outline" onClick={() => onOpenThread(id, job.lastThreadId!)}>查看最近对话</Btn>
              )}
              <Btn size="xs" variant="outline" onClick={onEdit}>编辑定时任务</Btn>
              <Btn size="xs" variant="solid" loading={running} onClick={() => void triggerRun()}>{!running && <Play size={11} />}立即执行</Btn>
            </>
          }
        />
      }
    >
      <Card className="w-full max-w-lg space-y-4 p-5">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-accent text-foreground/80"><Clock size={18} /></span>
          <div className="min-w-0 flex-1">
            <h2 title={job.name} className="truncate text-sm font-medium text-foreground">{job.name}</h2>
            <p className="text-xs text-muted-foreground">{scheduleFreq(job)}{nextRun ? ` · 下次预计 ${formatTime(nextRun)}` : " · 当前已暂停"}{project ? ` · 项目：${project}` : ""}</p>
          </div>
        </div>
        <div className="rounded-lg bg-secondary/60 p-3 text-xs leading-relaxed text-foreground/90">
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">到点执行指令</div>
          <p className="whitespace-pre-wrap">{job.prompt}</p>
        </div>
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{job.lastRunAt ? `上次执行：${formatRelativeTime(job.lastRunAt)}` : "尚未执行过，点上方按钮可立即运行一次"}</span>
        </div>
      </Card>
    </PageShell>
  );
}

/** Empty stage shown on the Schedules view when no schedule is selected. */
export function SchedulesEmptyStage({ onCreateSchedule }: { onCreateSchedule: () => void }) {
  const nodes = useWorkbench((s) => s.nodes);
  const hasOnline = Object.values(nodes).some((n) => n.status === "online" && n.snapshot);

  return (
    <PageShell
      data-testid="schedules-view"
      className="text-[13px]"
      contentClassName="flex min-h-full items-center justify-center p-6"
      header={
        <PageHeader
          title="定时"
          sub="跨节点定时任务与运行记录"
        />
      }
    >
      <Card className="w-full max-w-md">
        <EmptyState
          icon={<Clock size={20} />}
          title={hasOnline ? "还没有选中的定时任务" : "没有在线机器"}
          hint={hasOnline ? "从左侧选择一个定时任务查看运行记录。" : "连接一台 Mac 或 WSL 机器后，即可查看并管理定时任务。"}
          action={
            hasOnline ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Btn size="xs" variant="solid" onClick={onCreateSchedule}>
                  <Plus size={12} />
                  新建定时任务
                </Btn>
              </div>
            ) : undefined
          }
        />
      </Card>
    </PageShell>
  );
}
