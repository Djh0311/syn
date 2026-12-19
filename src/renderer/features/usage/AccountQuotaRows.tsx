import { comparePoolFamilies } from "../../../shared/brandCatalog";
import type { QuotaSummaryWindow } from "../../../shared/contracts/ssot";
import { isMonthlyWindow, isWeeklyWindow } from "../../store/quotaDisplay";
import { QuotaMeter } from "../../widgets/AccountCard/QuotaMeter";
import { compactQuotaWindowLabel } from "./usageHelpers";

type Period = "5h" | "7d";
type Pair = Partial<Record<Period, QuotaSummaryWindow>>;

const DAILY_WINDOW_RE = /\b(?:daily|1\s*d(?:ay)?|24\s*h(?:ours?)?)\b|每日|日度|1\s*天|24\s*小时/i;
const SHORT_WINDOW_RE = /\b(?:5\s*h(?:ours?)?|five_hour|30\s*s(?:ec(?:onds?)?)?|hourly)\b|5\s*小时|30\s*秒|每小时/i;

function standalonePeriodRank(w: QuotaSummaryWindow): number {
  const combined = `${w.id} ${w.label}`;
  if (SHORT_WINDOW_RE.test(combined)) return 1;
  if (DAILY_WINDOW_RE.test(combined)) return 2;
  if (isWeeklyWindow(w.id, w.label) || /周度|每周/.test(w.label)) return 3;
  if (isMonthlyWindow(w.id, w.label)) return 4;
  return 5;
}

function standaloneCompactLabel(w: QuotaSummaryWindow): string | undefined {
  const compact = compactQuotaWindowLabel(w.label).trim();
  const combined = `${w.id} ${compact}`;
  if (/^(?:daily|1\s*d(?:ay)?|24\s*h(?:ours?)?|每日|日度|1\s*天|24\s*小时)$/i.test(compact) || (!/\s/.test(compact) && DAILY_WINDOW_RE.test(combined))) {
    return "每日";
  }
  if (/^(?:7\s*d(?:ays?)?|weekly|seven_day|7\s*天|周度|每周)$/i.test(compact) || (!/\s/.test(compact) && (isWeeklyWindow(w.id, compact) || /周度|每周/.test(compact)))) {
    return "每周";
  }
  if (/^5h$/i.test(compact)) return "5h";
  return undefined;
}

// Layout only. The quota service owns the measured windows, state and percentages.
export function AccountQuotaRows({source, windows}: {source: string; windows: QuotaSummaryWindow[]}) {
  const groups = new Map<string, Pair>();
  const other: QuotaSummaryWindow[] = [];
  for (const w of windows) {
    const name = compactQuotaWindowLabel(w.label).replace(/5\s+hours?$/i,"5h").replace(/7\s+days?$/i,"7d").trim();
    const match = /^(?:(.+?)\s+)?(5h|7d)$/i.exec(name);
    if (!match) { other.push(w); continue; }
    const family = match[1] ?? "";
    const period = match[2].toLowerCase() as Period;
    const pair = groups.get(family) ?? {};
    if (pair[period]) { other.push(w); continue; }
    pair[period] = w;
    groups.set(family, pair);
  }
  const sortedGroups = [...groups].sort(([a],[b]) => comparePoolFamilies(source,a,b));
  const pairedRows: [string, Pair][] = [];
  const standalone: QuotaSummaryWindow[] = [...other];

  if (sortedGroups.length > 1) {
    pairedRows.push(...sortedGroups);
  } else if (sortedGroups.length === 1) {
    const [family, pair] = sortedGroups[0];
    if (pair["5h"] && pair["7d"]) {
      pairedRows.push([family, pair]);
    } else {
      if (pair["5h"]) standalone.push(pair["5h"]);
      if (pair["7d"]) standalone.push(pair["7d"]);
    }
  }

  const orderedStandalone = standalone
    .map((w, idx) => ({ w, idx, rank: standalonePeriodRank(w) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((item) => item.w);

  const meter = (w: QuotaSummaryWindow, period?: string) => (
    <QuotaMeter key={w.id} windowId={w.id} label={compactQuotaWindowLabel(w.label)}
      compact compactLabel={period} reserveResetSlot={w.leftPct === null || w.leftPct === 100}
      pct={w.leftPct} resetExpired={w.resetExpired} reset={w.resetsAt} />
  );
  return (
    <div className="grid gap-2">
      {pairedRows.map(([family, pair]) => (
        <div key={family} data-testid="account-quota-periods" className="grid grid-cols-[minmax(0,0.68fr)_minmax(0,1fr)_minmax(0,1fr)] items-start gap-2.5">
          <span className="self-center text-[11px] leading-tight text-muted-foreground">{family || (source === "codex" ? "GPT 额度" : "额度")}</span>
          {pair["5h"] && meter(pair["5h"], "5h")}
          {pair["7d"] && <div className="col-start-3">{meter(pair["7d"], "7d")}</div>}
        </div>
      ))}
      {orderedStandalone.length > 0 && (
        <div data-testid="account-quota-stack" className="grid grid-cols-1 gap-2">
          {orderedStandalone.map((w) => meter(w, standaloneCompactLabel(w)))}
        </div>
      )}
    </div>
  );
}
