import {
  accountServableRemainingPct,
  computeSsotProjection,
  isStale,
  modelWindows,
  quotaSummary,
  quotaTierInfoForAccount,
  resolveSinglePoolHealth,
  weightedAverage,
  weightedServablePct,
  type QuotaTierWeights,
} from "./ssot";
import type { ClaudeStatus, QuotaAccount, QuotaSource, QuotaWindow } from "../../shared/protocol";
import { isRow, nonempty, rowsOf, type Row } from "./storage";

export { LENNY_SOURCES } from "../../shared/gatewayVaultProtocol";
import { isDeprecatedLennySource, LENNY_SOURCES } from "../../shared/gatewayVaultProtocol";

const labels: Record<string, string> = {
  agy: "AGY",
  codex: "Codex",
  cursor: "Cursor",
  factory: "Factory",
  devin: "Devin",
  warp: "Warp",
};
const families = ["Gemini", "Claude & GPT"];
const periods = ["5 hours", "7 days"];
const pct = (n: number) => (Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null);

/** Reject Unix epoch 0 / pre-1970-01-02 sentinel timestamps (e.g. AGY returns 1970-01-01T00:00:00Z for unused 100% pools). */
export const MIN_VALID_RESET_MS = 86_400_000;
export function validResetAt(value: unknown): string | null {
  if (!nonempty(value)) return null;
  if (/^\d{4}-\d\d-\d\dT/.test(value)) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms <= MIN_VALID_RESET_MS) return null;
  }
  return value;
}

const windowLabels: Record<string, string> = {
  "5 hours": "5 小时",
  "7 days": "7 天",
  "30 days": "30 天",
  "24 hours": "24 小时",
  "1 hour": "1 小时",
  "1 day": "每日",
  "Warp subscription credits": "模型额度",
  "Warp cloud-task-only credits": "云任务额度",
  "Cursor Models": "Cursor 模型",
  "Other Models": "其他模型",
  "Free usage": "免费额度",
  "On-demand": "按需额度",
};

function cursorPoolGroup(w: Row): string {
  if (nonempty(w.group)) return w.group;
  if (nonempty(w.pool)) return w.pool;
  const name = nonempty(w.name) ? w.name.trim() : "";
  if (/^cursor\s*models?\b/i.test(name)) return "Cursor Models";
  if (/^other\s*models?\b/i.test(name)) return "Other Models";
  if (/^free\b/i.test(name)) return "Free usage";
  if (/^on[- ]?demand\b/i.test(name)) return "On-demand";
  return name || "Cursor";
}

export function windowSortRank(idOrLabel: string): number {
  const s = idOrLabel.toLowerCase();
  if (/(?:^|\b)(?:5\s*hours?|five_hour|5\s*小时|5h|1\s*hour|1\s*小时|1h)(?:\b|$)/i.test(s)) return 0;
  if (/(?:^|\b)(?:1\s*day|24\s*hours?|24\s*小时|每日|1d)(?:\b|$)/i.test(s)) return 1;
  if (/(?:^|\b)(?:7\s*days?|seven_day|7\s*天|7d)(?:\b|$)/i.test(s)) return 2;
  if (/(?:^|\b)(?:30\s*days?|30\s*天|30d|2592000\s*seconds?)(?:\b|$)/i.test(s)) return 3;
  return 4;
}

export { isStale };

const remaining = (w: Row) =>
  Number.isFinite(w.used) ? pct(100 - w.used) : pct(w.remainingPct ?? w.remaining ?? w.left);

