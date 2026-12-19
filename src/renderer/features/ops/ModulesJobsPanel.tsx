import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, Cpu, ListChecks } from "lucide-react";
import { toast } from "sonner";
import type { BackgroundJob } from "../../../shared/protocol";
import { errorLabel, governanceClient, recoverModule, useNodeRead } from "../../store/workbenchStore";
import { isBooleanRecord, pruneRecordKeys, usePersistedState } from "../../store/persistedState";
import { Btn, Card, Dot, EmptyState, Seg, Tag, cn, formatTime } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";

const moduleStatus = {healthy:["正常","text-ok border-ok/30","bg-ok"], degraded:["出错已暂停","text-warn border-warn/40","bg-warn"], stopped:["已停止","","bg-muted-foreground/50"]} as const;
const jobStatus = {queued:"排队中",running:"运行中",completed:"已完成",failed:"失败，等待重试",dead:"多次失败，已放弃",cancelled:"已取消"} as const;
const jobTone = {queued:"",running:"text-ok border-ok/30",completed:"text-ok border-ok/30",failed:"text-warn border-warn/40",dead:"text-destructive border-destructive/40",cancelled:""} as const;

/** Plain names for Syn's internal modules and job kinds; unknown ids fall back to the raw id. */
export const moduleNames: Record<string, string> = {
  core: "核心服务", governance: "安全确认", machines: "机器与运维", memory: "知识", workflows: "工作流与续费",
  conversations: "对话", terminal: "终端", automation: "定时与机器人", toolbox: "工具箱", gateway: "账号网关",
  notifications: "通知", settingsMcp: "设置与外部工具", jobs: "任务队列",
  evolution: "演进", friction: "摩擦反馈",
};
export const jobNames: Record<string, string> = {
  "renewals.sync": "同步续费台账",
  "ops.alerts": "检查运维告警",
  "ops.certs.sync": "同步证书到期",
  "ops.fleet.scan": "服务器巡检",
  "ops.scan": "服务器巡检",
  "ops.backup": "数据备份",
  "memory.distill": "知识沉淀",
  "memory.archive_distill": "归档沉淀",
  "schedule.run": "运行定时任务",
  "overview.refresh": "刷新总览",
};

type JobsFilter = "attention" | "completed" | "all";
const isJobsFilter = (v: unknown): v is JobsFilter => v === "attention" || v === "completed" || v === "all";
const attentionStatuses = new Set<BackgroundJob["status"]>(["running", "queued", "failed", "dead"]);
const finishedStatuses = new Set<BackgroundJob["status"]>(["completed", "cancelled"]);
const jobTime = (job: BackgroundJob) => job.finishedAt ?? job.updatedAt ?? job.createdAt;

type JobListRow =
  | { type: "job"; job: BackgroundJob }
  | { type: "group"; kind: string; jobs: BackgroundJob[]; dead?: boolean };

