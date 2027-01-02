import { projectGavelTwoColumnStatus } from "../../../shared/gavelStatus";
import type { GavelTicket } from "../../../shared/protocol";
import { AlertBanner, Btn, Tag } from "../../ui";
import { callerLabel, gavelTitle } from "../../widgets/GavelModal";

function formatTicketTime(ts: number): string {
  if (!Number.isFinite(ts)) return "未知";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function GavelHistorySection({
  tickets,
  loading,
  error,
  now,
  onRetry,
}: {
  tickets?: readonly GavelTicket[];
  loading: boolean;
  error?: string;
  now: number;
  onRetry: () => void;
}) {
  const ordered = [...(tickets ?? [])].sort((a, b) => b.createdAt - a.createdAt);

  return (
    <section data-testid="gavel-history-section" className="space-y-2 rounded-lg border border-border/70 bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">428 确认单留存记录（确认状态与执行结果分列）</h3>
        <span className="text-[11px] text-muted-foreground">{ordered.length} 条</span>
      </div>

      {error ? (
        <AlertBanner
          variant="error"
          action={
            <Btn size="xs" onClick={onRetry}>
              重试
            </Btn>
          }
        >
          {error}
        </AlertBanner>
      ) : loading ? (
        <p className="text-xs text-muted-foreground">正在读取确认单记录…</p>
      ) : ordered.length === 0 ? (
        <p className="text-xs text-muted-foreground">暂无留存的确认单记录。</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="gavel-history-table" className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border/70 text-[11px] text-muted-foreground">
                <th className="py-1.5 pr-3 font-medium">操作说明</th>
                <th className="py-1.5 pr-3 font-medium whitespace-nowrap">确认状态</th>
                <th className="py-1.5 pr-3 font-medium whitespace-nowrap">执行结果</th>
                <th className="py-1.5 font-medium whitespace-nowrap">时间与发起方</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {ordered.map((ticket) => {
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
                const detail = ticket.execution?.error ?? ticket.execution?.summary ?? proj.executionDetail;
                return (
                  <tr key={ticket.id} data-testid={`gavel-history-row-${ticket.id}`} className="align-top">
                    <td className="py-2 pr-3">
                      <div className="font-medium text-foreground">{gavelTitle(ticket)}</div>
                      {detail && <div className="mt-0.5 break-words text-[11px] text-muted-foreground">{detail}</div>}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap" data-testid="gavel-history-confirm-cell">
                      <Tag className={confirmTone}>{proj.confirmationLabel}</Tag>
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap" data-testid="gavel-history-exec-cell">
                      <Tag className={execTone}>{proj.executionLabel}</Tag>
                    </td>
                    <td className="py-2 whitespace-nowrap text-[11px] text-muted-foreground">
                      <div>{formatTicketTime(ticket.createdAt)}</div>
                      <div>{callerLabel(ticket.caller)}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
