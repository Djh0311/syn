import { createHash } from "node:crypto";
import { LENNY_SOURCES, windows, isStale } from "./quotas";
import { fail, nonempty, rowsOf, type Row } from "./storage";
import type { UpdateModelsRequest } from "../../shared/protocol";

export interface Model {
  id: string;
  name: string;
  key?: string;
  vendor?: string;
  routes?: Record<string, string>;
  context?: number;
  output?: number;
  levels?: string[];
  defaultEffort?: string;
  sources: { provider: string; id: string; levels?: string[] }[];
}

export const revision = (p?: Row) =>
  createHash("sha256")
    .update(JSON.stringify([p?.models, p?.noModels, p?.bestInFamily]))
    .digest("hex");

export function picked(p: Row | undefined, models: Model[], source: string): Set<string> {
  if (!p || p.noModels) return new Set();
  if (Array.isArray(p.models) && p.models.length)
    return new Set(p.models.map((m) => (typeof m === "string" ? m : m?.id)).filter(nonempty));
  return new Set(models.flatMap((m) => m.sources.filter((o) => o.provider === source).map((o) => o.id)));
}

export function selection(req: UpdateModelsRequest, providers: Row[], models: Model[]) {
  if (!req.sources.length || req.sources.length > LENNY_SOURCES.length) fail("没有有效的模型修改");
  const seen = new Set();
  return req.sources.map((s) => {
    if (!(LENNY_SOURCES as readonly string[]).includes(s.source) || seen.has(s.source)) fail("订阅来源无效");
    seen.add(s.source);
    const provider = providers.find((p) => p.id === s.source);
    if (!provider || revision(provider) !== s.revision) fail("模型选项已在其他页面更新，请刷新后重新选择", 409);
    if (!s.changes.length || s.changes.length > models.length) fail("模型修改无效");
    const ids = picked(provider, models, s.source),
      changed = new Set();
    for (const change of s.changes) {
      const offers = models.find((m) => m.id === change.id)?.sources.filter((o) => o.provider === s.source);
      if (!offers?.length || changed.has(change.id)) fail("模型不属于当前订阅");
      changed.add(change.id);
      for (const o of offers)
        if (change.enabled) ids.add(o.id);
        else ids.delete(o.id);
    }
    return { ...s, ids };
  });
}

export function modelView(models: Model[], providers: Row[], usage: Row[]) {
  const counts = new Map<string, number[]>();
  for (const u of usage) {
    const age = (Date.now() - Date.parse(u.t)) / 86400000;
    if (!(age >= 0 && age <= 30)) continue;
    const key = JSON.stringify([u.provider, u.model]),
      v = counts.get(key) ?? [0, 0, 0];
    if (age <= 1) v[0]++;
    if (age <= 7) v[1]++;
    v[2]++;
    counts.set(key, v);
  }
  const selected = new Map(
    LENNY_SOURCES.map((s) => [
      s,
      picked(
        providers.find((p) => p.id === s),
        models,
        s,
      ),
    ]),
  );
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    vendor: m.vendor,
    contextTokens: m.context,
    outputTokens: m.output,
    offers: LENNY_SOURCES.flatMap((source) => {
      const ids = [...new Set(m.sources.filter((o) => o.provider === source).map((o) => o.id))];
      if (!ids.length) return [];
      const calls = [0, 0, 0];
      for (const id of ids) counts.get(JSON.stringify([source, id]))?.forEach((n, i) => (calls[i] += n));
      return [
        {
          source,
          enabled: ids.some((id) => selected.get(source)!.has(id)),
          calls24h: calls[0],
          calls7d: calls[1],
          calls30d: calls[2],
        },
      ];
    }),
  }));
}

function isoTime(value: unknown) {
  const t = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(new Date(t).getTime()) ? new Date(t).toISOString() : null;
}

