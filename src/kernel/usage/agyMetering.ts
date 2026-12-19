import { turnCoverage, uncachedTurnInput } from "../../shared/usageTokens";
import { meterIdentity } from "./turnLedger";
import { join } from "node:path";
import { FileProjectionCache } from "../../infra/fileProjectionCache";
import {
  classifyAgyMeteredFamily,
  isKnownZeroMultiplierAgyModel,
  type MeteredAgyModelFamily,
} from "../../shared/modelRules";
import { AgyMetering, type TurnUsageRecord } from "../../shared/protocol";
import { publicField } from "../../infra/gateway/publicField";
import { rowsOf, type Row } from "../../infra/gateway/storage";

const agyReportFileCache = new FileProjectionCache<Row>({ maxEntries: 16 });
function readCachedAgyReport(filePath: string): Row {
  try {
    return (
      agyReportFileCache.getOrProject(filePath, (bytes) => {
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Row) : {};
        } catch {
          return {};
        }
      }) ?? {}
    );
  } catch {
    return {};
  }
}

const day = 86400000;
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
function mix(p: Row) {
  const { inputTokens: input, outputTokens: output, totalTokens: total } = p;
  const cached = p.cachedReadTokens ?? 0,
    thought = p.thoughtTokens ?? 0;
  if (![input, output, total, cached, thought].every(valid) || !total || cached > input) return null;
  if (total !== input + output && total !== input + output + thought) return null;
  return { ordinary: input - cached, cached, output: total - input, total };
}

type MeteredModelFamily = MeteredAgyModelFamily;
const meteredFamily = (model: unknown, allowArgonSubstring = false): MeteredModelFamily | null =>
  classifyAgyMeteredFamily(model, allowArgonSubstring);
const knownZeroMultiplierModel = (model: string) => isKnownZeroMultiplierAgyModel(model);
const multiplier = (family: MeteredModelFamily, ts: number) =>
  family === "carbon" ? 4 : ts >= Date.UTC(2026, 11, 1) ? 2 : 1;