export function windows(id: string, raw: Row[]): QuotaWindow[] {
  raw = rowsOf(raw);
  if (id === "agy")
    return families.flatMap((group) =>
      periods.map((period) => {
        const label = group + " · " + period;
        const matches = raw.filter(
          (w) =>
            (w.pool === group || w.pool === label) &&
            (w.name === period ||
              w.name === label ||
              (w.pool === label && String(w.family).toLowerCase() === group.toLowerCase())),
        );
        const w = matches.sort((a, b) => (remaining(a) ?? Infinity) - (remaining(b) ?? Infinity))[0];
        return {
          id: label,
          label: group + " · " + windowLabels[period],
          group,
          period: windowLabels[period],
          remainingPct: w ? remaining(w) : null,
          resetsAt: validResetAt(w?.resetsAt),
        };
      }),
    );
  const mapped: QuotaWindow[] = raw
    .filter((w) => nonempty(w.name) && !(id === "cursor" && w.name === "Total"))
    .map((w) => ({
      id: w.name,
      label: windowLabels[w.name] ?? w.name,
      ...(id === "cursor" ? { group: cursorPoolGroup(w) } : nonempty(w.group ?? w.pool) ? { group: nonempty(w.group) ? w.group : w.pool } : {}),
      remainingPct: remaining(w),
      resetsAt: validResetAt(w.resetsAt),
      scope: w.scope === "cloud" || /cloud-task-only/i.test(w.name) ? "cloud" : "model",
    }));
  return id === "codex" ? mapped.sort((a, b) => windowSortRank(a.id) - windowSortRank(b.id)) : mapped;
}

export function parseResetCards(raw: unknown): QuotaAccount["resetCards"] {
  if (!isRow(raw)) return undefined;
  const rawList = Array.isArray(raw.each) ? raw.each : Array.isArray(raw.cards) ? raw.cards : [];
  const cards = rowsOf(rawList).map((c) => ({
    id: nonempty(c.id) ? c.id : undefined,
    until: nonempty(c.until)
      ? c.until
      : nonempty(c.expiresAt)
        ? c.expiresAt
        : nonempty(c.expires_at)
          ? c.expires_at
          : null,
    window: nonempty(c.window) ? c.window : nonempty(c.reset_type) ? c.reset_type : null,
  }));
  const count = Number.isInteger(raw.count) && raw.count >= 0 ? raw.count : cards.length;
  if (count <= 0) return { count: 0, cards: [], until: null };
  const until = nonempty(raw.until) ? raw.until : (cards.find((c) => c.until)?.until ?? null);
  return { count, until, cards };
}

export function cachedAccounts(
  quotas: Record<string, Row>,
  plugins: Row[],
  live?: Row[],
  agyQuotas: Record<string, Row> = {},
) {
  const accounts = new Map<string, Row>();
  for (const p of live === undefined ? rowsOf(plugins) : [])
    for (const a of rowsOf(p.accounts)) {
      if (!nonempty(p.id) || !nonempty(a.accountId)) continue;
      const agent = p.id.replace(/^plugin:/, "");
      accounts.set(agent + "/" + String(a.accountId).toLowerCase(), {
        agent,
        user: a.accountId,
        alias: a.alias,
        first: a.first,
        plan: a.plan,
        subscriptionType: a.subscriptionType,
        needsLogin: !!(a.lapsed || a.needsLogin || a.listError),
        on: a.on,
      });
    }
  const liveQuotas: [string, Row][] = [];
  const members = new Set<string>();
  for (const a of rowsOf(live)) {
    const provider = a.agent ?? a.provider;
    if (!nonempty(provider) || !nonempty(a.user)) continue;
    const agent = provider.replace(/^plugin:/, "");
    if (!agent) continue;
    const key = agent + "/" + a.user.toLowerCase();
    members.add(key);
    accounts.set(key, {
      agent,
      user: a.user,
      alias: a.alias,
      first: a.first,
      subscriptionType: a.subscriptionType,
      needsLogin: a.lapsed === true || !!a.needsLogin,
      on: a.on,
      plan: nonempty(a.plan) ? a.plan : undefined,
      resets: isRow(a.resets) ? a.resets : undefined,
    });
    if (!a.error && a.windows?.length) liveQuotas.push([key, { at: a.readAt ?? a.at ?? a.asOf, quota: a }]);
  }
  const records = [
    ...Object.entries(isRow(quotas) ? quotas : {}),
    ...liveQuotas,
    ...Object.entries(isRow(agyQuotas) ? agyQuotas : {}),
  ].filter(([, record]) => record?.quota);
  const stamp = (record: Row) => Date.parse(record.at ?? record.readAt ?? record.quota?.readAt) || 0;
  for (const [key, record] of records.sort((a, b) => stamp(a[1]) - stamp(b[1]))) {
    const agent = key.split("/")[0].toLowerCase().replace(/^plugin:/, ""),
      q = record.quota;
    if (!isRow(q)) continue;
    const user = nonempty(q.user) ? q.user : key.slice(key.indexOf("/") + 1),
      identity = agent + "/" + user.toLowerCase();
    if (live !== undefined && !members.has(identity)) continue;
    accounts.set(identity, {
      ...accounts.get(identity),
      agent,
      user: accounts.get(identity)?.user ?? user,
      plan: nonempty(q.plan) ? q.plan : accounts.get(identity)?.plan,
      windows: q.windows,
      readAt: record.at ?? record.readAt ?? q.readAt,
      resets: isRow(q.resets) ? q.resets : accounts.get(identity)?.resets,
      ...(q.authState !== undefined ? { authState: q.authState } : {}),
      ...(q.lastErrorCode !== undefined ? { lastErrorCode: q.lastErrorCode } : {}),
      ...(q.needsReauth !== undefined ? { needsReauth: q.needsReauth } : {}),
    });
  }
  return [...accounts.values()].filter((row) => !isDeprecatedLennySource(String(row.agent ?? "")));
}

