import { createHash } from "node:crypto";
import path from "node:path";
import type { ApiKeyProviderPublic } from "../shared/contracts/apiKeyProviders";

export type WelfareHealthLabel = "unknown" | "healthy" | "cooldown" | "congested" | "auth_invalid" | "interface_unsupported" | "model_unsupported";
type KeyHealth = { failures: number; label: WelfareHealthLabel; untilMs: number };
type Station = {
  config?: string;
  active: number;
  congestionUntilMs: number;
  lastVerifiedAt?: number;
  recoveredAt?: number;
  lastSuccessAt?: number;
  lastProbeAt?: number;
  probe: "unknown" | "healthy" | "unsupported";
  keys: Map<string, KeyHealth>;
  unsupported: Map<string, number>;
};
type RoundSample = { id: string; complete: boolean; status: number; at: number; cancellation?: string };
const MAX_STATIONS = 2048;
const MAX_DETAILS = 128;
const MAX_ROUND_SAMPLES = 200;
const stations = new Map<string, Station>();
const probing = new Map<string, Promise<number | undefined>>();
const rounds = new Map<string, RoundSample>();
const roundHistory = new Map<string, Map<string, RoundSample>>();
let anonymousRoundSeq = 0;
const slot = (dataDir: string, id: string) => `${path.resolve(dataDir)}::${id.toLowerCase()}`;
function station(dataDir: string, id: string): Station {
  const key = slot(dataDir, id);
  let value = stations.get(key);
  if (!value) {
    if (stations.size >= MAX_STATIONS) {
      const idle = [...stations].find(([key, row]) => !row.active && !probing.has(key));
      if (idle) stations.delete(idle[0]);
    }
    value = { active: 0, congestionUntilMs: 0, probe: "unknown", keys: new Map(), unsupported: new Map() };
    stations.set(key, value);
  }
  return value;
}
function boundedSet<T>(map: Map<string, T>, key: string, value: T) {
  if (!map.has(key) && map.size >= MAX_DETAILS) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function syncWelfareHealthConfig(dataDir: string, provider: ApiKeyProviderPublic): boolean {
  const state = station(dataDir, provider.providerId);
  const config = createHash("sha256").update(JSON.stringify([
    provider.baseUrl, provider.enabled, provider.updatedAt, provider.autoRotate,
    provider.keys, provider.models, provider.defaultHeaders, provider.skipReason,
  ])).digest("hex");
  const changed = state.config !== undefined && state.config !== config;
  if (changed) {
    state.keys.clear(); state.unsupported.clear(); state.congestionUntilMs = 0;
    state.probe = "unknown"; state.lastProbeAt = undefined; state.lastVerifiedAt = undefined;
  }
  state.config = config;
  return changed;
}

export function welfareConsecutiveFailures(dataDir: string, providerId: string, keyId: string): number {
  return station(dataDir, providerId).keys.get(keyId)?.failures ?? 0;
}
export function recordWelfareHealthFailure(params: {
  dataDir: string; providerId: string; keyId: string; protocol: string; modelId?: string;
  label: WelfareHealthLabel; untilMs: number; nowMs: number;
}) {
  const state = station(params.dataDir, params.providerId);
  if (params.label === "model_unsupported" || params.label === "interface_unsupported") {
    boundedSet(state.unsupported, `${params.protocol}::${params.label === "model_unsupported" ? params.modelId?.toLowerCase() ?? "" : "*"}`, params.untilMs);
    return;
  }
  boundedSet(state.keys, params.keyId, { failures: Math.min(20, welfareConsecutiveFailures(params.dataDir, params.providerId, params.keyId) + 1),
    label: params.label, untilMs: params.untilMs });
  if (params.label === "congested") state.congestionUntilMs = Math.max(state.congestionUntilMs, params.untilMs);
}
export function isWelfareModelUnsupported(dataDir: string, providerId: string, protocol: string, modelId: string, nowMs: number) {
  return (station(dataDir, providerId).unsupported.get(`${protocol}::${modelId.toLowerCase()}`) ?? 0) > nowMs;
}
export function recordWelfareHealthSuccess(dataDir: string, providerId: string, keyId: string, nowMs = Date.now()) {
  const state = station(dataDir, providerId);
  if (state.keys.has(keyId) || state.probe !== "healthy") state.recoveredAt = nowMs;
  state.keys.delete(keyId); state.lastSuccessAt = nowMs; state.lastVerifiedAt = nowMs;
  state.probe = "healthy"; state.congestionUntilMs = 0;
}

/** Soft pressure influences only candidates already allowed by the configured free-pool policy. */
export function welfareStationPressure(dataDir: string, providerId: string, nowMs = Date.now()): number {
  const state = station(dataDir, providerId);
  return state.active + (state.congestionUntilMs > nowMs ? 2 : 0);
}
export function acquireWelfareConcurrency(dataDir: string, providerId: string): () => void {
  const state = station(dataDir, providerId);
  state.active++;
  let released = false;
  return () => { if (!released) { released = true; state.active = Math.max(0, state.active - 1); } };
}

export function welfareProbeDue(dataDir: string, providerId: string, poolEmpty: boolean, nowMs = Date.now()): boolean {
  const state = station(dataDir, providerId);
  if (state.lastProbeAt !== undefined && nowMs - state.lastProbeAt < 30_000) return false;
  if (poolEmpty) return true;
  const expiredNeedsProbe = (until: number) =>
    until > 0 && until <= nowMs && (state.lastProbeAt === undefined || state.lastProbeAt < until);
  return [...state.keys.values()].some(key => expiredNeedsProbe(key.untilMs)) ||
    [...state.unsupported.values()].some(expiredNeedsProbe);
}

/** One station-wide metadata GET, coalesced across callers. Caller cancellation never poisons health. */
export function probeWelfareStation(
  dataDir: string, providerId: string, task: () => Promise<number>, nowMs?: number,
): Promise<number | undefined> {
  const key = slot(dataDir, providerId);
  const existing = probing.get(key);
  if (existing) return existing;
  const state = station(dataDir, providerId), config = state.config;
  state.lastProbeAt = nowMs ?? Date.now();
  const promise = Promise.resolve().then(task).then(status => {
    if (state.config === config) {
      const verifiedAt = nowMs ?? Date.now();
      state.lastVerifiedAt = verifiedAt;
      state.probe = status >= 200 && status < 300 ? "healthy" : [404, 405, 501].includes(status) ? "unsupported" : "unknown";
      if (state.probe === "healthy") {
        let clearedExpired = false;
        for (const [keyId, rec] of state.keys) {
          if (rec.untilMs > 0 && rec.untilMs <= verifiedAt && (rec.label === "cooldown" || rec.label === "congested")) {
            // /models 200 only opens the expired cooldown gate for one real inference probe; never reset consecutiveFailures.
            state.keys.set(keyId, { failures: rec.failures, label: "healthy", untilMs: 0 });
            clearedExpired = true;
          }
        }
        if (state.congestionUntilMs > 0 && state.congestionUntilMs <= verifiedAt) {
          state.congestionUntilMs = 0;
          clearedExpired = true;
        }
        if (clearedExpired) state.recoveredAt = verifiedAt;
      }
    }
    return state.config === config ? status : undefined;
  }, (probeErr) => {
    void probeErr;
    return undefined;
  }).finally(() => { if (probing.get(key) === promise) probing.delete(key); });
  probing.set(key, promise);
  return promise;
}

export function recordWelfareRound(dataDir: string, complete: boolean, status: number, cancellation?: string, roundId?: string) {
  const root = path.resolve(dataDir);
  if (!rounds.has(root) && rounds.size >= MAX_STATIONS) {
    const oldest = rounds.keys().next().value!;
    rounds.delete(oldest);
    roundHistory.delete(oldest);
  }
  const sampleId = roundId?.trim() || `req-${++anonymousRoundSeq}`;
  const sample: RoundSample = { id: sampleId, complete, status, at: Date.now(), ...(cancellation ? { cancellation } : {}) };
  rounds.set(root, sample);
  let hist = roundHistory.get(root);
  if (!hist) {
    hist = new Map();
    roundHistory.set(root, hist);
  }
  hist.delete(sampleId);
  while (hist.size >= MAX_ROUND_SAMPLES) hist.delete(hist.keys().next().value!);
  hist.set(sampleId, sample);
}
export function getWelfarePoolRuntimeSummary(dataDir: string, nowMs = Date.now()) {
  const root = path.resolve(dataDir);
  const prefix = root + "::";
  const sites = [...stations].filter(([key]) => key.startsWith(prefix)).map(([key, state]) => {
    const labels = new Set<WelfareHealthLabel>();
    if (state.congestionUntilMs > nowMs) labels.add("congested");
    for (const value of state.keys.values()) if (value.untilMs > nowMs) labels.add(value.label);
    for (const [scope, until] of state.unsupported) if (until > nowMs) labels.add(scope.endsWith("::*") ? "interface_unsupported" : "model_unsupported");
    if (!labels.size) labels.add(state.lastSuccessAt ? "healthy" : "unknown");
    return { providerId: key.slice(prefix.length), activeConcurrency: state.active,
      recentCongestionUntil: state.congestionUntilMs || undefined, labels: [...labels],
      probe: state.probe, lastVerifiedAt: state.lastVerifiedAt, recoveredAt: state.recoveredAt, lastSuccessAt: state.lastSuccessAt,
      keys: [...state.keys].map(([keyId, value]) => ({ keyId, ...value })),
      unsupported: [...state.unsupported].map(([scope, untilMs]) => ({ scope, untilMs })),
    };
  });
  const samples = [...(roundHistory.get(root)?.values() ?? [])];
  const totalRounds = samples.length;
  const completedRounds = samples.filter(s => s.complete).length;
  const cancellationBreakdown: Record<string, number> = {};
  let cancelledRounds = 0;
  for (const s of samples) {
    if (s.cancellation) {
      cancelledRounds += 1;
      cancellationBreakdown[s.cancellation] = (cancellationBreakdown[s.cancellation] ?? 0) + 1;
    }
  }
  const lastSuccessAt = Math.max(0, ...sites.map(site => site.lastSuccessAt ?? 0)) || undefined;
  return {
    round: rounds.get(root),
    roundStats: {
      totalRounds,
      completedRounds,
      completionRate: totalRounds > 0 ? completedRounds / totalRounds : null,
      cancelledRounds,
      cancellationBreakdown,
      sampleFromAt: samples[0]?.at,
      sampleToAt: samples.at(-1)?.at,
      lastSuccessAt,
    },
    lastSuccessAt,
    sites,
  };
}
export function clearWelfareHealthForTests() { stations.clear(); probing.clear(); rounds.clear(); roundHistory.clear(); }