export function engineView(
  agy: boolean,
  data: Row,
  p: Row,
  _config: string,
  fallback: Row[],
  events: Row[] = [],
) {
  const today = new Date().setHours(0, 0, 0, 0),
    week = today - 6 * 86400000;
  const counts = new Map<string, { today: number; week: number }>();
  for (const e of events) {
    if (agy ? e.action !== "pick" : e.event !== "start") continue;
    const t = agy && typeof e.ts === "number" ? e.ts * 1000 : Date.parse(agy ? e.ts : e.at);
    if (!(t >= week && t <= Date.now())) continue;
    const key = String(agy ? e.to_email : e.account).toLowerCase(),
      value = counts.get(key) ?? { today: 0, week: 0 };
    value.week++;
    if (t >= today) value.today++;
    counts.set(key, value);
  }
  const user = (a: Row): string | undefined => [a.email, a.user].find(nonempty);
  const explainedAccounts = rowsOf(data.accounts);
  const accounts = new Map<string, Row>();
  for (const a of [...fallback, ...explainedAccounts]) {
    const key = user(a)?.toLowerCase();
    if (key) accounts.set(key, { ...accounts.get(key), ...a });
  }
  const explainedOrder = agy ? data.order : Array.isArray(data.accounts) ? explainedAccounts.map(user) : undefined;
  const rawOrder =
    p.selectorOrder ??
    explainedOrder ??
    (Array.isArray(p.accountOrder) ? p.accountOrder.filter((v) => nonempty(v) && accounts.has(v.toLowerCase())) : []);
  const order: string[] = Array.isArray(rawOrder) ? rawOrder.filter(nonempty) : [];
  const users = [...new Set([...order.map((v) => v.toLowerCase()), ...accounts.keys()])].filter(
    (k) => !p.excluded?.some((u: string) => u.toLowerCase() === k),
  );
  const aliases = Object.fromEntries(Object.entries(p.accountNames ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const poolNames: Record<string, string> = agy ? { gemini: "Gemini", claude: "Claude & GPT" } : { codex: "Codex" };
  const nextPools = Object.entries(poolNames).map(([pool, label]) => {
    const pick = agy ? data.pools?.[pool] : data;
    const candidate = agy ? pick?.next : data.next && explainedAccounts.find((a) => a.id === data.next)?.user;
    const next = nonempty(candidate) && users.includes(candidate.toLowerCase()) ? candidate : null;
    return {
      pool,
      label,
      user: next ?? null,
      name: next ? (aliases[next.toLowerCase()] ?? next.split("@")[0]) : null,
      why: pick?.why ?? null,
    };
  });
  const rows = users.map((key, i) => {
    const a = accounts.get(key) ?? {};
    const label = user(a) ?? order.find((v) => v.toLowerCase() === key)!;
    const cached = fallback.find((r) => user(r)?.toLowerCase() === key);
    const raw: Row[] = agy
      ? Object.entries(poolNames).flatMap(([pool, group]) =>
          rowsOf(a.pools?.[pool]?.windows).map((w: Row) => ({
            ...w,
            pool: w.pool ?? group,
            name: w.name ?? w.period,
            resetsAt: isoTime(w.resetsAt),
          })),
        )
      : (a.windows ?? []);
    const cachedWindows = windows(agy ? "agy" : "codex", cached?.windows ?? []);
    const explained = windows(agy ? "agy" : "codex", raw);
    const pools = [...new Set([...cachedWindows, ...explained].map((w) => w.id))].map((id) => {
      const saved = cachedWindows.find((w) => w.id === id);
      const live = explained.find((w) => w.id === id);
      const w = live?.remainingPct != null ? live : (saved ?? live!);
      const group = w.group === "Gemini" ? "gemini" : agy ? "claude" : "codex";
      const left = a.pools?.[group]?.left;
      const hasDetail = explained.some((d) => d.group === w.group && d.remainingPct != null);
      const remainingPct =
        a.needsLogin || a.needsReauth || a.authState === "expired"
          ? null
          : agy && !hasDetail && Number.isFinite(left)
            ? left
            : w.remainingPct;
      const skip = agy
        ? Object.entries(data.pools?.[group]?.skipped ?? {}).find(([u]) => u.toLowerCase() === key)?.[1]
        : a.state === "exhausted"
          ? "exhausted"
          : undefined;
      const cooldownUntil = isoTime(a.pools?.[group]?.cooldownUntil);
      const state =
        skip === "cooldown" || Date.parse(cooldownUntil ?? "") > Date.now()
          ? "cooldown"
          : skip === "exhausted" || remainingPct === 0
            ? "exhausted"
            : skip || remainingPct == null
              ? "unknown"
              : "ready";
      const reason =
        state === "cooldown" ? "冷却中" : state === "exhausted" ? "额度耗尽" : skip ? String(skip) : null;
      return {
        ...w,
        remainingPct,
        resetsAt: a.needsLogin || a.needsReauth ? null : (live?.resetsAt ?? saved?.resetsAt),
        state,
        cooldownUntil,
        skipReason: reason && poolNames[group] + " " + reason,
      };
    });
    const poolStates = Object.values(poolNames).map((name) => {
      const states = pools.filter((w) => !agy || w.group === name).map((w) => w.state);
      return ["cooldown", "exhausted", "ready"].find((s) => states.includes(s)) ?? "unknown";
    });
    const known = Object.entries(poolNames).flatMap(([pool, name]) => {
      const values = pools.filter((w) => !agy || w.group === name).flatMap((w) => w.remainingPct ?? []);
      const left = a.pools?.[pool]?.left ?? (values.length ? Math.min(...values) : null);
      return left == null ? [] : [left];
    });
    const picks = nextPools.filter((p) => p.user?.toLowerCase() === key);
    const [email, ...suffix] = label.split(" · ");
    const stale = isStale(a.readAt, agy ? "agy" : "codex");
    return {
      pools,
      readAt: nonempty(a.readAt) ? a.readAt : undefined,
      stale,
      exhaustedUntil: isoTime(a.exhaustedUntil),
      nextFor: picks.map((p) => p.label),
      nextWhy: picks.map((p) => p.why).filter(Boolean).join("；") || null,
      skipReasons: [...new Set(pools.flatMap((w) => (w.skipReason ? [w.skipReason] : [])))],
      user: label,
      name: aliases[key] ?? [email.split("@")[0], ...suffix].join(" · "),
      first: i === 0,
      pos: i,
      plan: !agy && nonempty(cached?.plan) ? cached.plan : nonempty(a.plan) ? a.plan : undefined,
      ...(a.authState ? { authState: a.authState } : {}),
      ...(a.lastErrorCode ? { lastErrorCode: a.lastErrorCode } : {}),
      ...(a.needsReauth ? { needsReauth: a.needsReauth } : {}),
      state:
        a.on === false
          ? "off"
          : a.needsLogin || a.lapsed || a.needsReauth || a.authState === "expired"
            ? "needsLogin"
            : a.ineligible
              ? "ineligible"
              : a.state === "available"
                ? "ready"
                : (a.state ??
                  (poolStates.every((s) => s === "ready")
                    ? "ready"
                    : poolStates.includes("ready")
                      ? "partial"
                      : poolStates.includes("cooldown")
                        ? "cooldown"
                        : poolStates.includes("unknown")
                          ? "unknown"
                          : "exhausted")),
      left: a.left ?? (known.length ? Math.max(...known) : null),
      bound: a.boundThreads ?? a.bound ?? 0,
      ...(counts.get(agy ? key : String(a.id).toLowerCase()) ?? { today: 0, week: 0 }),
    };
  });
  const next = agy
    ? Object.entries<Row>(data.pools ?? {})
        .filter(([, v]) => nonempty(v?.next))
        .map(([k, v]) => k + " " + v.next)
        .join("；")
    : [nextPools[0]?.user, data.why].filter(Boolean).join(" · ");
  return {
    nextPools,
    accounts: rows,
    strategy: data.strategy ?? p.routing ?? "",
    nextSummary: next || null,
    error: data.error ?? null,
  };
}