export function quotaSources(
  rows: Row[],
  providers: Row[],
  customWeights?: QuotaTierWeights,
): QuotaSource[] {
  return ["agy", "codex", ...LENNY_SOURCES].map((id) => {
    const agent = id === "agy" ? "antigravity" : id;
    const accountMetas = new Map<QuotaAccount, ReturnType<typeof quotaTierInfoForAccount>>();
    const accounts: QuotaAccount[] = rowsOf(rows)
      .filter((a) => nonempty(a.user) && nonempty(a.agent) && a.agent.replace(/^plugin:/, "") === agent)
      .map((a) => {
        const stale = isStale(a.readAt, id);
        const expired = a.needsLogin || a.lapsed || a.needsReauth || a.authState === "expired";
        const ws = windows(id, a.windows ?? []).map((w) =>
          expired ? { ...w, remainingPct: null, resetsAt: null } : w,
        );
        const model = modelWindows(id, ws);
        const values = model.map((w) => w.remainingPct);
        const knownValues = values.filter((v): v is number => v !== null);
        const cursorPoolMap =
          id === "cursor"
            ? (() => {
                const map = new Map<string, (number | null)[]>();
                for (const w of model) {
                  const key = w.group?.trim() || w.id;
                  const list = map.get(key) ?? [];
                  list.push(w.remainingPct);
                  map.set(key, list);
                }
                return map;
              })()
            : null;
        const available =
          id === "agy"
            ? families.some((f) => {
                const vs = model.filter((w) => w.group === f).map((w) => w.remainingPct);
                return vs.some((v) => v !== null && v > 0) && !vs.includes(0);
              })
            : cursorPoolMap
              ? [...cursorPoolMap.values()].some((vs) => vs.some((v) => v !== null && v > 0) && !vs.includes(0))
              : knownValues.length > 0 && knownValues.every((v) => v > 0);
        const hasExhaustedPool = cursorPoolMap
          ? [...cursorPoolMap.values()].some((vs) => vs.includes(0))
          : values.includes(0);
        const state =
          a.on === false
            ? "off"
            : expired
              ? "needsLogin"
              : available
                ? hasExhaustedPool
                  ? "partial"
                  : "ready"
                : hasExhaustedPool
                  ? "exhausted"
                  : "unknown";
        const ssot = computeSsotProjection(id, ws, {
          state,
          authState: a.authState === "expired" ? "expired" : a.authState === "ok" ? "ok" : undefined,
          needsReauth: Boolean(a.needsReauth || expired),
        });
        const row = {
          id: a.user,
          label: a.user,
          readAt: nonempty(a.readAt) ? a.readAt : undefined,
          stale,
          plan: nonempty(a.plan) ? a.plan : undefined,
          state,
          available: state === "ready" || state === "partial",
          windows: ws,
          resetCards: parseResetCards(a.resets),
          nextResetAt: model
            .filter(
              (w) => w.remainingPct !== null && w.remainingPct < 100 && Date.parse(w.resetsAt ?? "") > Date.now(),
            )
            .map((w) => w.resetsAt!)
            .sort()[0],
          ...ssot,
          ...(a.authState ? { authState: a.authState } : expired ? { authState: "expired" as const } : {}),
          ...(a.lastErrorCode ? { lastErrorCode: a.lastErrorCode } : {}),
          ...(expired ? { needsReauth: true } : {}),
          ...(a.poolRemoved ? { poolRemoved: true } : {}),
          ...(a.autoSwitchExcluded ? { autoSwitchExcluded: true } : {}),
        } satisfies QuotaAccount;
        accountMetas.set(row, quotaTierInfoForAccount(id, row.plan, customWeights));
        return row;
      });
    const inPoolAccounts = accounts.filter((a) => !a.poolRemoved);
    const pools = [...new Set(inPoolAccounts.flatMap((a) => a.windows.map((w) => w.id)))]
      .sort((a, b) => (id === "codex" ? windowSortRank(a) - windowSortRank(b) : 0))
      .map((key) => {
        const eligible = inPoolAccounts.filter((a) => a.state !== "off" && a.state !== "needsLogin");
        const freshEligible = eligible.filter((a) => !a.stale);
        const entriesFor = (list: QuotaAccount[]) =>
          list.flatMap((a) => a.windows.filter((w) => w.id === key).map((w) => ({ account: a, window: w })));
        const freshEntries = entriesFor(freshEligible);
        const allEntries = entriesFor(eligible);
        const entries = freshEntries.some((entry) => entry.window.remainingPct !== null)
          ? freshEntries
          : allEntries;
        const ws = entries.map((entry) => entry.window);
        const first = inPoolAccounts.flatMap((a) => a.windows).find((w) => w.id === key)!;
        const resets = [...new Set(ws.map((w) => w.resetsAt).filter(Boolean))];
        return {
          ...first,
          remainingPct: weightedAverage(
            entries.map((entry) => ({
              weight: accountMetas.get(entry.account)?.weight ?? 1,
              value: entry.window.remainingPct,
            })),
          ),
          resetsAt: resets.length === 1 ? resets[0] : null,
          resetText: resets.length > 1 ? "各账号重置时间不同" : resets[0],
        };
      });
    const active = inPoolAccounts.filter((a) => a.state !== "off"),
      usable = active.filter((a) => a.available);
    const measurable = active.filter(
      (a) => a.state !== "needsLogin" && modelWindows(id, a.windows).some((w) => w.remainingPct !== null),
    );
    const freshMeasurable = measurable.filter((a) => !a.stale);
    const effectiveMeasurable = freshMeasurable.length ? freshMeasurable : measurable;
    const tiered = effectiveMeasurable.map((account) => {
      const meta = accountMetas.get(account) ?? quotaTierInfoForAccount(id, account.plan, customWeights);
      const remainingPct = accountServableRemainingPct(id, account);
      return { account, meta, remainingPct };
    });
    const distinctWeights = new Set(tiered.map((item) => item.meta.weight));
    const tierGroups = new Map<
      string,
      { planLabel: string; planTier: string; weight: number; tierRank: number; accounts: typeof tiered }
    >();
    for (const item of tiered) {
      const key = `${item.meta.key}:${item.meta.planLabel}:${item.meta.weight}`;
      const group = tierGroups.get(key) ?? {
        planLabel: item.meta.planLabel,
        planTier: item.meta.planTier,
        weight: item.meta.weight,
        tierRank: item.meta.tierRank,
        accounts: [],
      };
      group.accounts.push(item);
      tierGroups.set(key, group);
    }
    const tierBreakdown = [...tierGroups.values()]
      .sort((a, b) => b.tierRank - a.tierRank || b.weight - a.weight || a.planLabel.localeCompare(b.planLabel))
      .map((group) => ({
        planLabel: group.planLabel,
        planTier: group.planTier,
        weight: group.weight,
        accountCount: group.accounts.length,
        remainingPct: weightedAverage(
          group.accounts.map((item) => ({ weight: item.meta.weight, value: item.remainingPct })),
        ),
      }));
    const aggregationMode = distinctWeights.size > 1 ? ("tier-weighted" as const) : ("exact" as const);
    const summary = quotaSummary(id, pools);
    const isPaused = Boolean(providers.find((p) => p.id === agent)?.off || (inPoolAccounts.length && !active.length));
    const sourceSsot = computeSsotProjection(id, pools, { stopped: isPaused });
    const isSinglePoolNonAgy = sourceSsot.canonicalBrandId !== "agy" && sourceSsot.familyPools.length === 1;
    const accountServablePct =
      isSinglePoolNonAgy && !isPaused
        ? weightedServablePct({ sourceId: id, tierBreakdown, accounts, customWeights })
        : null;
    const contributingAccounts = effectiveMeasurable.length ? effectiveMeasurable : active;
    const readAt =
      contributingAccounts
        .map((a) => a.readAt)
        .filter((at): at is string => !!at && Number.isFinite(Date.parse(at)))
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ??
      inPoolAccounts
        .map((a) => a.readAt)
        .filter((at): at is string => !!at && Number.isFinite(Date.parse(at)))
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    const allContributingStale =
      contributingAccounts.length > 0 && contributingAccounts.every((a) => a.stale);
    return {
      readAt,
      stale: isStale(readAt, id) || allContributingStale,
      id,
      name: labels[id],
      kind: id === "agy" || id === "codex" ? ("agent" as const) : ("lenny" as const),
      accounts,
      pools,
      aggregationMode,
      tierBreakdown,
      ...summary,
      remainingPct: accountServablePct ?? sourceSsot.servablePct ?? summary.bottleneckPct,
      health: isSinglePoolNonAgy
        ? resolveSinglePoolHealth({
            sourceId: id,
            isPaused,
            accounts,
            tierBreakdown,
            servablePct: accountServablePct,
          })
        : isPaused
          ? ("paused" as const)
          : active.some((a) => a.state === "needsLogin")
            ? ("attention" as const)
            : usable.length
              ? usable.length === active.length && !usable.some((a) => a.state === "partial")
                ? ("ok" as const)
                : ("partial" as const)
              : active.some((a) => a.state === "exhausted")
                ? ("exhausted" as const)
                : ("unknown" as const),
    };
  });
}

