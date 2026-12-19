import { useId, useState } from "react";
import { isStoppedRenewal } from "../../../shared/alertRules";
import { getRenewalGatewayAnchors, getRenewalGatewayTags } from "../../../shared/renewalAnchors";
import {
  CreateRenewalRequest,
  RenewalCategory,
  RenewalMethod,
  RenewalRisk,
  type OpsRenewalSourceItem,
  type RenewalItem,
  type RenewalsPayload,
} from "../../../shared/protocol";
import { RemoteHttpError } from "../../../shared/remoteClient";
import * as wb from "../../store/workbenchStore";
import { Btn, Modal, SelectMenu } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";

export const emptyRenewalInput: CreateRenewalRequest = {
  category: "域名证书",
  name: "",
  purpose: "",
  cycle: "月付",
  costRaw: "待补",
  nextDueDate: "待补",
  method: "手动续费",
  risk: "P1",
  notes: "",
};

const options = (values: readonly string[]) => values.map((value) => ({ value, label: value }));
const inputClass =
  "w-full rounded-lg hairline bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-ring";
const riskLabels: Record<string, string> = { P0: "核心", P1: "重要", P2: "一般" };
const cyclePresets = ["月付", "季付", "半年", "年付", "7天", "14天", "按量", "一次性"];
const CUSTOM_CYCLE = "__custom__";

export const SOURCE_BADGE_LABEL: Record<OpsRenewalSourceItem["sourceKind"], string> = {
  live: "⚡实时",
  gateway: "⚡网关",
  probe: "⚡探测",
  manual: "",
};

export function stripPendingConfirmPrefix(notes: string) {
  return notes.replace(/\[待确认\s*[·・]\s*网关同步\]\s*/gi, "").trim();
}

export function visibleRenewalNotes(notes: string | null | undefined): string {
  if (!notes) return "";
  return stripPendingConfirmPrefix(notes)
    .replace(/\[gw:[^\]]*\]\s*/gi, "")
    .trim();
}

export function humanizeRenewalAnomalyReason(reason: string): string {
  const trimmed = reason.trim();
  if (/invalid option:\s*expected one of/i.test(trimmed)) {
    return "字段取值不在可选范围内（请编辑该行并补全有效分类或续费方式）";
  }
  if (/invalid input/i.test(trimmed)) {
    return "字段格式不正确（请检查日期、金额或枚举值）";
  }
  if (/expected string|expected number|received undefined/i.test(trimmed)) {
    return "字段缺失或格式不匹配";
  }
  return trimmed;
}

export function isPayAsYouGoRenewal(item: Pick<RenewalItem, "cycle" | "method">): boolean {
  const cycle = (item.cycle ?? "").trim();
  return cycle === "按量" || cycle.includes("按量") || item.method === "按量余额";
}

export function formatRenewalPrimaryCost(costRaw: string): { primary: string; extra?: string } {
  const trimmed = (costRaw ?? "").trim();
  if (!trimmed) return { primary: "待补" };
  const parenMatch = /^(.+?)\s*[（(]([^()（）]+)[）)]\s*$/.exec(trimmed);
  if (parenMatch && parenMatch[1].trim()) {
    return { primary: parenMatch[1].trim(), extra: parenMatch[2].trim() };
  }
  return { primary: trimmed };
}

type ParsedMoney = {
  currency: "USD" | "CNY";
  amount: number;
  unitHint?: "month" | "quarter" | "halfyear" | "year";
};

function detectUnitHint(tail: string): ParsedMoney["unitHint"] {
  if (/\/\s*半年|每半年/.test(tail)) return "halfyear";
  if (/\/\s*季|每季/.test(tail)) return "quarter";
  if (/\/\s*年|每年/.test(tail)) return "year";
  if (/\/\s*月|每月/.test(tail)) return "month";
  return undefined;
}

