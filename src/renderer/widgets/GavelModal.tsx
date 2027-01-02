import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { projectGavelTwoColumnStatus } from "../../shared/gavelStatus";
import type { GavelTicket } from "../../shared/protocol";
import { reconcileGavel, awaitingGavel, focusGavel, confirmGavelTicketWithReceipt, errorLabel, rejectGavelTicket, useWorkbench } from "../store/workbenchStore";
import { Btn, Card, Modal, Tag } from "../ui";

const categories: Record<string, string> = {
  spend_or_billing: "涉及费用",
  architecture_or_service_switch: "切换服务",
  destructive_delete: "不可逆删除",
  identity_or_rules: "身份与规则",
  archive_item: "归档对话",
};
/** What happens after confirming, in one plain sentence. */
const consequences: Record<string, string> = {
  spend_or_billing: "这项操作可能产生实际费用，确认前请核对账号与金额。",
  architecture_or_service_switch: "会切换当前正在使用的服务或版本，操作后会影响后续请求走向。",
  destructive_delete: "删除后将无法从回收站找回，请确认不再需要这些内容。",
  identity_or_rules: "会直接改写助理遵守的身份设定或红线规则，请确认变更符合你的意图。",
  archive_item: "归档后该对话会从左侧活跃列表移入「已归档」，随时可查看或恢复。",
};
const descriptions: Record<string, string> = {
  gateway_account_delete: "彻底删除账号",
  update_thread: "将对话归档", approve_whoami_proposal: "采用新的身份说明",
  delete_trash_item: "永久删除回收站里的内容", upgrade_apply: "安装新版本",
  upgrade_rollback: "退回上一个版本", "gateway.upgrades.rollback": "退回上一个分流服务版本",
  desktop_upgrade_apply: "执行桌面端成对安全升级", desktop_upgrade_rollback: "回退桌面端到上一正常版本",
  "gateway.upgrades.stage-verify": "下载并检查分流服务新版本",
  start_tool: "启动包含删除命令的工具", run_tool: "运行包含删除命令的工具",
  "terminals.input.post": "向终端发送删除命令",
};
/** Who started an action, in plain words. Unknown callers read as 系统 rather than a raw identifier. */
const callerNames: Record<string,string> = {
  desktop: "你（桌面端）", remote: "远程工作台", cli: "命令行", mcp: "外部工具（MCP）", bot: "机器人", feishu: "飞书",
  legacy: "旧版访问口令", ai: "AI", agent: "AI", system: "系统", scheduler: "定时任务", schedule: "定时任务", kernel: "系统", assistant: "总控助理",
};
export const callerLabel = (caller: string) => callerNames[caller] ?? "系统";
export function gavelTitle(ticket: GavelTicket) {
  if (ticket.summary === ticket.capabilityId) return descriptions[ticket.capabilityId] ?? "一项需要你确认的操作";
  // The binding stays in the ticket for non-UI callers. The card names the machine separately.
  if (ticket.capabilityId === "gateway_account_delete") {
    const end = ticket.summary.lastIndexOf(" · 目标实例：");
    if (end > 0) return ticket.summary.slice(0, end);
  }
  return ticket.summary;
}

export function useClock(active: boolean, interval = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [active, interval]);
  return now;
}

export function GavelTwoColumnBadges({ ticket, now }: { ticket: GavelTicket; now?: number }) {
  const proj = projectGavelTwoColumnStatus(ticket, now);
  const confirmTone =
    proj.confirmationStatus === "approved"
      ? "border-ok/30 bg-ok/10 text-ok"
      : proj.confirmationStatus === "rejected"
        ? "border-destructive/30 bg-destructive/10 text-destructive"
        : proj.confirmationStatus === "expired"
          ? "border-border bg-secondary text-muted-foreground"
          : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  const execTone =
    proj.executionStatus === "succeeded"
      ? "border-ok/30 bg-ok/10 text-ok"
      : proj.executionStatus === "failed"
        ? "border-destructive/30 bg-destructive/10 text-destructive"
        : proj.executionStatus === "running"
          ? "border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300"
          : proj.executionStatus === "unknown"
            ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
            : "border-border bg-secondary text-muted-foreground";
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="gavel-two-column-status">
      <span data-testid="gavel-confirmation-status"><Tag className={confirmTone}>确认状态：{proj.confirmationLabel}</Tag></span>
      <span data-testid="gavel-execution-status"><Tag className={execTone}>执行结果：{proj.executionLabel}</Tag></span>
    </div>
  );
}