export const CLAUDE_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function inspectClaudeSnapshot(record: Row, now = Date.now()) {
  const resetAt = (value: unknown) => {
    const t =
      typeof value === "number"
        ? value < 1e12
          ? value * 1000
          : value
        : typeof value === "string"
          ? Date.parse(value)
          : NaN;
    const date = new Date(t);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  };
  const hasRecord = isRow(record) && Object.keys(record).length > 0;
  const hasReadAtKey = isRow(record) && Object.prototype.hasOwnProperty.call(record, "readAt");
  const readAt = typeof record?.readAt === "string" && record.readAt.trim() ? record.readAt : undefined;
  const readAtMs = readAt ? Date.parse(readAt) : NaN;
  const readAtInvalid = hasReadAtKey && !Number.isFinite(readAtMs);
  const readAtExpired = Number.isFinite(readAtMs) && now - readAtMs > CLAUDE_SNAPSHOT_MAX_AGE_MS;

  const rawLimits = rowsOf((record?.rate_limits ?? record?.usage_report?.rate_limits)?.limits);
  const rawPools: QuotaWindow[] = rawLimits.length
    ? rawLimits.map((w) => {
        const session = w.kind === "session",
          weekly = w.kind === "weekly_all";
        const model = w.scope?.model?.display_name;
        return {
          id: session ? "five_hour" : weekly ? "seven_day" : "weekly_scoped",
          label: session ? "5 小时" : weekly ? "7 天" : typeof model === "string" && model ? model + " · 7 天" : "专项 · 7 天",
          remainingPct: typeof w.percent === "number" ? pct(100 - w.percent) : null,
          resetsAt: resetAt(w.resets_at),
        };
      })
    : Object.entries<Row>((record?.rate_limit_info ?? record)?.unifiedWindows ?? {})
        .filter(([, w]) => isRow(w))
        .map(([key, w]) => ({
          id: key,
          label: ({ five_hour: "5 小时", seven_day: "7 天" } as Record<string, string>)[key] ?? key,
          remainingPct: typeof w.utilization === "number" ? pct(100 - w.utilization * 100) : null,
          resetsAt: resetAt(w.resetsAt),
        }));

  const resetTimestamps = rawPools
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((ms) => Number.isFinite(ms));
  const allResetsPastWithoutReadAt =
    !hasReadAtKey && rawPools.length > 0 && resetTimestamps.length > 0 && resetTimestamps.every((ms) => ms <= now);
  const snapshotExpired = readAtInvalid || readAtExpired || allResetsPastWithoutReadAt;
  const isFresh = hasRecord && !snapshotExpired && (readAt !== undefined || rawPools.length > 0);

  return { hasRecord, readAt, rawPools, snapshotExpired, isFresh };
}

