import { CheckCircle2, FileText, Play, RefreshCw, Sparkles, XCircle } from "lucide-react";
import { toast } from "sonner";
import type { ProjectHarnessVerifyState, ProjectVerifyRunRecord } from "../../../shared/contracts/projectHarnessVerify";
import type { KernelSnapshot } from "../../../shared/protocol";
import { errorLabel } from "../../store/nodeConnectionStore";
import {
  alignProjectHarnessDocs,
  loadProjectVerifyLog,
  refreshProjectHarness,
  runProjectVerifyCommand,
  setProjectPanelViewState,
  type HarnessSliceStatus,
  type VerifyLogEntry,
} from "../../store/projectHarnessStore";
import { Btn, Tag, cn } from "../../ui";
import { formatCompactTimestamp } from "./projectPanelUtils";

function runStatusLabel(run: ProjectVerifyRunRecord): { text: string; tone: string } {
  if (run.status === "pass" && run.staleAfterCodeEdit) {
    return { text: "待复验", tone: "bg-warn/15 text-warn" };
  }
  switch (run.status) {
    case "pass":
      return { text: "通过", tone: "bg-ok/15 text-ok" };
    case "zero_tests_fail":
      return { text: "0 用例拦截", tone: "bg-destructive/15 text-destructive" };
    case "incomplete_evidence":
      return { text: "证据不全", tone: "bg-warn/15 text-warn" };
    case "fail":
    case "error":
      return { text: "失败", tone: "bg-destructive/15 text-destructive" };
  }
}

export interface ProjectVerifySectionProps {
  nodeId: string;
  projectId: string;
  nodeOnline: boolean;
  verify: ProjectHarnessVerifyState | null;
  verifyStatus: HarnessSliceStatus;
  verifyError: string | null;
  runningCommandIds: Record<string, boolean>;
  aligningDocs: boolean;
  logsByRunId: Record<string, VerifyLogEntry>;
  expandedLogRunId: string | null;
  activeThread?: KernelSnapshot["threads"][number];
}

