import { memo, useMemo, useState } from "react";
import { ArrowRight, KeyRound, ShieldAlert } from "lucide-react";
import type { z } from "zod";
import { getBrandShortLabel, normalizeBrandId } from "../../../shared/brandCatalog";
import type { GatewayAccount, QuotaSource } from "../../../shared/protocol";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { buildChannelRank, isPausedClaudePlaceholder } from "../../store/accountDisplay";
import { entryLabel, stateLabel } from "../../store/gatewayLabels";
import {
  accountMatchKey,
  formatRemainingPctText,
  resolveEffectiveAccountState,
} from "../../store/quotaDisplay";
import { Bar, Card, Tag, cn } from "../../ui";
import type { WorkbenchChannelId } from "./UnifiedQuotaRibbon";
import {
  LOVABLE_VENDOR_ORDER,
  normalizeUsageVendorOrder,
  PURE_LABOR_CHANNEL_ID,
  resolveRawPrimaryRemainingPct,
  type ApiKeyChannelCounts,
} from "./usageHelpers";

function pctBarTone(pct: number | null, state: string) {
  if (state === "needsLogin" || state === "exhausted" || state === "lapsed") return "bg-destructive";
  if (state === "partial" || state === "cooldown") return "bg-warn";
  if (pct === null) return "bg-muted-foreground/30";
  if (pct <= 15) return "bg-destructive";
  if (pct <= 35) return "bg-warn";
  return "bg-ok";
}

type AccountRow = z.infer<typeof GatewayAccount>;

interface ChannelQuickRow {
  channel: string;
  label: string;
  accountCount: number;
  issueCount: number;
  pct: number | null;
  health: string;
  stale: boolean;
  metaText: string;
  isDirectOrKey: boolean;
  isPureLabor?: boolean;
}

/**
 * Right ~30% compact channel summary board (1 compact row per channel, never stretched per account).
 */