export function claudeQuota(
  status: Pick<ClaudeStatus, "loggedIn" | "subscriptionType" | "error" | "email" | "orgName"> & {
    stopped?: boolean;
    authUnknown?: boolean;
  },
  record: Row,
): QuotaSource {
  if (status.stopped) {
    return {
      id: "claude",
      name: "Claude",
      kind: "claude",
      isolated: true,
      remainingPct: null,
      bottleneckPct: null,
      pools: [],
      accounts: [],
      health: "paused",
      note: "Claude 官方订阅已停订，已静默归档（0 后台探活）",
    };
  }
  const now = Date.now();
  const { hasRecord, readAt, rawPools, snapshotExpired } = inspectClaudeSnapshot(record, now);

  if (status.authUnknown) {
    const staleFlag = hasRecord
      ? snapshotExpired || (readAt ? isStale(readAt, "claude", now) : false)
      : undefined;
    return {
      readAt,
      ...(staleFlag !== undefined ? { stale: staleFlag } : {}),
      id: "claude",
      name: "Claude",
      kind: "claude",
      isolated: true,
      remainingPct: null,
      bottleneckPct: null,
      pools: [],
      accounts: [],
      health: "unknown",
      note: status.error ?? (snapshotExpired ? "未确认登录且额度快照已过期" : "未确认 Claude 登录状态"),
    };
  }

  if (!status.loggedIn) {
    const staleFlag = hasRecord ? (snapshotExpired || (readAt ? isStale(readAt, "claude", now) : true)) : undefined;
    return {
      readAt,
      ...(staleFlag !== undefined ? { stale: staleFlag } : {}),
      id: "claude",
      name: "Claude",
      kind: "claude",
      isolated: true,
      remainingPct: null,
      bottleneckPct: null,
      pools: [],
      accounts: [],
      health: "paused",
      note:
        status.error ??
        (hasRecord && (snapshotExpired || rawPools.length > 0)
          ? "未登录 Claude CLI"
          : "Claude 官方订阅已停用（未登录），不参与网关轮换"),
    };
  }

  if (snapshotExpired) {
    const ssot = computeSsotProjection("claude", [], { state: "unknown", stopped: false });
    return {
      readAt,
      stale: true,
      id: "claude",
      name: "Claude",
      kind: "claude",
      isolated: true,
      remainingPct: null,
      bottleneckPct: null,
      pools: [],
      accounts: [
        {
          id: "claude",
          label: status.email ? [status.email, status.orgName].filter(Boolean).join(" · ") : "Claude",
          readAt,
          stale: true,
          plan: status.subscriptionType ?? undefined,
          available: true,
          state: "unknown",
          windows: [],
          ...ssot,
        },
      ],
      health: "unknown",
      note: status.error ?? "已登录，额度快照已过期待刷新",
    };
  }

  const pools = rawPools;
  const known = pools.map((w) => w.remainingPct).filter((v) => v !== null);
  const remainingPct = known.length ? Math.min(...known) : null;
  const stale = isStale(readAt, "claude", now);
  const ssot = computeSsotProjection("claude", pools, {
    state: remainingPct === null ? "unknown" : remainingPct === 0 ? "exhausted" : "ready",
    stopped: false,
  });
  return {
    readAt,
    ...(readAt ? { stale } : {}),
    id: "claude",
    name: "Claude",
    kind: "claude",
    isolated: true,
    remainingPct,
    bottleneckPct: remainingPct,
    pools,
    accounts: [
      {
        id: "claude",
        label: status.email ? [status.email, status.orgName].filter(Boolean).join(" · ") : "Claude",
        readAt,
        ...(readAt ? { stale } : {}),
        plan: status.subscriptionType ?? undefined,
        available: remainingPct !== null && remainingPct > 0,
        state: remainingPct === null ? "unknown" : remainingPct === 0 ? "exhausted" : "ready",
        windows: pools,
        ...ssot,
        nextResetAt: pools
          .map((w) => w.resetsAt)
          .filter((t): t is string => !!t && Date.parse(t) > now)
          .sort()[0],
      },
    ],
    health: remainingPct === null ? "unknown" : remainingPct === 0 ? "exhausted" : "ok",
    note: status.error ?? status.subscriptionType,
  };
}