export function ProjectVerifySection({
  nodeId,
  projectId,
  nodeOnline,
  verify,
  verifyStatus,
  verifyError,
  runningCommandIds,
  aligningDocs,
  logsByRunId,
  expandedLogRunId,
  activeThread,
}: ProjectVerifySectionProps) {
  const canAlignActiveThread = Boolean(
    activeThread &&
      activeThread.projectId === projectId &&
      !activeThread.archived &&
      activeThread.originKind !== "room" &&
      activeThread.status !== "running" &&
      activeThread.status !== "waiting_approval",
  );

  async function handleRun(commandId: string, name: string) {
    try {
      const res = await runProjectVerifyCommand(nodeId, projectId, commandId);
      if (res.inProgress) {
        toast.info(`「${name}」已在后台运行中`);
      } else if (res.run?.mutatedDuringRun || res.run?.staleAfterCodeEdit) {
        toast.warning("验收期间业务代码有改动，结果已标记为待复验");
      } else if (res.run?.status === "zero_tests_fail") {
        toast.error(`「${name}」拦截到 0 用例假绿`);
      } else if (res.run?.status === "pass" && res.state.summary.overallStatus === "pass") {
        toast.success(`「${name}」验收通过`);
      } else if (res.run?.status === "pass") {
        toast.info(`「${name}」单命令已通过（当前整体验收：${res.state.summary.statusLabel}）`);
      } else if (res.run) {
        toast.error(`「${name}」未通过（退出码 ${res.run.exitCode}）`);
      }
    } catch (err) {
      toast.error(errorLabel(err));
    }
  }

  function handleToggleLog(runId: string) {
    if (expandedLogRunId === runId) {
      setProjectPanelViewState(nodeId, projectId, { expandedLogRunId: null });
      return;
    }
    setProjectPanelViewState(nodeId, projectId, { expandedLogRunId: runId });
    if (!logsByRunId[runId] || logsByRunId[runId].status === "error") {
      void loadProjectVerifyLog(nodeId, projectId, runId);
    }
  }

  async function handleAlignDocs() {
    if (!nodeOnline) {
      toast.error("来源机器离线，无法发起文档对齐");
      return;
    }
    if (!canAlignActiveThread || !activeThread) {
      toast.info("请先打开或选中该项目的一个空闲对话，再点击「一键对齐文档」");
      return;
    }
    try {
      await alignProjectHarnessDocs(nodeId, projectId, activeThread.threadId);
      toast.success("已发起受限「对齐文档」回合（仅同步 docs/harness/，不改业务代码）");
    } catch (err) {
      toast.error(errorLabel(err));
    }
  }

  return (
    <div
      data-testid="project-verify-details"
      className="mx-3 mb-2 space-y-2 rounded-xl border border-border bg-card/85 p-2.5 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">验收明细</span>
        <div className="flex items-center gap-1">
          <Btn
            size="xs"
            variant="outline"
            loading={aligningDocs}
            disabled={aligningDocs || !nodeOnline}
            data-testid="project-align-docs-btn"
            title={
              canAlignActiveThread
                ? "走服务端受限通道同步 docs/harness/（仅更新计划文档，不改业务代码、不污染本人原话）"
                : "请先打开或选中该项目的一个空闲对话"
            }
            onClick={() => void handleAlignDocs()}
            className="h-6 gap-1 px-2 text-[10.5px]"
          >
            <Sparkles size={11} />
            一键对齐文档
          </Btn>
          <Btn
            size="xs"
            variant="ghost"
            disabled={!nodeOnline}
            aria-label="刷新验收状态"
            title="刷新验收状态"
            onClick={() => void refreshProjectHarness(nodeId, projectId, { silent: false })}
            className="size-6 justify-center px-0"
          >
            <RefreshCw size={11} />
          </Btn>
        </div>
      </div>

      {verifyStatus === "error" && verifyError && (
        <div className="rounded-lg bg-destructive/10 px-2 py-1.5 text-destructive">
          读取验收失败：{verifyError}
        </div>
      )}

      {verify && verify.summary.gaps.length > 0 && (
        <div className="space-y-0.5 rounded-lg border border-warn/30 bg-warn/10 px-2 py-1.5 text-[10.5px] text-warn">
          {verify.summary.gaps.map((gap, idx) => (
            <div key={idx}>· {gap}</div>
          ))}
        </div>
      )}

      {verify && verify.activeRuns.length > 0 && (
        <div className="space-y-1">
          {verify.activeRuns.map((run) => (
            <div key={run.runId} className="flex items-center justify-between gap-2 rounded-lg bg-primary/10 px-2 py-1 text-primary">
              <span className="truncate font-medium">正在运行：{run.name}</span>
              <span className="shrink-0 text-[10px] opacity-80">{formatCompactTimestamp(run.startedAt)}</span>
            </div>
          ))}
        </div>
      )}

      {verify && verify.commands.length === 0 ? (
        <p className="text-muted-foreground">尚未在项目设置中登记验收命令。</p>
      ) : (
        <div className="space-y-1.5">
          {(verify?.commands ?? []).map((cmd) => {
            const latest = verify?.latestRunsByCommandId[cmd.commandId] ?? null;
            const isRunning =
              Boolean(runningCommandIds[cmd.commandId]) ||
              Boolean(verify?.activeRuns.some((a) => a.commandId === cmd.commandId));
            const statusMeta = latest ? runStatusLabel(latest) : null;
            const logEntry = latest ? logsByRunId[latest.runId] : undefined;
            const isLogOpen = Boolean(latest && expandedLogRunId === latest.runId);
            return (
              <div key={cmd.commandId} className="rounded-lg border border-border/70 bg-background/70 p-2">
                <div className="flex items-center gap-1.5">
                  {latest?.status === "pass" && !latest.staleAfterCodeEdit ? (
                    <CheckCircle2 size={12} className="shrink-0 text-ok" />
                  ) : latest ? (
                    <XCircle size={12} className="shrink-0 text-destructive" />
                  ) : null}
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={cmd.command}>
                    {cmd.name}
                  </span>
                  <Tag className="shrink-0 bg-secondary px-1 py-0 text-[9.5px] text-muted-foreground">
                    {cmd.kind === "test" ? "测试" : "检查"} · {cmd.scope === "partial" ? "局部" : "全量"}
                  </Tag>
                  {statusMeta && (
                    <Tag className={cn("shrink-0 px-1 py-0 text-[9.5px]", statusMeta.tone)}>{statusMeta.text}</Tag>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground">
                  {latest ? (
                    <>
                      <span>{formatCompactTimestamp(latest.ranAt)}</span>
                      {latest.testCount != null && (
                        <span className="num">
                          {latest.passedCount ?? latest.testCount} 过 / {latest.failedCount ?? 0} 败
                          {latest.skippedCount ? ` / ${latest.skippedCount} 跳` : ""}
                        </span>
                      )}
                      {latest.staleAfterCodeEdit && <span className="text-warn">代码有新改动</span>}
                    </>
                  ) : (
                    <span>尚未运行</span>
                  )}
                  <div className="ml-auto flex items-center gap-1">
                    {latest && (
                      <button
                        type="button"
                        data-testid={`verify-log-btn-${cmd.commandId}`}
                        onClick={() => handleToggleLog(latest.runId)}
                        className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10"
                      >
                        <FileText size={10} />
                        {isLogOpen ? "收起日志" : "查看日志"}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid={`verify-run-btn-${cmd.commandId}`}
                      disabled={!nodeOnline || isRunning}
                      onClick={() => void handleRun(cmd.commandId, cmd.name)}
                      className="inline-flex items-center gap-0.5 rounded border border-border bg-card px-1.5 py-0.5 text-[10px] text-foreground hover:bg-accent disabled:opacity-45"
                    >
                      <Play size={9} />
                      {isRunning ? "运行中…" : "重跑验收"}
                    </button>
                  </div>
                </div>
                {isLogOpen && latest && (
                  <div
                    data-testid={`verify-log-box-${latest.runId}`}
                    className="mt-1.5 rounded-md border border-border/70 bg-sidebar p-2 font-mono text-[10px] leading-relaxed text-foreground/90"
                  >
                    {logEntry?.status === "loading" ? (
                      <span className="text-muted-foreground">正在读取日志…</span>
                    ) : logEntry?.status === "error" ? (
                      <span className="text-destructive">{logEntry.error || "日志读取失败"}</span>
                    ) : logEntry?.log ? (
                      <div className="max-h-56 overflow-auto whitespace-pre-wrap break-all">
                        {logEntry.log.content || "（空日志）"}
                        {logEntry.log.truncated && "\n…（日志已截断）"}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