export function parseMoneyFromCostRaw(costRaw: string): ParsedMoney | null {
  const head = formatRenewalPrimaryCost(costRaw).primary;
  if (!head || /^(?:待补|免费|无|-|已停订|未知)$/.test(head)) return null;
  const prefixRe = /(USD|US\$|\$|美元|CNY|RMB|[¥￥]|人民币)\s*([\d,]+(?:\.\d+)?)/i;
  const suffixRe = /([\d,]+(?:\.\d+)?)\s*(USD|美元|CNY|RMB|元|人民币)/i;
  const pm = prefixRe.exec(head);
  const sm = !pm ? suffixRe.exec(head) : null;
  const m = pm ?? sm;
  if (!m) return null;
  const curToken = pm ? m[1] : m[2];
  const rawNum = pm ? m[2] : m[1];
  const amount = Number(rawNum.replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const tail = head.slice((m.index ?? 0) + m[0].length);
  return {
    currency: /USD|\$|美元/i.test(curToken) ? "USD" : "CNY",
    amount,
    unitHint: detectUnitHint(tail),
  };
}

function parseBalanceFromNotes(notes: string | null | undefined): { currency: "USD" | "CNY"; amount: number } | null {
  if (!notes) return null;
  const patterns: Array<{ re: RegExp; curIdx: number; numIdx: number }> = [
    {
      re: /(?:余额|实余|剩余|赠金|可用额度)[^\d$¥￥A-Za-z]{0,4}(USD|US\$|\$|美元|CNY|RMB|[¥￥]|人民币)\s*([\d,]+(?:\.\d+)?)/i,
      curIdx: 1,
      numIdx: 2,
    },
    {
      re: /(?:余额|实余|剩余|赠金|可用额度)[^\d]{0,4}([\d,]+(?:\.\d+)?)\s*(USD|美元|CNY|RMB|元|人民币)/i,
      curIdx: 2,
      numIdx: 1,
    },
    {
      re: /(USD|US\$|\$|美元|CNY|RMB|[¥￥]|人民币)\s*([\d,]+(?:\.\d+)?)\s*(?:余额|实余|剩余|赠金)/i,
      curIdx: 1,
      numIdx: 2,
    },
  ];
  for (const { re, curIdx, numIdx } of patterns) {
    const m = re.exec(notes);
    if (!m) continue;
    const amount = Number(m[numIdx].replace(/,/g, ""));
    if (Number.isFinite(amount) && amount > 0) {
      return { currency: /USD|\$|美元/i.test(m[curIdx]) ? "USD" : "CNY", amount };
    }
  }
  return null;
}

function parseCycleMonths(cycle: string, unitHint?: ParsedMoney["unitHint"]): number | null {
  const c = (cycle ?? "").trim();
  if (!c || /按量|一次性|长期|已停订|待确认/.test(c)) return null;
  if (c.includes("半年")) return 6;
  const yearNum = /^(\d+)\s*年$/.exec(c);
  if (yearNum) return Number(yearNum[1]) * 12;
  if (c.includes("年")) return 12;
  if (c.includes("季")) return 3;
  const monthNum = /^(\d+)\s*个?月$/.exec(c);
  if (monthNum) return Number(monthNum[1]);
  if (c.includes("月")) return 1;
  const dayNum = /^(\d+)\s*天$/.exec(c);
  if (dayNum) return Number(dayNum[1]) / 30;
  if (c.includes("双周")) return 14 / 30;
  if (c.includes("周")) return 7 / 30;
  if (unitHint === "month") return 1;
  if (unitHint === "quarter") return 3;
  if (unitHint === "halfyear") return 6;
  if (unitHint === "year") return 12;
  return null;
}

export function normalizeRenewal(i: RenewalItem): RenewalItem {
  const stopped = isStoppedRenewal(i);
  if (i.method === "永久免费" || stopped) {
    return {
      ...i,
      daysUntil: null,
      missingDate: false,
      lowBalance: false,
      alertLevel: "none",
      alertReason: null,
      canQuickRenew: false,
      ...(stopped ? { pendingConfirm: false } : {}),
    };
  }
  if (isPayAsYouGoRenewal(i) && i.daysUntil === null) {
    const isMissingDateAlert =
      i.missingDate || Boolean(i.alertReason && /到期日|待补|缺/.test(i.alertReason));
    if (!i.lowBalance && isMissingDateAlert) {
      return {
        ...i,
        missingDate: false,
        alertLevel: "none",
        alertReason: null,
      };
    }
    if (i.missingDate) {
      return { ...i, missingDate: false };
    }
  }
  return i;
}

export function countdown(i: RenewalItem): string {
  if (i.method === "永久免费") return "无需续费";
  if (isStoppedRenewal(i)) return "已停订";
  if (i.daysUntil === null) {
    if (i.lowBalance) return "余额不足";
    if (isPayAsYouGoRenewal(i)) return "按量计费";
    return i.missingDate ? "缺到期日" : i.nextDueDate;
  }
  const rel =
    i.daysUntil < 0
      ? `已过期 ${-i.daysUntil} 天`
      : i.daysUntil === 0
        ? "今天到期"
        : `剩 ${i.daysUntil} 天`;
  if (i.nextDueDate && i.nextDueDate !== "-" && i.nextDueDate !== "待补" && i.nextDueDate !== "长期") {
    return `${i.nextDueDate} · ${rel}`;
  }
  return rel;
}

export function countdownBarPct(i: RenewalItem): number | null {
  if (i.method === "永久免费" || i.daysUntil === null) return null;
  if (i.daysUntil <= 0) return 100;
  const horizon = i.cycle.includes("年") ? 365 : 30;
  return Math.max(6, Math.min(100, Math.round((i.daysUntil / horizon) * 100)));
}

export function renewalFailureMessage(e: unknown): string {
  if (e instanceof RemoteHttpError && e.status === 400 && e.detail) {
    try {
      return String(JSON.parse(e.detail).error);
    } catch {
      return wb.errorLabel(e);
    }
  }
  return wb.errorLabel(e);
}

const formatMoney = (amount: number) => amount.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
export function nonZeroMoneyList(entries: { label: string; amount: number }[]) {
  const list = entries.filter((e) => e.amount >= 0.01).map((e) => `${e.label} ${formatMoney(e.amount)}`);
  return list.length ? list : ["暂无"];
}

export function addCycleDays(cycle: string): number {
  if (cycle.includes("半年")) return 180;
  if (cycle.includes("年")) return 365;
  if (cycle.includes("季")) return 90;
  if (cycle.includes("14")) return 14;
  if (cycle.includes("7")) return 7;
  return 30;
}

const roundMoney = (v: number) => Math.round(v * 100) / 100;

// The same source drives both the card and the rollup. A measured zero is authoritative.
function hasReportedBalance(source?: OpsRenewalSourceItem): source is OpsRenewalSourceItem & { balance: number } {
  return source?.balance != null && Number.isFinite(source.balance);
}

function reportedBalanceCurrency(value?: string | null): ParsedMoney["currency"] | null {
  const unit = value?.trim() ?? "";
  if (/^(?:USD|US\$|\$|美元)$/i.test(unit)) return "USD";
  if (/^(?:CNY|RMB|[¥￥]|人民币)$/i.test(unit)) return "CNY";
  return null;
}

export function recomputeRenewalSummary(
  items: RenewalItem[],
  base: RenewalsPayload["summary"],
  itemSourcesMap?: ReadonlyMap<string, OpsRenewalSourceItem>,
): RenewalsPayload["summary"] {
  const normalized = items.map(normalizeRenewal);
  let monthlyFixedCny = 0;
  let monthlyFixedUsd = 0;
  let activeCreditCny = 0;
  let activeCreditUsd = 0;

  for (const item of normalized) {
    if (item.method === "永久免费" || isStoppedRenewal(item)) continue;
    const payg = isPayAsYouGoRenewal(item);
    const matched = itemSourcesMap?.get(item.id);

    if ((item.method === "手动续费" || item.method === "自动扣款") && !payg) {
      const hasBackendMonthly = (item.monthlyCostCny ?? 0) > 0 || (item.monthlyCostUsd ?? 0) > 0;
      if (hasBackendMonthly) {
        monthlyFixedCny += item.monthlyCostCny ?? 0;
        monthlyFixedUsd += item.monthlyCostUsd ?? 0;
      } else {
        const parsed = parseMoneyFromCostRaw(item.costRaw);
        const months = parsed ? parseCycleMonths(item.cycle, parsed.unitHint) : null;
        if (parsed && months && months > 0) {
          if (parsed.currency === "USD") monthlyFixedUsd += parsed.amount / months;
          else monthlyFixedCny += parsed.amount / months;
        }
      }
    }

    const isCreditLike = payg || item.method === "限时赠金(到期停)" || matched?.balance != null;
    if (isCreditLike) {
      const expiredCredit = item.method === "限时赠金(到期停)" && item.daysUntil !== null && item.daysUntil < 0;
      if (expiredCredit) continue;
      if (hasReportedBalance(matched)) {
        const currency = reportedBalanceCurrency(matched.currency);
        if (currency === "CNY") activeCreditCny += matched.balance;
        if (currency === "USD") activeCreditUsd += matched.balance;
      } else if ((item.creditAmountUsd ?? 0) > 0 || (item.creditAmountCny ?? 0) > 0) {
        activeCreditUsd += item.creditAmountUsd ?? 0;
        activeCreditCny += item.creditAmountCny ?? 0;
      } else {
        const parsed = parseMoneyFromCostRaw(item.costRaw) ?? parseBalanceFromNotes(item.notes);
        if (parsed && parsed.amount > 0) {
          if (parsed.currency === "USD") activeCreditUsd += parsed.amount;
          else activeCreditCny += parsed.amount;
        }
      }
    }
  }

  return {
    ...base,
    monthlyFixedCny: roundMoney(monthlyFixedCny),
    monthlyFixedUsd: roundMoney(monthlyFixedUsd),
    activeCreditCny: roundMoney(activeCreditCny),
    activeCreditUsd: roundMoney(activeCreditUsd),
    redCount: normalized.filter((i) => i.alertLevel === "red").length,
    yellowCount: normalized.filter((i) => i.alertLevel === "yellow").length,
    greenCount: normalized.filter((i) => i.alertLevel === "green").length,
    totalCount: normalized.length,
    pendingConfirmCount: normalized.filter((i) => i.pendingConfirm).length,
    anomalyCount: normalized.filter((i) => (i.anomalies?.length ?? 0) > 0).length,
    lowBalanceCount: normalized.filter((i) => i.lowBalance).length,
  };
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeRenewalGatewayKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  const slashIdx = trimmed.indexOf("/");
  const colonIdx = trimmed.indexOf(":");
  const sepIdx =
    slashIdx >= 0 && colonIdx >= 0
      ? Math.min(slashIdx, colonIdx)
      : slashIdx >= 0
        ? slashIdx
        : colonIdx;
  if (sepIdx < 0) return trimmed;
  const rawProvider = trimmed.slice(0, sepIdx).trim();
  const id = trimmed.slice(sepIdx + 1).trim();
  if (!rawProvider || !id) return trimmed;
  const provider = rawProvider === "antigravity" ? "agy" : rawProvider;
  return `${provider}/${id}`;
}

function formatSourceExpiryCountdown(isoValue: string | null | undefined, now: number): string | null {
  if (!isoValue) return null;
  const ts = Date.parse(isoValue);
  if (!Number.isFinite(ts)) return null;
  const days = Math.floor((ts - now) / 86_400_000);
  const rel = days < 0 ? `已过期 ${-days} 天` : days === 0 ? "今天到期" : `剩 ${days} 天`;
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(isoValue.trim());
  return dateMatch ? `${dateMatch[1]} · ${rel}` : rel;
}

function formatSourceQuotaReset(isoValue: string | null | undefined): string | null {
  if (!isoValue) return null;
  const timestamp = Date.parse(isoValue);
  if (!Number.isFinite(timestamp)) return null;
  const date = /^\d{4}-\d{2}-\d{2}/.exec(isoValue.trim())?.[0] ?? new Date(timestamp).toISOString().slice(0, 10);
  return `额度重置 · ${date}`;
}

export function resolveRenewalCardPrimaryDisplay(
  item: RenewalItem,
  matchedSource?: OpsRenewalSourceItem,
  now = Date.now(),
): { primary: string; primaryTitle: string; extraCostNote?: string; countdownText: string } {
  if (item.method === "永久免费") {
    return { primary: "永久免费", primaryTitle: "永久免费", countdownText: "永久免费 · 无需续费" };
  }
  const formattedCost = formatRenewalPrimaryCost(item.costRaw);
  if (isStoppedRenewal(item)) {
    return {
      primary: formattedCost.primary,
      primaryTitle: item.costRaw || formattedCost.primary,
      extraCostNote: formattedCost.extra,
      countdownText: "已停订",
    };
  }
  let primary = formattedCost.primary;
  let primaryTitle = item.costRaw || primary;
  const extraCostNote = formattedCost.extra;
  if (hasReportedBalance(matchedSource)) {
    const unit = matchedSource.currency?.trim();
    const unitPrefix = unit ? (/^[$¥€£]$/.test(unit) ? unit : `${unit} `) : "";
    const formattedBal = matchedSource.balance.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    primary = unit ? `余额 ${unitPrefix}${formattedBal}` : `余额 ${formattedBal}（单位未标注）`;
    primaryTitle = primary;
  }
  const normalized = normalizeRenewal(item);
  const missingDueDate =
    !isPayAsYouGoRenewal(normalized) &&
    (!normalized.nextDueDate || normalized.nextDueDate === "待补" || normalized.nextDueDate === "-" || normalized.missingDate);
  const liveCountdown =
    formatSourceExpiryCountdown(matchedSource?.expiresAt, now) ??
    (missingDueDate ? formatSourceQuotaReset(matchedSource?.resetAt) : null);
  return {
    primary,
    primaryTitle,
    extraCostNote,
    countdownText: liveCountdown ?? countdown(normalized),
  };
}

/** Pure dynamic matching against Stage 1 GET /api/ops/renewals-sources (zero private hardcoding). */
export function matchRenewalSource(
  item: RenewalItem,
  sources: readonly OpsRenewalSourceItem[],
): OpsRenewalSourceItem | undefined {
  const autoSources = sources.filter((s) => s.sourceKind !== "manual");
  if (!autoSources.length) return undefined;

  const gwAnchor = getRenewalGatewayAnchors(item)[0] ?? item.gatewayAnchor ?? getRenewalGatewayTags(item)[0];
  if (gwAnchor) {
    const normalizedAnchor = normalizeRenewalGatewayKey(gwAnchor);
    if (!normalizedAnchor) return undefined;
    return autoSources.find((src) => normalizeRenewalGatewayKey(src.key) === normalizedAnchor);
  }

  const hay = [item.name, item.purpose, item.notes].filter(Boolean).join(" ").toLowerCase();
  // Read whole hostnames in card order. Keep @ in the token so an email
  // cannot supply the domain expiry of an unrelated subscription.
  for (const host of hay.match(/[a-z0-9_@-]+(?:\.[a-z0-9_@-]+)+/g) ?? []) {
    const source = autoSources.find(s => s.sourceKind === "probe" && s.key.trim().toLowerCase() === host);
    if (source) return source;
  }
  for (const src of autoSources) {
    const key = src.key.trim().toLowerCase();
    const label = src.label.trim().toLowerCase();
    if (src.sourceKind === "live") {
      if (/^[a-z0-9_-]+$/i.test(key)) {
        if (new RegExp(`\\b${escapeRegExp(key)}\\b`, "i").test(hay)) return src;
      } else if ((key.length >= 2 && hay.includes(key)) || (label.length >= 2 && hay.includes(label))) {
        return src;
      }
    }
  }
  return undefined;
}

export function PendingConfirmInline({
  item,
  onConfirm,
  onMarkFree,
}: {
  item: RenewalItem;
  onConfirm: (patch: { costRaw: string; cycle: string; nextDueDate: string; notes: string }) => Promise<boolean>;
  onMarkFree: (notes: string) => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  const [costRaw, setCostRaw] = useState(item.costRaw === "待补" ? "" : item.costRaw);
  const [cycle, setCycle] = useState(item.cycle === "待确认" ? "月付" : item.cycle);
  const [nextDueDate, setNextDueDate] = useState(item.nextDueDate);
  const due = CreateRenewalRequest.shape.nextDueDate.safeParse(nextDueDate.trim() || "待补");
  const canConfirm =
    due.success && costRaw.trim() !== "" && costRaw.trim() !== "待补" && cycle.trim() !== "" && cycle.trim() !== "待确认";
  const strippedNotes = stripPendingConfirmPrefix(item.notes);

  async function submit(free = false) {
    if (saving || (!free && !canConfirm)) return;
    setSaving(true);
    try {
      if (free) await onMarkFree(strippedNotes);
      else if (due.success) await onConfirm({
        costRaw: costRaw.trim(), cycle: cycle.trim(), nextDueDate: due.data, notes: strippedNotes,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <fieldset disabled={saving}
      data-testid={`pending-confirm-inline-${item.id}`}
      className="min-w-0 space-y-1.5 rounded-lg border border-warn/30 bg-warn/8 p-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          className="h-7 min-w-[6.5rem] flex-1 rounded-md hairline bg-background px-2 text-xs"
          aria-label={`补录费用 ${item.name}`}
          placeholder="如 USD 20"
          value={costRaw}
          onChange={(e) => setCostRaw(e.target.value)}
        />
        <div className="min-w-[5.25rem]">
          <SelectMenu
            ariaLabel={`补录周期 ${item.name}`}
            value={cyclePresets.includes(cycle) ? cycle : "月付"}
            options={options(cyclePresets)}
            onChange={setCycle}
          />
        </div>
        <input
          className="h-7 min-w-[7.5rem] flex-1 rounded-md hairline bg-background px-2 text-xs"
          aria-label={`补录到期日 ${item.name}`}
          placeholder="到期日 2027-9-29"
          aria-invalid={!due.success}
          value={nextDueDate}
          onChange={(e) => setNextDueDate(e.target.value)}
        />
      </div>
      {!due.success && <p role="alert" className="text-destructive">{due.error.issues[0].message}</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        <Btn
          size="xs"
          variant="solid"
          disabled={!canConfirm}
          onClick={() => void submit()}
        >
          确认入账
        </Btn>
        <Btn size="xs" variant="outline" onClick={() => void submit(true)}>
          标为永久免费
        </Btn>
      </div>
    </fieldset>
  );
}

export function RenewalForm({
  initial,
  isEdit,
  error,
  save,
  close,
}: {
  initial: CreateRenewalRequest;
  isEdit: boolean;
  error: string;
  save: (v: CreateRenewalRequest) => Promise<void>;
  close: () => void;
}) {
  const [form, set] = useState(initial);
  const [invalid, setInvalid] = useState("");
  const [saving, setSaving] = useState(false);
  const [dateError, setDateError] = useState("");
  const dateErrorId = useId();
  const [customCycle, setCustomCycle] = useState(!cyclePresets.includes(initial.cycle));
  const change = (key: keyof CreateRenewalRequest, value: string) =>
    set((prev) => {
      const next = { ...prev, [key]: value };
      if (key === "method" && value === "永久免费") {
        if (!next.costRaw.trim() || next.costRaw === "待补") next.costRaw = "免费";
        if (!next.nextDueDate.trim() || next.nextDueDate === "待补") next.nextDueDate = "长期";
      }
      return next;
    });
  const isFree = form.method === "永久免费";

  function menu(key: keyof CreateRenewalRequest, label: string, values: readonly string[]) {
    return (
      <div className="grid gap-1">
        <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
        <SelectMenu ariaLabel={label} value={form[key]} options={options(values)} onChange={(v) => change(key, v)} />
      </div>
    );
  }
  function field(key: keyof CreateRenewalRequest, label: string, placeholder?: string) {
    const hint = key === "nextDueDate" ? dateError : "";
    return (
      <label className="grid gap-1">
        <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
        <input
          className={inputClass} placeholder={placeholder} value={form[key]}
          aria-invalid={!!hint} aria-describedby={hint ? dateErrorId : undefined}
          onChange={(e) => {
            if (hint) setDateError("");
            change(key, e.target.value);
          }}
        />
        {hint && <span id={dateErrorId} role="alert" className="text-destructive">{hint}</span>}
      </label>
    );
  }

  return (
    <Modal open onClose={() => { if (!saving) close(); }} title={isEdit ? "编辑续费条目" : "添加续费条目"}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (saving) return;
          const parsed = CreateRenewalRequest.safeParse(form);
          if (!parsed.success) {
            const issues = parsed.error.issues;
            setDateError(issues.find(i => i.path[0] === "nextDueDate")?.message ?? "");
            setInvalid(issues.find(i => isFree || i.path[0] !== "nextDueDate")?.message ?? "");
            return;
          }
          setInvalid("");
          setDateError("");
          setSaving(true);
          try { await save(parsed.data); } finally { setSaving(false); }
        }}
      >
      <fieldset disabled={saving} className="grid min-w-0 gap-3.5 text-xs">
        {field("name", "名称")}
        {field("purpose", "用途 / 所属项目")}
        <div className="grid grid-cols-2 gap-3">
          {menu("category", "分类", RenewalCategory.options)}
          <div className="grid gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">重要程度</span>
            <SelectMenu
              ariaLabel="重要程度"
              value={form.risk}
              options={RenewalRisk.options.map((v) => ({ value: v, label: `${riskLabels[v] ?? v}（${v}）` }))}
              onChange={(v) => change("risk", v)}
            />
          </div>
          {menu("method", "续费方式", RenewalMethod.options)}
          <div className="grid gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">计费周期</span>
            <SelectMenu
              ariaLabel="计费周期"
              value={customCycle ? CUSTOM_CYCLE : form.cycle}
              options={[...options(cyclePresets), { value: CUSTOM_CYCLE, label: "自定义…" }]}
              onChange={(v) => {
                setCustomCycle(v === CUSTOM_CYCLE);
                if (v !== CUSTOM_CYCLE) change("cycle", v);
              }}
            />
          </div>
          {customCycle && field("cycle", "自定义周期", "如：每 90 天")}
          {field("costRaw", "费用（原币种）", isFree ? "永久免费条目可填「免费」" : "如：USD 20；不清楚先填「待补」")}
        </div>
        {isFree ? (
          <p className="rounded-md bg-ok/10 px-3 py-2 text-xs text-ok">
            已标记为永久免费：不会触发到期或续费提醒，也不需要填写到期日。
          </p>
        ) : (
          field("nextDueDate", "下次到期 / 额度重置日", "可填 2027-9-29、「待补」或「已停订」")
        )}
        <label className="grid gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">状态 / 备注</span>
          <textarea className={inputClass} value={form.notes} onChange={(e) => change("notes", e.target.value)} />
        </label>
        <p className="text-[11px] text-muted-foreground">勿填密码、Token 或卡号，只写密码库条目名。</p>
        {(invalid || error) && <AlertBanner variant="error">{invalid || error}</AlertBanner>}
        <div className="flex justify-end gap-2 pt-1">
          <Btn variant="outline" onClick={close}>
            取消
          </Btn>
          <Btn type="submit" variant="solid">
            {saving ? "正在同步…" : "保存（本地毫秒生效）"}
          </Btn>
        </div>
      </fieldset>
      </form>
    </Modal>
  );
}
