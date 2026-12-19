import { turnTokenCount } from "../../../shared/usageTokens";
import type { ReactNode } from "react";
import type { UsageSummaryResponse, TurnUsageRecord } from "../../../shared/protocol";
import { formatCompactTokens } from "../../../shared/format";
import { Btn, Card, Tag, cn, formatTime } from "../../ui";
import { entryLabel, readAgeLabel } from "../../store/gatewayLabels";
import { PaybackBars } from "./UsageCharts";
import { UsageRequestDetails } from "./UsageRequestDetails";
export function usdLabel(value: number | null | undefined) {
  if (value == null) return "未知";
  if (value > 0 && value < 0.0001) return "< $0.0001";
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}
function tokenCount(u: TurnUsageRecord) {
  return { count: turnTokenCount(u), composed: u.totalTokens == null };
}

export function tokensLabel(u: TurnUsageRecord) {
  const { count, composed } = tokenCount(u);
  if (count != null) return `${formatCompactTokens(count)} Token${composed && count < 1000 ? u.inputScope && (u.cacheReadTokens || u.cacheWriteTokens) ? "（含缓存）" : "（输入 + 输出）" : ""}`;
  if (u.inputTokens != null) return `输入 ${formatCompactTokens(u.inputTokens)} Token · 输出未知`;
  if (u.outputTokens != null) return `输入未知 · 输出 ${formatCompactTokens(u.outputTokens)} Token`;
  if (u.cacheReadTokens != null || u.cacheWriteTokens != null) return "仅上报缓存 · 总量未知";
  return "用量未知";
}

const exactTokens = (n: number) => n.toLocaleString("en-US");
export function tokensDetailTitle(u: TurnUsageRecord) {
  const { count } = tokenCount(u);
  const parts = [
    u.inputTokens != null ? `输入 ${exactTokens(u.inputTokens)}` : "",
    u.cacheReadTokens != null ? `缓存命中 ${exactTokens(u.cacheReadTokens)}` : "",
    u.cacheWriteTokens != null ? `缓存写入 ${exactTokens(u.cacheWriteTokens)}` : "",
    u.outputTokens != null ? `输出 ${exactTokens(u.outputTokens)}` : "",
    u.reasoningTokens != null ? `其中推理 ${exactTokens(u.reasoningTokens)}` : "",
  ].filter(Boolean);
  if (count != null) return `共 ${exactTokens(count)} Token${parts.length ? `（${parts.join(" · ")}）` : ""}`;
  return parts.length ? parts.join(" · ") + " Token" : "用量未知";
}

type Renewal = NonNullable<UsageSummaryResponse["renewalComparison"]>;
export type PaybackItem = {
  name: string; costRaw: string; periodStart: string; periodEnd: string; unknownTurns: number; note: string;
  /** Fixed fee for the same days as the measured usage. */
  paid: number | null;
  /** The same usage priced at API rates. */
  api: number | null;
  ratio: number | null;
};

/** `2.4x 已回本` / `0.4x 未回本`; unknown stays unknown rather than 0x. */
export function paybackBadge(ratio: number | null) {
  if (ratio === null || !Number.isFinite(ratio)) return { text: "无法计算", tone: "muted" as const };
  const x = ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1);
  return ratio >= 1 ? { text: `${x}x 已回本`, tone: "ok" as const } : { text: `${x}x 未回本`, tone: "warn" as const };
}
const badgeClass = { ok: "border-ok/40 bg-ok/10 text-ok", warn: "border-warn/40 bg-warn/10 text-warn", muted: "" };