/** 运维 → 定时与后台: Syn's own background modules (health dot matrix) and its queued / failed jobs. */
export function ModulesJobsPanel({nodeId}: {nodeId: string}) {
  const [revision, setRevision] = useState(0);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [filter, setFilter] = usePersistedState<JobsFilter>("syn-ui:ops-jobs-filter", "attention", isJobsFilter);
  const [expandedKinds, setExpandedKinds] = usePersistedState<Record<string, boolean>>("syn-ui:ops-jobs-expanded-kinds", {}, isBooleanRecord);
  const modules = useNodeRead(nodeId, revision, useCallback(() => governanceClient(nodeId).listModules(), [nodeId]));
  const jobs = useNodeRead(nodeId, revision, useCallback(() => governanceClient(nodeId).listJobs(), [nodeId]));
  const refresh = () => setRevision(v => v + 1);
  // Keep the list current while it is on screen instead of asking the user to press 刷新.
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") refresh(); }, 15000);
    return () => clearInterval(timer);
  }, []);
  async function act(id: string, run: () => Promise<unknown>) {
    setBusyId(id);
    setError("");
    try { await run(); }
    catch (e) { setError(errorLabel(e)); }
    finally { refresh(); setBusyId(""); }
  }
  const list = modules?.data ?? [];
  const healthy = list.filter(m => m.status === "healthy").length;

  const allJobs = useMemo(
    () => [...(jobs?.data ?? [])].sort((a, b) => jobTime(b) - jobTime(a)),
    [jobs?.data],
  );
  const attentionJobs = useMemo(() => allJobs.filter((job) => attentionStatuses.has(job.status)), [allJobs]);
  const finishedJobs = useMemo(() => allJobs.filter((job) => finishedStatuses.has(job.status)), [allJobs]);
  const deadCount = useMemo(() => allJobs.filter((job) => job.status === "dead").length, [allJobs]);
  const completedCount = useMemo(() => allJobs.filter((job) => job.status === "completed").length, [allJobs]);
  const jobRows = useMemo<JobListRow[]>(() => {
    const rows: JobListRow[] = [];
    if (filter !== "completed") {
      const attentionUnits: { time: number; row: JobListRow }[] = [];
      const deadByKind = new Map<string, BackgroundJob[]>();
      for (const job of attentionJobs) {
        if (job.status !== "dead") {
          attentionUnits.push({ time: jobTime(job), row: { type: "job", job } });
          continue;
        }
        const existing = deadByKind.get(job.kind);
        if (existing) existing.push(job);
        else deadByKind.set(job.kind, [job]);
      }
      for (const [kind, groupedJobs] of deadByKind) {
        const time = jobTime(groupedJobs[0]);
        attentionUnits.push({
          time,
          row: groupedJobs.length === 1 ? { type: "job", job: groupedJobs[0] } : { type: "group", kind, jobs: groupedJobs, dead: true },
        });
      }
      rows.push(...attentionUnits.sort((a, b) => b.time - a.time).map((unit) => unit.row));
    }
    if (filter !== "attention") {
      const byKind = new Map<string, BackgroundJob[]>();
      for (const job of finishedJobs) {
        const existing = byKind.get(job.kind);
        if (existing) existing.push(job);
        else byKind.set(job.kind, [job]);
      }
      const groups = [...byKind.entries()].sort((a, b) => jobTime(b[1][0]) - jobTime(a[1][0]));
      for (const [kind, groupedJobs] of groups) {
        if (groupedJobs.length === 1) rows.push({ type: "job", job: groupedJobs[0] });
        else rows.push({ type: "group", kind, jobs: groupedJobs });
      }
    }
    return rows;
  }, [attentionJobs, filter, finishedJobs]);

  function countBadge(count: number, tone: "warn" | "muted" = "muted") {
    return <span className={cn("num rounded-full px-1.5 py-px text-[10px]", count && tone === "warn" ? "bg-warn/15 text-warn" : "bg-accent/80 text-muted-foreground")}>{count}</span>;
  }

  function renderJob(job: BackgroundJob) {
    const finished = finishedStatuses.has(job.status);
    const timing = job.status === "running"
      ? `开始于 ${formatTime(job.startedAt ?? job.updatedAt)}`
      : job.status === "completed"
        ? `完成于 ${formatTime(job.finishedAt ?? job.updatedAt)}`
        : job.status === "cancelled"
          ? `取消于 ${formatTime(job.finishedAt ?? job.updatedAt)}`
          : `下次执行：${formatTime(job.nextRunAt)}`;
    return <div key={job.id} className="flex items-start gap-3 rounded-lg bg-secondary/55 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2"><span className="text-xs font-medium" title={job.kind}>{jobNames[job.kind] ?? job.kind}</span><Tag className={jobTone[job.status]}>{jobStatus[job.status]}</Tag></div>
        <p className="text-xs text-muted-foreground">
          {finished ? timing : `已重试 ${Math.max(0, job.attempts - 1)} 次（最多 ${job.maxAttempts} 次） · ${timing}`}
          {finished && job.attempts > 1 ? ` · 重试 ${Math.max(0, job.attempts - 1)} 次后完成` : ""}
        </p>
        {job.lastError && <p className="text-xs text-muted-foreground">最近错误：{job.lastError}</p>}
      </div>
      {(job.status === "failed" || job.status === "dead") && <Btn variant="outline" size="xs" loading={busyId === job.id} disabled={!!busyId} onClick={() => void act(job.id, () => governanceClient(nodeId).retryJob(job.id))}>重试</Btn>}
      {job.status === "queued" && <Btn size="xs" title="不再执行这项排队中的任务" loading={busyId === job.id} disabled={!!busyId} onClick={() => void act(job.id, () => governanceClient(nodeId).cancelJob(job.id))}>取消排队</Btn>}
    </div>;
  }

  function renderGroup(kind: string, groupedJobs: BackgroundJob[], dead = false) {
    const latest = groupedJobs[0];
    const groupKey = dead ? `dead:${kind}` : kind;
    const expanded = !!expandedKinds[groupKey];
    const toggleExpanded = () => setExpandedKinds((prev) => pruneRecordKeys({ ...prev, [groupKey]: !expanded }));
    if (dead) {
      return <div key={"dead-group:" + kind} className="space-y-2 lg:col-span-2 xl:col-span-3">
        <div className="flex flex-wrap items-start gap-2 rounded-lg bg-secondary/55 px-3 py-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium" title={kind}>{jobNames[kind] ?? kind} · 多次失败（共 {groupedJobs.length} 条已放弃）</span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">最近：{formatTime(jobTime(latest))}{latest.lastError ? ` · 最近错误：${latest.lastError}` : ""}</p>
          </div>
          <Btn variant="outline" size="xs" loading={busyId === latest.id} disabled={!!busyId} onClick={() => void act(latest.id, () => governanceClient(nodeId).retryJob(latest.id))}>重试</Btn>
          <Btn size="xs" variant="outline" aria-expanded={expanded} onClick={toggleExpanded}>
            <ChevronDown size={12} className={cn("transition-transform", expanded && "rotate-180")} />
            {expanded ? "收起全部" : `展开全部 (${groupedJobs.length})`}
          </Btn>
        </div>
        {expanded && <div className="grid gap-2 lg:grid-cols-2">{groupedJobs.map(renderJob)}</div>}
      </div>;
    }
    const completedCount = groupedJobs.filter((job) => job.status === "completed").length;
    const cancelledCount = groupedJobs.length - completedCount;
    const summary = [
      completedCount ? `已完成 ${completedCount} 次` : "",
      cancelledCount ? `已取消 ${cancelledCount} 次` : "",
    ].filter(Boolean).join(" · ");
    return <div key={"group:" + kind} className="space-y-2 lg:col-span-2 xl:col-span-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-secondary/55 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium" title={kind}>{jobNames[kind] ?? kind}</span>
            <Tag className="text-ok border-ok/30">{summary}</Tag>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">最近：{formatTime(jobTime(latest))} · 已折叠重复完成的记录</p>
        </div>
        <Btn size="xs" variant="outline" aria-expanded={expanded} onClick={toggleExpanded}>
          <ChevronDown size={12} className={cn("transition-transform", expanded && "rotate-180")} />
          {expanded ? "收起明细" : `展开明细 (${groupedJobs.length})`}
        </Btn>
      </div>
      {expanded && <div className="grid gap-2 lg:grid-cols-2">{groupedJobs.map(renderJob)}</div>}
    </div>;
  }

  return <div className="space-y-4 break-words" data-ops-modules>
    {modules?.error || jobs?.error || error ? <AlertBanner variant="error">{modules?.error || jobs?.error || error}</AlertBanner> : null}
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-1.5 font-medium"><Cpu size={14} className="text-muted-foreground"/>后台模块</h2>
        {list.length > 0 && <span className={cn("text-xs", healthy === list.length ? "text-ok" : "text-warn")}>{healthy}/{list.length} 正常运行</span>}
      </div>
      {!modules && <p className="text-muted-foreground">正在读取模块…</p>}
      {modules?.data?.length === 0 && <EmptyState title="暂无后台模块" />}
      {list.length > 0 && <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {list.map(m => <div key={m.id} data-module={m.id} className={cn("flex items-start gap-2.5 rounded-lg bg-secondary/55 px-3 py-2", m.status === "degraded" && "bg-warn/10")}>
          <Dot c={moduleStatus[m.status][2]} className="mt-1.5 size-2"/>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2"><span className="truncate" title={m.name}>{moduleNames[m.id] ?? moduleNames[m.name] ?? m.name}</span> <Tag className={moduleStatus[m.status][1]}>{moduleStatus[m.status][0]}</Tag></div>
            {m.status === "degraded" && <p className="text-xs text-muted-foreground">{m.degradedReason || m.lastError || "原因未知"} · 错误 {m.faultCount} 次</p>}
            {m.status !== "healthy" && <Btn variant="outline" size="xs" loading={busyId === m.id} disabled={!!busyId} onClick={() => void act(m.id, () => recoverModule(nodeId, m.id))}>重新启用</Btn>}
          </div>
        </div>)}
      </div>}
    </Card>
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-1.5 font-medium"><ListChecks size={14} className="text-muted-foreground"/>后台任务</h2>
        {allJobs.length > 0 && <span className="text-xs text-muted-foreground">需要关注 {attentionJobs.length} · 历史完成 {finishedJobs.length}</span>}
      </div>
      {!jobs && <p className="text-muted-foreground">正在读取任务…</p>}
      {jobs?.data?.length === 0 && <EmptyState title="还没有后台任务" className="py-6"/>}
      {!!jobs?.data?.length && jobRows.length === 0 && filter === "attention" && (
        <EmptyState
          icon={<CheckCircle2 size={20} />}
          title="全部正常，没有异常或排队中的任务"
          hint="失败、排队和正在执行的任务会先出现在这里。"
          action={<Btn variant="outline" size="xs" onClick={() => setFilter("completed")}>查看已完成</Btn>}
          className="py-6"
        />
      )}
      {!!jobs?.data?.length && jobRows.length === 0 && filter !== "attention" && (
        <EmptyState title={filter === "completed" ? "还没有已完成的后台任务" : "没有匹配的后台任务"} className="py-6"/>
      )}
      {jobRows.length > 0 && (
        <div>
          <div className="grid gap-2 lg:grid-cols-2 xl:grid-cols-3">
            {jobRows.map((row) => row.type === "job" ? renderJob(row.job) : renderGroup(row.kind, row.jobs, row.dead))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
        <Seg<JobsFilter>
          value={filter}
          onChange={setFilter}
          options={[
            { v: "attention", l: <span className="inline-flex items-center gap-1">需要关注 {countBadge(attentionJobs.length, "warn")}</span> },
            { v: "completed", l: <span className="inline-flex items-center gap-1">已完成 {countBadge(finishedJobs.length)}</span> },
            { v: "all", l: <span className="inline-flex items-center gap-1">全部 {countBadge(allJobs.length)}</span> },
          ]}
        />
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {deadCount > 0 && <Btn
            variant="outline"
            size="xs"
            loading={busyId === "clear:dead"}
            disabled={!!busyId}
            onClick={() => void act("clear:dead", async () => {
              const { removed } = await governanceClient(nodeId).clearJobs(["dead", "cancelled"]);
              toast.success(`已清理 ${removed} 条历史失败任务`);
            })}
          >清理历史失败项</Btn>}
          {filter === "completed" && completedCount > 0 && <Btn
            size="xs"
            className="text-muted-foreground"
            loading={busyId === "clear:completed"}
            disabled={!!busyId}
            onClick={() => void act("clear:completed", async () => {
              const { removed } = await governanceClient(nodeId).clearJobs(["completed"]);
              toast.success(`已清空 ${removed} 条已完成任务`);
            })}
          >清空已完成</Btn>}
          <span className="text-[11px] text-muted-foreground">重复完成的任务按类型折叠，列表在容器内滚动</span>
        </div>
      </div>
    </Card>
  </div>;
}