export function GavelCard({nodeId, label, ticket, now}: {
  nodeId: string; label: string; ticket: GavelTicket; now: number;
}) {
  const [busy, setBusy] = useState<"confirm" | "reject">();
  const multiNode = useWorkbench(s => Object.keys(s.nodes).length > 1);
  const seconds = Math.max(0, Math.ceil((ticket.expiresAt - now) / 1000));
  const danger = ticket.category === "destructive_delete";
  async function decide(confirm: boolean) {
    setBusy(confirm ? "confirm" : "reject");
    try {
      if (confirm) {
        await confirmGavelTicketWithReceipt(nodeId, ticket.id);
      } else {
        await rejectGavelTicket(nodeId, ticket.id);
      }
    }
    catch (error) { toast.error(errorLabel(error)); }
    finally { setBusy(undefined); }
  }
  const consequenceText =
    ticket.capabilityId === "gateway_account_delete"
      ? "该账号会移出号池，停止接收新任务。正在使用它的任务可能中断。会删除这台机器保存的登录信息和偏好，保留厂商账号、历史对话、用量和续费记录。"
      : consequences[ticket.category] ?? "这项操作影响较大且不可轻易撤销，请确认后再执行。";
  return <Card className="space-y-3 p-4 text-sm">
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <Tag className={danger ? "border-destructive/40 text-destructive" : undefined}>{categories[ticket.category] ?? "高危确认"}</Tag>
      <span className="num" title="超时未确认会自动作废，不会执行">{seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后失效` : "已失效"}</span>
    </div>
    <GavelTwoColumnBadges ticket={ticket} now={now} />
    <h3 className="font-medium leading-6">{gavelTitle(ticket)}</h3>
    {ticket.capabilityId === "gateway_account_delete" ? (
      <div data-testid="gateway-delete-consequences">
        <p className="mb-1 break-all text-xs font-medium">目标机器 · {label}</p>
        <p className="text-xs leading-5 text-foreground/85" data-testid="gavel-plain-consequence">{consequenceText}</p>
      </div>
    ) : (
      <p className="text-xs leading-5 text-foreground/85" data-testid="gavel-plain-consequence">{consequenceText}</p>
    )}
    {/* Tickets may carry an opaque access-token id; only name the source when it is a known one. */}
    {(multiNode || callerNames[ticket.caller]) && <p className="break-all text-xs text-muted-foreground">{[multiNode && label, callerNames[ticket.caller] && `由${callerNames[ticket.caller]}发起`].filter(Boolean).join(" · ")}</p>}
    <div className="flex justify-end gap-2">
      <Btn variant="outline" loading={busy === "reject"} disabled={!!busy || !seconds} onClick={() => void decide(false)}>拒绝</Btn>
      <Btn variant={danger ? "danger-solid" : "solid"} loading={busy === "confirm"} disabled={!!busy || !seconds} onClick={() => void decide(true)}>确认执行</Btn>
    </div>
  </Card>;
}

function GavelReceiptCard({ ticket, onClose }: { ticket: GavelTicket; onClose: () => void }) {
  const execution = ticket.execution;
  const proj = projectGavelTwoColumnStatus(ticket);
  const title =
    proj.executionStatus === "running"
      ? "后台执行中，可继续处理其他事项"
      : proj.executionStatus === "succeeded"
        ? "确认后已执行成功"
        : proj.executionStatus === "failed"
          ? "确认后执行失败"
          : proj.executionStatus === "unknown"
            ? "确认单已批，执行结果未知"
            : execution?.status === "skipped_legacy"
              ? "旧版确认单已批，尚未执行"
              : `确认状态：${proj.confirmationLabel} · 执行结果：${proj.executionLabel}`;
  const detail = execution?.error ?? execution?.summary ?? proj.executionDetail;
  return <Card data-testid="gavel-execution-receipt" className="space-y-3 p-4 text-sm">
    <GavelTwoColumnBadges ticket={ticket} />
    <h3 className={proj.executionStatus === "failed" ? "font-medium text-destructive" : "font-medium"}>{title}</h3>
    {detail && <p className="break-words text-xs leading-5 text-muted-foreground">{detail}</p>}
    {execution?.durationMs !== undefined && <p className="text-xs text-muted-foreground">执行耗时：{execution.durationMs} ms</p>}
    {execution?.auditId && <p className="break-all text-xs text-muted-foreground">审计编号：{execution.auditId}</p>}
    <div className="flex justify-end"><Btn variant="solid" onClick={onClose}>关闭</Btn></div>
  </Card>;
}

export function GavelModal() {
  const heading = useRef<HTMLDivElement>(null);
  const focus = useWorkbench(s => s.focusedGavel);
  const nodes = useWorkbench(s => s.nodes);
  const pending = Object.values(nodes).filter(n => n.status === "online").flatMap(node =>
    (node.snapshot?.pendingGavels ?? []).map(ticket => ({node, ticket})));
  const now = useClock(pending.length > 0);
  const queue = pending.filter(({ticket}) => ticket.expiresAt > now);
  const current = queue.find(({node,ticket}) => node.config.nodeId === focus?.nodeId && ticket.id === focus.ticketId);
  const expiredFocused = Boolean(
    focus &&
      pending.some(({ node, ticket }) => node.config.nodeId === focus.nodeId && ticket.id === focus.ticketId && ticket.expiresAt <= now),
  );
  const close = () => useWorkbench.setState({focusedGavel: undefined});
  const outcome = useWorkbench(s => focus && s.gavelOutcomes[focus.nodeId + ":" + focus.ticketId]);
  const rawReceipt = useWorkbench(s => focus && s.gavelReceipts[focus.nodeId + ":" + focus.ticketId]);
  const receipt = !current ? rawReceipt : undefined;
  const hasReceiptCard = Boolean(receipt?.execution || (receipt && receipt.status === "consumed"));
  const online = focus && nodes[focus.nodeId]?.status === "online";
  const missing = !current;
  function verify() {
    if (focus) void reconcileGavel(focus.nodeId, focus.ticketId).catch(e => toast.error(errorLabel(e)));
  }
  useEffect(() => {
    if (hasReceiptCard) {
      return;
    } else if (expiredFocused) {
      close();
    } else if (outcome && missing) {
      const proj = projectGavelTwoColumnStatus({ status: outcome });
      toast(`确认状态：${proj.confirmationLabel} · 执行结果：${proj.executionLabel}`);
      close();
    } else if (online && missing) verify();
  }, [focus, outcome, online, missing, expiredFocused, hasReceiptCard]);
  useEffect(() => { if (focus) heading.current?.focus(); }, [focus, current?.ticket.id]);
  if (!focus) {
    const next = queue.find(({node, ticket}) => awaitingGavel(node.config.nodeId, ticket.id)) ?? queue.at(0);
    return next ? <div className="fixed bottom-4 right-4 z-[60]"><Btn variant="solid" title="有操作在等你点头，点开查看并决定" onClick={() => focusGavel(next.node.config.nodeId,next.ticket.id)}>{queue.length} 项待你确认</Btn></div> : null;
  }
  if (receipt?.execution?.startedAt || receipt?.execution?.status === "running") return <aside role="status" className="fixed bottom-4 right-4 z-[60] max-w-sm">
    <GavelReceiptCard ticket={receipt} onClose={close} />
    {queue[0] && <Btn variant="solid" onClick={() => focusGavel(queue[0]!.node.config.nodeId, queue[0]!.ticket.id)}>处理下一项</Btn>}
  </aside>;
  if (hasReceiptCard && receipt) return <Modal open title="确认与执行回执" onClose={close}>
    <GavelReceiptCard ticket={receipt} onClose={close} />
  </Modal>;
  if (expiredFocused) return null;
  if (!current) return <Modal open title="正在核对" onClose={close}>
    <p className="text-sm text-muted-foreground">{online ? "正在向机器核对这项操作的最新状态…" : "机器暂时断开，重新连上后会自动核对。"}</p>
    {online && <div className="mt-3"><Btn variant="outline" onClick={verify}>再核对一次</Btn></div>}
  </Modal>;
  return <Modal open title={queue.length > 1 ? `需要你确认（共 ${queue.length} 项）` : "需要你确认"} onClose={close}>
    <div tabIndex={-1} ref={heading} className="outline-none"><GavelCard key={current.node.config.nodeId + ":" + current.ticket.id} nodeId={current.node.config.nodeId} label={current.node.config.label} ticket={current.ticket} now={now}/></div>
  </Modal>;
}
