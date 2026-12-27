import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { TurnUsageRecord, UsageSummaryResponse } from "../../../shared/protocol";
import { Btn, Tag, formatTime } from "../../ui";
import { entryLabel, runStatusLabel } from "../../store/gatewayLabels";
import * as api from "../../store/workbenchStore";

const billingLabels = { free: "免费", subscription: "订阅已含", metered: "按量 · 实扣未报", unknown: "费用类型与实扣未知" };
const sourceLabels = { gateway: "网关请求", native: "原生记录", turn: "回合回执" };
const quotaStatusLabels = { reported: "额度已报", stale: "额度已过期", unknown: "额度未知" } as const;
const reconciliationLabels = { "native-overlap": "待核 · 可能与原生记录重叠", "turn-coverage": "待核 · 回合与请求用量未对齐", "ownership-conflict": "待核 · 归属冲突" };

function isRowPriceKnown(row: TurnUsageRecord): boolean {
  if (row.priceStatus !== undefined) return row.priceStatus === "known";
  return Boolean(row.priceKnown || row.estimatedUsd !== null);
}

export function UsageRequestDetails({ data, usdLabel, tokensLabel, tokensDetailTitle }: {
  data: UsageSummaryResponse;
  usdLabel: (value: number | null | undefined) => string;
  tokensLabel: (row: TurnUsageRecord) => string;
  tokensDetailTitle: (row: TurnUsageRecord) => string;
}) {
  const ledger = data.ledger;
  const nodeId = api.useWorkbench(state => Object.values(state.nodes).find(node =>
    node.status === "online" && node.snapshot?.machine.machineId === data.machine.machineId)?.config.nodeId);
  const [page, setPage] = useState<{ offset: number; rows: TurnUsageRecord[]; total: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  const rows = page?.rows ?? ledger?.recentTurns ?? [];
  const offset = page?.offset ?? 0;
  const total = page?.total ?? ledger?.detailCount ?? ledger?.totalTurns ?? 0;
  const work = new Map(ledger?.work?.map(row => [row.threadId, row]));
  const projects = new Map(data.projects?.map(row => [row.projectId, row.name]));
  const billing = ledger?.billing;
  const open = (threadId: string) => {
    if (nodeId) void api.openBotThreadInMain(nodeId, threadId).catch(err => toast.error(api.errorLabel(err)));
  };
  const load = (nextOffset: number) => {
    if (!nodeId || busy) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    void api.loadUsageRequestPage(nodeId, data.range, data.generatedAt, nextOffset, controller.signal)
      .then(result => { if (!controller.signal.aborted) setPage({ ...result, offset: nextOffset }); })
      .catch(() => { if (!controller.signal.aborted) setError("加载明细失败，可重试翻页。"); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
  };

  return <details className="space-y-3 rounded-lg hairline bg-card p-3" data-testid="usage-request-details">
    <summary className="cursor-pointer text-xs font-medium">{billing
      ? `逐请求明细 · ${total.toLocaleString()} 条`
      : `逐轮用量明细 · ${ledger ? `${total} 轮 · 估算 ${usdLabel(ledger.estimatedUsd)}` : "暂无记录"}`}</summary>
    {billing && <div className="flex flex-wrap gap-1.5 text-[11px]">
      <Tag>实扣 {usdLabel(billing.chargedUsd)}</Tag>
      <Tag>按量估算 {usdLabel(billing.meteredEstimatedUsd)}</Tag>
      <Tag>免费 {billing.byMode.free}</Tag>
      <Tag>订阅已含 {billing.byMode.subscription}</Tag>
      <Tag>实扣未报 {billing.unknownChargeRequests}</Tag>
      <Tag>单价未知 {billing.missingPrices}</Tag>
      {!!ledger?.tokens?.missingTurns && <Tag>用量缺报 {ledger.tokens.missingTurns}</Tag>}
    </div>}
    {!!ledger?.work?.length && <details className="space-y-2">
      <summary className="cursor-pointer text-xs">按对话与子代理汇总</summary>
      <div className="overflow-x-auto"><table className="m54-table">
        <thead><tr>{["对话", "项目", "自身记录 / Token", "含子级记录 / Token"].map(label => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{ledger.work.map(row => <tr key={row.threadId}>
          <td>{nodeId ? <button type="button" className="hover:underline" onClick={() => open(row.threadId)}>{row.title ?? "打开对话"}</button> : row.title ?? "对话"}</td>
          <td>{projects.get(row.projectId) ?? "未归属"}</td>
          <td>{row.own.requests} / {row.own.totalTokens?.toLocaleString() ?? "未知"}</td>
          <td>{row.inclusive.requests} / {row.inclusive.totalTokens?.toLocaleString() ?? "未知"}</td>
        </tr>)}</tbody>
      </table></div>
    </details>}
    {!!ledger?.pendingTurns?.length && <details className="space-y-2">
      <summary className="cursor-pointer text-xs">最近待核回合回执</summary>
      <ul className="space-y-1 text-xs text-muted-foreground">{ledger.pendingTurns.map(row => (
        <li key={`${row.entryId}:${row.threadId}:${row.id}:${row.retryCount}`}>
          {formatTime(row.recordedAt)} · {projects.get(row.projectId) ?? "未归属"} · {tokensLabel(row)}
          {row.linkedThread && nodeId && <> · <button type="button" className="hover:underline" onClick={() => open(row.threadId)}>打开对话</button></>}
        </li>
      ))}</ul>
    </details>}
    {rows.length > 0 ? <div className="overflow-x-auto"><table className="m54-table">
      <thead><tr>{["时间", "项目 / 对话", "渠道 / 模型", "账号", "Token", "API 等值", "实扣 / 类型", "结果"].map(label => <th key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map(row => {
        const priceKnown = isRowPriceKnown(row);
        return <tr key={`${row.entryId}:${row.threadId}:${row.id}:${row.retryCount}`}>
        <td>{formatTime(row.recordedAt)}</td>
        <td>{projects.get(row.projectId) ?? "未归属"}{row.linkedThread && nodeId && <> · <button type="button" className="hover:underline" onClick={() => open(row.threadId)}>{work.get(row.threadId)?.title ?? "打开对话"}</button></>}</td>
        <td>{entryLabel(row.provider)} · {row.model ?? "未知"}{row.effort && ` · ${row.effort}`}</td>
        <td title={row.account ?? undefined}>{row.accountAlias ?? row.account ?? "未知"}</td>
        <td title={tokensDetailTitle(row)}>{tokensLabel(row)}{row.usageStatus === "estimated" && " · 估算"}</td>
        <td>{row.estimatedUsd !== null ? usdLabel(row.estimatedUsd) : priceKnown ? "计价数据缺报" : "单价未知"}</td>
        <td>{row.chargedUsd != null ? usdLabel(row.chargedUsd) : billingLabels[row.billingMode ?? "unknown"]}</td>
        <td>{runStatusLabel(row.status)} · {sourceLabels[row.requestSource ?? "turn"]}
          {row.requestObserved === false && " · 未发上游"}
          {row.quotaStatus && row.quotaStatus !== "unknown" && ` · ${quotaStatusLabels[row.quotaStatus]}`}
          {row.retryCount > 0 && ` · 第 ${row.retryCount} 次重试`}{(row.upstreamAttempt ?? 0) > 1 && ` · 上游尝试 ${row.upstreamAttempt}`}
          {row.usageEvidence === "turn" && <div>用量由回合回执补全</div>}
          {row.reconciliation && <div className="text-warn">{reconciliationLabels[row.reconciliation]}</div>}</td>
      </tr>;
      })}</tbody>
    </table></div> : <p className="text-xs text-muted-foreground">{billing ? "本期暂无记录。" : "最近还没有逐轮记录。"}</p>}
    {error && <p role="status" className="text-xs text-warn">{error}</p>}
    {billing && nodeId && total > 50 && <div className="flex items-center gap-2 text-xs">
      <Btn size="xs" disabled={busy || offset === 0} onClick={() => load(Math.max(0, offset - 50))}>上一页</Btn>
      <span>{offset + 1}–{offset + rows.length} / {total}</span>
      <Btn size="xs" disabled={busy || offset + rows.length >= total} onClick={() => load(offset + 50)}>下一页</Btn>
    </div>}
  </details>;
}