export function agyMetering(config: string, turns: TurnUsageRecord[], now = Date.now()) {
  const reports = new Map<string, Row>(),
    events = new Map<string, Row>(),
    ultra = new Set<string>(),
    unmetered = new Map<string, { model: string; events: number; lastSeenAt?: string | null }>();
  const samples: NonNullable<ReturnType<typeof mix>>[] = [];
  const observeUnmetered = (model: unknown, ts: unknown) => {
    if (typeof model !== "string" || !model.trim()) return;
    const clean = model.trim();
    const at = typeof ts === "number" && Number.isFinite(ts) ? new Date(ts).toISOString() : null;
    const old = unmetered.get(clean) ?? { model: clean, events: 0, lastSeenAt: null };
    old.events += 1;
    if (at && (!old.lastSeenAt || Date.parse(at) > Date.parse(old.lastSeenAt))) old.lastSeenAt = at;
    unmetered.set(clean, old);
  };
  const classify = (model: unknown, ts: unknown, allowArgonSubstring = false): MeteredModelFamily | null => {
    const family = meteredFamily(model, allowArgonSubstring);
    if (family) return family;
    if (typeof model === "string" && model.trim() && !knownZeroMultiplierModel(model.trim())) observeUnmetered(model, ts);
    return null;
  };
  for (const file of ["local", "peer"]) {
    const r = readCachedAgyReport(join(config, "agy-usage-reports", file + ".json"));
    const device = publicField(r.device);
    if (
      device &&
      Number.isFinite(Date.parse(r.generatedAt)) &&
      (!reports.has(device) || Date.parse(r.generatedAt) > Date.parse(reports.get(device)!.generatedAt))
    )
      reports.set(device, r);
  }
  for (const report of reports.values()) {
    for (const [name, a] of Object.entries(report.accounts ?? {}) as [string, Row][])
      if (/ultra/i.test(a?.tier) && publicField(name) === name) ultra.add(name);
    for (const s of rowsOf(report.recentTokenMix?.samples)) {
      const m = mix({
        inputTokens: s.breakdown?.input,
        outputTokens: s.breakdown?.output,
        cachedReadTokens: s.breakdown?.["cache-read"],
        thoughtTokens: s.breakdown?.reasoning,
        totalTokens: s.usedTokens,
      });
      if (m) samples.push(m);
    }
    for (const e of rowsOf(report.tokenEvents)) {
      if (!valid(e.ts)) continue;
      if (!classify(e.model, e.ts)) continue;
      addEvent(meterIdentity(e) ?? "unkeyed/" + events.size, { ...e, reportAt: e.ts });
    }
  }
  function addEvent(key: string, e: Row) {
    const old = events.get(key);
    if (!old) {
      events.set(key, { ...e, conflict: e.conflict || e.usageConflict });
      return;
    }
    const oldParts = mix(old.tokenParts ?? {}),
      parts = mix(e.tokenParts ?? {});
    old.conflict ||=
      e.conflict ||
      e.usageConflict ||
      (old.reportAt != null && e.reportAt != null && old.reportAt !== e.reportAt) ||
      (e.value != null && old.value != null && old.value !== e.value) ||
      (e.account && old.account && old.account !== e.account) ||
      (e.model && old.model && meteredFamily(old.model, true) !== meteredFamily(e.model, true)) ||
      (oldParts && parts && JSON.stringify(oldParts) !== JSON.stringify(parts));
    old.account ??= e.account;
    old.value ??= e.value;
    old.model ??= e.model;
    if (!oldParts && parts) old.tokenParts = e.tokenParts;
  }
  for (const r of turns) {
    if (!["agy", "antigravity"].includes(r.entryId)) continue;
    // An unbilled interruption remains in the turn ledger. It supplies no metering event.
    if (r.status !== "ok" && turnCoverage(r) === "missing" && r.reasoningTokens == null) continue;
    const ts = Date.parse(r.recordedAt);
    if (!classify(r.model, ts, true)) continue;
    const input = uncachedTurnInput(r);
    addEvent(r.meterIdentity ?? "syn/" + r.id, {
      ts,
      account: r.account,
      model: r.model,
      value: r.totalTokens,
      tokenParts: {
        inputTokens: input == null ? null : input + (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0),
        cachedReadTokens: r.cacheReadTokens,
        outputTokens: r.outputTokens,
        thoughtTokens: r.reasoningTokens,
        totalTokens: r.totalTokens,
      },
    });
  }
  function period(start: number, end: number, account?: string, family?: MeteredModelFamily) {
    let direct = 0,
      extrapolated = 0,
      unknown = 0,
      conflicts = 0,
      value = 0;
    for (const e of events.values()) {
      if (e.ts < start || e.ts >= end || (account && e.account !== account)) continue;
      const eventFamily = meteredFamily(e.model, true);
      if (!eventFamily || (family && eventFamily !== family)) continue;
      if (e.conflict) {
        conflicts++;
        unknown++;
        continue;
      }
      if (e.coverageComplete === false || e.partial === true) {
        unknown++;
        continue;
      }
      const scale = multiplier(eventFamily, e.ts);
      const cost = (m: NonNullable<ReturnType<typeof mix>>) =>
        (scale * (2 * m.ordinary + 0.1 * m.cached + 10 * m.output)) / 1e6;
      const parts = mix(e.tokenParts ?? {});
      if (e.value === 0 && !Object.values(e.tokenParts ?? {}).some(n => valid(n) && n > 0)) {
        direct++;
      } else if (parts && valid(e.value) && parts.total === e.value) {
        direct++;
        value += cost(parts);
      } else if (!parts && !valid(e.tokenParts?.inputTokens) && samples.length && valid(e.value)) {
        extrapolated++;
        value +=
          (e.value * samples.reduce((a, m) => a + cost(m), 0)) / samples.reduce((a, m) => a + m.total, 0);
      } else unknown++;
    }
    const count = direct + extrapolated + unknown;
    const coverageGaps = [...reports.values()].filter((r) => {
      const first = Date.parse(r.coverage?.firstEventAt),
        last = Date.parse(r.coverage?.lastEventAt);
      return (
        !Number.isFinite(first) ||
        !Number.isFinite(last) ||
        first > start ||
        last < start ||
        Date.parse(r.generatedAt) < Math.min(now, end) - 900_000
      );
    }).length;
    unknown += coverageGaps;
    return {
      events: count,
      unknown,
      conflicts,
      coverageGaps,
      estimate: unknown || !count ? null : value,
      method:
        unknown || !count
          ? "composition-unknown"
          : direct && extrapolated
            ? "mixed-direct+extrapolation"
            : direct
              ? "direct-meter"
              : "recent-mix-extrapolation",
    };
  }
  const local = new Date(now + 8 * 3600000);
  const monday =
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() - ((local.getUTCDay() + 6) % 7),
    ) -
    8 * 3600000;
  const presentFamilies = [...events.values()]
    .map((e) => meteredFamily(e.model, true))
    .filter((f): f is MeteredModelFamily => !!f);
  const unmeteredModels = [...unmetered.values()].sort((a, b) => a.model.localeCompare(b.model));
  return AgyMetering.parse({
    rolling7d: period(now - 7 * day, now + 1),
    previousWeek: period(monday - 7 * day, monday),
    byAccount: Object.fromEntries([...ultra].map((a) => [a, period(now - 7 * day, now + 1, a)])),
    byModel: Object.fromEntries(
      (["argon", "carbon"] as const)
        .filter((family) => presentFamilies.includes(family))
        .map((family) => [family, period(now - 7 * day, now + 1, undefined, family)]),
    ),
    ...(unmeteredModels.length ? { unmeteredModels } : {}),
    ...(unmeteredModels.length
      ? {
          warnings: unmeteredModels.map(
            (m) => `未计量模型 ${m.model}：已观察到 ${m.events} 次 AGY 用量事件，未纳入美元等值计量，请补充计价规则`,
          ),
        }
      : {}),
    devices: [...reports].map(([device, r]) => ({
      device,
      generatedAt: new Date(r.generatedAt).toISOString(),
      stale: now - Date.parse(r.generatedAt) > 900000,
    })),
    note: "Gemini 4 Argon 按事件日期使用 2026-12-01 前 1×、之后 2×；Gemini 4 Carbon 固定 4×。缺少组成且无近期样本时，美元等值未知。",
  });
}