/** Subscription payback: what each plan cost for the period vs the API price of what it was used for. */
export function paybackSummary(r: Renewal) {
  const items: PaybackItem[] = r.items.map(i => {
    const paid = i.periodFixedUsd ?? null, api = i.estimatedUsd;
    const ratio = i.valueRatio ?? (paid && api !== null ? api / paid : null);
    return { name: i.name, costRaw: i.costRaw, periodStart: i.periodStart, periodEnd: i.periodEnd, unknownTurns: i.unknownTurns ?? 0, note: i.note, paid, api, ratio };
  });
  const matched = items.filter(i => i.paid !== null && i.paid > 0 && i.api !== null);
  const paidSum = matched.reduce((n, i) => n + i.paid!, 0), apiSum = matched.reduce((n, i) => n + i.api!, 0);
  const knownApi = items.filter(i => i.api !== null);
  return {
    items,
    monthlyUsd: r.monthlyEquivalentUsd ?? r.monthlyFixedUsd,
    /** RMB fees that could not be converted are reported beside the USD figure, never silently dropped. */
    cnyUnconverted: r.monthlyEquivalentUsd === null && r.monthlyFixedCny > 0 ? r.monthlyFixedCny : null,
    cnyIncluded: r.monthlyEquivalentUsd !== null && r.monthlyFixedCny > 0 ? r.monthlyFixedCny : null,
    apiUsd: knownApi.length ? knownApi.reduce((n, i) => n + i.api!, 0) : null,
    ratio: paidSum > 0 ? apiSum / paidSum : null,
    net: matched.length ? apiSum - paidSum : null,
  };
}

function Kpi({ label, value, sub, badge, testId }: { label: string; value: ReactNode; sub?: ReactNode; badge?: ReactNode; testId: string }) {
  return <Card data-testid={testId} className="flex flex-col gap-1 px-3 py-2.5">
    <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-muted-foreground">{label}</span>{badge}</div>
    <div className="num text-lg font-semibold leading-tight">{value}</div>
    {sub && <div className="text-[11px] text-muted-foreground">{sub}</div>}
  </Card>;
}
const day = (s: string) => { const d = new Date(s); return Number.isFinite(+d) ? `${d.getMonth() + 1}/${d.getDate()}` : "未知"; };

export function PaybackPanel({ r, openRenewals }: { r: Renewal; openRenewals?: () => void }) {
  const s = paybackSummary(r);
  const total = paybackBadge(s.ratio);
  return <section data-testid="payback-panel" className="space-y-2.5">
    <div className="flex items-center gap-2">
      <h3 className="text-[13px] font-medium">订阅回本</h3>
      <Tag>API 等值估算，非实际账单</Tag>
      {openRenewals && <Btn size="xs" className="ml-auto" onClick={openRenewals}>续费 →</Btn>}
    </div>
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      <Kpi testId="payback-kpi-fixed" label="固定月费" value={usdLabel(s.monthlyUsd)}
        sub={s.cnyUnconverted !== null ? `另有人民币 ¥${s.cnyUnconverted} 未折算` : s.cnyIncluded !== null ? `含人民币 ¥${s.cnyIncluded} 折算` : `${s.items.length} 个订阅`} />
      <Kpi testId="payback-kpi-api" label="API 等值用量" value={usdLabel(s.apiUsd)} sub="本计费周期" />
      <Kpi testId="payback-kpi-ratio" label="回本" value={s.ratio === null ? "—" : total.text.split(" ")[0]}
        badge={<Tag className={cn("font-medium", badgeClass[total.tone])}>{total.tone === "muted" ? total.text : total.text.split(" ")[1]}</Tag>}
        sub={s.net === null ? "缺少用量或月费，暂时算不出" : s.net >= 0 ? <span className="text-ok">净省 {usdLabel(s.net)}</span> : <span className="text-warn">还差 {usdLabel(-s.net)} 回本</span>} />
    </div>
    {r.ambiguous && r.ambiguous.totalTurns > 0 && <p role="status" className="text-[11px] text-warn">未能唯一归属的调用：{r.ambiguous.totalTurns} 轮 · 估算 {usdLabel(r.ambiguous.estimatedUsd)}（未分配到订阅项）</p>}
    {s.items.length ? <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {s.items.map((i, n) => { const b = paybackBadge(i.ratio); return <Card key={i.name + n} data-testid="payback-item" className="space-y-2 p-3" title={i.note}>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1"><p className="truncate text-xs font-medium" title={i.name}>{i.name}</p><p className="truncate text-[10.5px] text-muted-foreground">{i.costRaw} · {day(i.periodStart)} — {day(i.periodEnd)}</p></div>
          <Tag className={cn("shrink-0 font-medium", badgeClass[b.tone])}><span data-testid="payback-badge">{b.text}</span></Tag>
        </div>
        <PaybackBars paid={i.paid} api={i.api} good={i.ratio === null ? null : i.ratio >= 1} formatValue={usdLabel} />
        {i.unknownTurns > 0 && <p className="text-[10.5px] text-muted-foreground">另有 {i.unknownTurns} 轮用量未知</p>}
      </Card>; })}
    </div> : <p className="text-xs text-muted-foreground">续费记录里还没有可对照的订阅项。</p>}
  </section>;
}