export const UnifiedAccountQuickBoard = memo(function UnifiedAccountQuickBoard({
  sources,
  accounts = [],
  channelOrder,
  hiddenChannels,
  apiKeyCounts,
  onSelectChannel,
}: {
  sources: QuotaSource[];
  accounts?: AccountRow[];
  channelOrder?: readonly string[];
  hiddenChannels?: ReadonlySet<string>;
  apiKeyCounts?: ApiKeyChannelCounts;
  onSelectChannel: (channel: WorkbenchChannelId) => void;
}) {
  const channelRows = useMemo<ChannelQuickRow[]>(() => {
    const srcByBrand = new Map<string, QuotaSource>();
    for (const src of sources) {
      const canonical = normalizeBrandId(src.id);
      if (!srcByBrand.has(canonical)) srcByBrand.set(canonical, src);
    }

    const accountByKey = new Map<string, AccountRow>();
    const accCountByBrand = new Map<string, { total: number; issues: number }>();
    const seenKeys = new Set<string>();
    for (const acc of accounts) {
      const canonical = normalizeBrandId(acc.agent);
      const mKey = accountMatchKey(canonical, acc.email);
      accountByKey.set(mKey, acc);
    }

    const srcAccountStats = new Map<string, { total: number; issues: number }>();
    for (const src of sources) {
      const canonical = normalizeBrandId(src.id);
      const stat = srcAccountStats.get(canonical) ?? { total: 0, issues: 0 };
      for (const q of src.accounts) {
        const mKey = accountMatchKey(canonical, q.id);
        seenKeys.add(mKey);
        const acc = accountByKey.get(mKey);
        const eff = acc?.poolRemoved ? "stopped" : resolveEffectiveAccountState(q);
        if (acc?.poolRemoved || eff === "stopped" || q.state === "off") continue;
        stat.total += 1;
        if (eff === "needsLogin" || eff === "exhausted" || eff === "partial" || q.state === "cooldown") {
          stat.issues += 1;
        }
      }
      srcAccountStats.set(canonical, stat);
    }

    for (const acc of accounts) {
      if (acc.poolRemoved) continue;
      const canonical = normalizeBrandId(acc.agent);
      if (isPausedClaudePlaceholder(acc, srcByBrand.get(canonical))) continue;
      const mKey = accountMatchKey(canonical, acc.email);
      if (seenKeys.has(mKey)) continue;
      seenKeys.add(mKey);
      const cur = accCountByBrand.get(canonical) ?? { total: 0, issues: 0 };
      cur.total += 1;
      if (acc.needsReauth) cur.issues += 1;
      accCountByBrand.set(canonical, cur);
    }

    const rank = buildChannelRank(normalizeUsageVendorOrder(channelOrder ?? [], LOVABLE_VENDOR_ORDER));
    const out: ChannelQuickRow[] = [];

    for (const id of LOVABLE_VENDOR_ORDER) {
      if (hiddenChannels?.has(id)) continue;
      if (id === "opencode" || id === "omp") {
        out.push({
          channel: id,
          label: id === "omp" ? "OMP" : "OpenCode",
          accountCount: 0,
          issueCount: 0,
          pct: null,
          health: "ok",
          stale: false,
          metaText: "ACP 直连",
          isDirectOrKey: true,
        });
        continue;
      }
      if (id === "apikey") {
        const std = apiKeyCounts?.standard;
        out.push({
          channel: "apikey",
          label: "纯 API Key",
          accountCount: 0,
          issueCount: 0,
          pct: null,
          health: "ok",
          stale: false,
          metaText: std && std.total > 0 ? `${std.usable}/${std.total} 可用` : "多厂商",
          isDirectOrKey: true,
        });
        continue;
      }
      if (id === PURE_LABOR_CHANNEL_ID) {
        const pl = apiKeyCounts?.pure_labor;
        out.push({
          channel: PURE_LABOR_CHANNEL_ID,
          label: "纯苦力池",
          accountCount: 0,
          issueCount: 0,
          pct: null,
          health: "partial",
          stale: false,
          metaText: pl ? `高危 · ${pl.usable}/${pl.total} 可用` : "外部高危",
          isDirectOrKey: true,
          isPureLabor: true,
        });
        continue;
      }

      const src = srcByBrand.get(id);
      const srcStat = srcAccountStats.get(id);
      const accStat = accCountByBrand.get(id);
      const accountCount = (srcStat?.total ?? 0) + (accStat?.total ?? 0);
      const issueCount = (srcStat?.issues ?? 0) + (accStat?.issues ?? 0);
      const pct = src ? resolveRawPrimaryRemainingPct(src) : null;
      const label = src?.kind === "claude" ? "Claude" : src?.name || getBrandShortLabel(id) || entryLabel(id);
      const health = src?.health ?? (issueCount > 0 ? "needsLogin" : accountCount > 0 ? "ok" : "unknown");
      const metaText =
        accountCount > 0
          ? `${accountCount} 号${issueCount > 0 ? ` · ${issueCount} 异常` : ""}`
          : src
            ? stateLabel(health)
            : "未接入";

      out.push({
        channel: id,
        label,
        accountCount,
        issueCount,
        pct,
        health,
        stale: Boolean(src?.stale),
        metaText,
        isDirectOrKey: false,
      });
    }

    return out.sort((a, b) => rank(a.channel) - rank(b.channel));
  }, [sources, accounts, channelOrder, hiddenChannels, apiKeyCounts]);

  const totalAccounts = channelRows.reduce((sum, r) => sum + r.accountCount, 0);
  const totalIssues = channelRows.reduce((sum, r) => sum + r.issueCount, 0);

  return (
    <Card data-testid="unified-account-quick-board" className="overflow-hidden p-0">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-card px-3.5 pb-1 pt-3.5">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-foreground">全渠道号池速览</h3>
          <span className="text-[11px] text-muted-foreground">剩余额度</span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {totalAccounts > 0 && <span className="num">{totalAccounts} 账号</span>}
          {totalIssues > 0 && (
            <Tag className="border-warn/40 bg-warn/10 text-warn">{totalIssues} 异常</Tag>
          )}
        </div>
      </div>

      <div className="pb-2">
        {channelRows.map((row) => {
          const pctLabel = formatRemainingPctText(row.pct, { exhausted: row.health === "exhausted" });
          return (
            <button
              key={row.channel}
              type="button"
              data-testid="quick-board-channel-row"
              data-channel={row.channel}
              onClick={() => onSelectChannel(row.channel)}
              className="flex w-full items-center gap-2.5 px-3.5 py-1.5 text-left text-xs transition-colors hover:bg-secondary/45"
              title={row.label + " · " + row.metaText + (row.stale ? " · 旧快照" : "")}
            >
              <span className={cn("grid size-6 shrink-0 place-items-center rounded-md", row.isPureLabor ? "bg-warn/15 text-warn" : "bg-secondary")}>
                {row.channel === "apikey" ? <KeyRound size={13} aria-hidden /> :
                  row.isPureLabor ? <ShieldAlert size={13} aria-hidden /> :
                  <ProviderBrandIcon id={row.channel} className="size-3.5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="mb-1 flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{row.label}</span>
                  <span className={cn("truncate rounded px-1 text-[10px]", row.isPureLabor ? "bg-warn/15 text-warn" : row.issueCount > 0 ? "bg-secondary text-warn" : "bg-secondary text-muted-foreground")}>{row.metaText}</span>
                  {row.stale && <span className="text-[10px] text-warn">旧</span>}
                </span>
                {row.pct != null && <Bar pct={Math.max(0, Math.min(100, row.pct))} c={pctBarTone(row.pct, row.health)} />}
              </span>
              <span className={cn("num shrink-0 text-right text-[11px]", row.pct != null && row.pct <= 15 ? "text-destructive" : "text-muted-foreground")}>
                {row.isDirectOrKey ? "管理" : pctLabel === null ? "—" : pctLabel === "剩 0%" ? "已耗尽" : pctLabel}
              </span>
            </button>
          );
        })}
      </div>
    </Card>
  );
});

export function UsageAnomaliesCard({
  errors,
  quotaErrors,
  visibleQuotas,
  sources,
  meteringWarnings,
  unmetered,
  onOpenChannel,
  onRetryQuotas,
  onReloginChannel,
  onOpenMachineOps,
}: {
  errors: string[];
  quotaErrors: string[];
  visibleQuotas: { machine: { machineId: string; displayName: string }; error?: string | null }[];
  sources: QuotaSource[];
  meteringWarnings: string[];
  unmetered: { model: string; events: number }[];
  onOpenChannel: (channel: WorkbenchChannelId) => void;
  onRetryQuotas?: () => void;
  onReloginChannel?: (channel: WorkbenchChannelId) => void;
  onOpenMachineOps?: (machineId?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const anomalies: { key: string; text: string; actionLabel?: string; action?: () => void }[] = [];
  for (const e of errors) anomalies.push({ key: `err:${e}`, text: e });
  for (const qe of quotaErrors) {
    const isOffline = /机器离线|离线/.test(qe);
    anomalies.push({
      key: `qerr:${qe}`,
      text: `额度异常：${qe}`,
      actionLabel: isOffline && onOpenMachineOps ? "查看连接" : onRetryQuotas ? "重试读取" : "处理",
      action: isOffline && onOpenMachineOps ? () => onOpenMachineOps() : onRetryQuotas ?? (() => onOpenChannel("overview")),
    });
  }
  for (const q of visibleQuotas) {
    if (q.error) {
      const isOffline = /机器离线|离线/.test(q.error);
      anomalies.push({
        key: `q:${q.machine.machineId}`,
        text: `${q.machine.displayName}：${q.error}`,
        actionLabel: isOffline && onOpenMachineOps ? "查看连接" : onRetryQuotas ? "重试读取" : "处理",
        action:
          isOffline && onOpenMachineOps
            ? () => onOpenMachineOps(q.machine.machineId)
            : onRetryQuotas ?? (() => onOpenChannel("overview")),
      });
    }
  }
  for (const s of sources) {
    const health: string = s.health;
    if (["needsLogin", "exhausted", "lapsed"].includes(health)) {
      const canonical = normalizeBrandId(s.id);
      const needsRelogin = health === "needsLogin" || health === "lapsed";
      anomalies.push({
        key: `src:${canonical}`,
        text: `${s.kind === "claude" ? "Claude Team" : s.name}：${stateLabel(health)}`,
        actionLabel: needsRelogin ? "重新登录" : "查看号池",
        action: needsRelogin && onReloginChannel ? () => onReloginChannel(canonical) : () => onOpenChannel(canonical),
      });
    }
  }
  for (const w of meteringWarnings) anomalies.push({ key: `warn:${w}`, text: w });
  for (const u of unmetered) {
    anomalies.push({ key: `unmetered:${u.model}`, text: `未计量模型：${u.model}（${u.events} 次）` });
  }
  if (anomalies.length === 0) return null;
  const shown = expanded ? anomalies : anomalies.slice(0, 5);
  const remaining = anomalies.length - shown.length;
  return (
    <Card data-testid="usage-slim-anomalies" className="p-3.5">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-xs font-medium text-foreground">异常与告警</h2>
        <span className="num text-[11px] text-muted-foreground">
          {shown.length} / {anomalies.length} 条
        </span>
      </div>
      <ul className="space-y-1.5 text-xs">
        {shown.map((a) => (
          <li key={a.key} className="flex items-center justify-between gap-2 rounded-lg bg-warn/10 px-2.5 py-1.5 text-warn">
            <span className="min-w-0 truncate">{a.text}</span>
            {a.action && (
              <button type="button" onClick={a.action} className="shrink-0 underline">
                {a.actionLabel ?? "处理"}
              </button>
            )}
          </li>
        ))}
      </ul>
      {anomalies.length > 5 && (
        <div className="mt-2 flex justify-center">
          <button
            type="button"
            data-testid="usage-anomalies-toggle"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            {expanded ? "收起多余告警" : `展开剩余 ${remaining} 条`}
          </button>
        </div>
      )}
    </Card>
  );
}

export function CrossSubscriptionGuidanceCard({
  guidance,
  onSelectSource,
}: {
  guidance: {
    severity: string;
    headline: string;
    detail: string;
    recommendations: { sourceId: string; name: string; reason: string }[];
  } | null;
  onSelectSource: (sourceId: string) => void;
}) {
  if (!guidance) return null;
  return (
    <Card
      data-testid="cross-subscription-guidance"
      data-severity={guidance.severity}
      className="border-warn/35 bg-warn/5 p-3 text-xs"
    >
      <div className="space-y-1">
        <p className="font-medium text-foreground">{guidance.headline}</p>
        <p className="text-[11px] text-muted-foreground">{guidance.detail}</p>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {guidance.recommendations.map((rec) => (
          <button
            key={rec.sourceId}
            type="button"
            data-testid="cross-subscription-option"
            data-source={rec.sourceId}
            onClick={() => onSelectSource(normalizeBrandId(rec.sourceId))}
            className="inline-flex items-center gap-1.5 rounded-lg hairline bg-card px-2.5 py-1 text-[11px] transition-colors hover:bg-accent/60"
          >
            <ProviderBrandIcon id={rec.sourceId} className="size-3.5 shrink-0" />
            <span className="font-medium text-foreground">{rec.name}</span>
            <span className="text-muted-foreground">{rec.reason}</span>
            <ArrowRight size={11} aria-hidden className="text-muted-foreground" />
          </button>
        ))}
      </div>
    </Card>
  );
}