type AccountUsage = NonNullable<NonNullable<UsageSummaryResponse["ledger"]>["entryAccounts"]>;

function AccountTokenTable({ rows }: { rows: AccountUsage }) {
  const value = (n: number | null) => n == null ? "未知" : exactTokens(n);
  return (
    <section data-testid="account-token-summary" className="space-y-1.5">
      <h4 className="text-xs font-medium">按智能体与账号统计</h4>
      <div className="overflow-x-auto">
        <table className="m54-table whitespace-nowrap">
          <thead><tr>{["智能体", "账号", "记录", "总 Token", "未缓存输入", "缓存读", "缓存写", "输出", "命中率"].map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{rows.map(({ entryId, account, alias, turns, tokens: t }) => (
            <tr key={JSON.stringify([entryId, account])}>
              <td>{entryLabel(entryId)}</td>
              <td>{alias || account || "未知"}</td>
              <td>{turns}</td>
              <td className="num">
                {value(t.totalTokens)}
                {t.partialTurns + t.missingTurns > 0 &&
                  <span className="ml-1 text-warn" title={`明细不全 ${t.partialTurns} 轮，未上报 ${t.missingTurns} 轮`}>{t.missingTurns === turns ? "未上报" : "部分上报"}</span>}
              </td>
              <td>{value(t.inputTokens)}</td><td>{value(t.cacheReadTokens)}</td>
              <td>{value(t.cacheWriteTokens)}</td><td>{value(t.outputTokens)}</td>
              <td>{t.cacheHitPct == null ? "未知" : `${t.cacheHitPct}%`}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="text-[11px] text-muted-foreground">命中率按缓存读取占全部输入的比例计算。明细不全时只汇总已上报的数量。</p>
    </section>
  );
}

export function UsageLedgerPanels({data,openRenewals,showMachine=false}:{data:UsageSummaryResponse;openRenewals?:()=>void;showMachine?:boolean}) {
  const {ledger:l, renewalComparison:r, scanMeta} = data;
  const scanGeneratedAt = (scanMeta as (typeof scanMeta & { generatedAt?: string }) | undefined)?.generatedAt;
  const age = readAgeLabel(scanGeneratedAt);
  return <div className="space-y-3 m54-panel">
    <div className="flex flex-wrap items-center gap-2">
      {showMachine && <p className="text-xs font-medium text-muted-foreground">{data.machine.displayName}</p>}
      {age && <Tag title={formatTime(scanGeneratedAt)}>更新于 {age}</Tag>}
      {scanMeta?.partial && <Tag className="text-warn">部分记录仍在扫描</Tag>}
    </div>
    {l?.entryAccounts?.length ? <AccountTokenTable rows={l.entryAccounts} /> : null}
    {r ? <PaybackPanel r={r} openRenewals={openRenewals} /> : <Card className="flex items-center gap-2 p-3 text-xs text-muted-foreground">还没有可对照的订阅月费{openRenewals && <Btn size="xs" className="ml-auto" onClick={openRenewals}>续费 →</Btn>}</Card>}
    <UsageRequestDetails key={`${data.machine.machineId}:${data.range}:${data.generatedAt}`} data={data}
      usdLabel={usdLabel} tokensLabel={tokensLabel} tokensDetailTitle={tokensDetailTitle} />
  </div>;
}
