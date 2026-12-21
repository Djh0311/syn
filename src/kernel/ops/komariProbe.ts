import fs from "node:fs";
import path from "node:path";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { redactSecrets } from "../../shared/redaction";
import { loadRuntimeSettings } from "../config";
import { assertSafeTarget } from "./opsSanitizeGuard";
import type { OpsKomariNodeItem, OpsKomariResponse } from "./types";

const KOMARI_CACHE_TTL_MS = 15_000;
const KOMARI_TIMEOUT_MS = 5_000;
const KOMARI_FUTURE_SKEW_MS = 30_000;
const KOMARI_ONLINE_WINDOW_MS = 300_000;

const komariCache = new SingleflightSwrCache<string, OpsKomariResponse>({
  ttlMs: KOMARI_CACHE_TTL_MS,
  swr: false,
  maxEntries: 8,
});
const fetchIds = new WeakMap<object, number>();
let nextFetchId = 1;
function fetchIdentity(fn: typeof fetch): string {
  if (fn === fetch) return "global";
  const key = fn as unknown as object;
  let id = fetchIds.get(key);
  if (!id) {
    id = nextFetchId++;
    fetchIds.set(key, id);
  }
  return String(id);
}

export function clearKomariProbeCache(): void {
  komariCache.clear();
}

function finiteNum(val: unknown): number | null {
  const parsed = typeof val === "number" ? val : typeof val === "string" && val.trim() ? Number(val) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function optIso(val: unknown): string | null {
  const ms = timestampMs(val);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function timestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && Math.abs(val) <= 8.64e15) return val < 100_000_000_000 ? val * 1000 : val;
  if (typeof val !== "string" || !val.trim()) return Number.NaN;
  if (/^\d{10,13}$/.test(val)) {
    const numeric = Number(val);
    return numeric < 100_000_000_000 ? numeric * 1000 : numeric;
  }
  return Date.parse(val);
}

function cleanStr(val: unknown, token?: string): string {
  const s = String(val ?? "");
  return redactSecrets(token ? s.replaceAll(token, "[REDACTED]") : s);
}

function resolveKomariConfig(dataDir: string): {
  url: string | null;
  headers: Record<string, string>;
  token?: string;
} {
  const settings = loadRuntimeSettings(dataDir);
  const komariCfg = settings.ops?.remoteServices?.komari;
  const rawUrl =
    process.env.SYN_KOMARI_URL?.trim() ||
    komariCfg?.url?.trim() ||
    settings.ops?.komariUrl?.trim() ||
    "";
  const envName = komariCfg?.apiKeyEnv?.trim();
  const envToken =
    (envName && /^[A-Z0-9_]+$/.test(envName) ? process.env[envName]?.trim() : undefined) ||
    process.env.SYN_KOMARI_TOKEN?.trim();

  const headers: Record<string, string> = { accept: "application/json" };
  if (komariCfg?.headers) {
    for (const [k, v] of Object.entries(komariCfg.headers)) {
      if (k && v) headers[k] = v;
    }
  }
  if (envToken && !headers.authorization && !headers.Authorization) {
    headers.authorization = `Bearer ${envToken}`;
  }
  return {
    url: rawUrl ? rawUrl.replace(/\/$/, "") : null,
    headers,
    token: envToken,
  };
}
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function sampleTime(r: Record<string, unknown>) {
  return timestampMs(r.updated_at ?? r.updatedAt ?? r.time ?? r.timestamp);
}

/** Read-only Komari VPS probe snapshot with bounded timeout & 15s cache. */
export async function getKomariProbe(opts: {
  dataDir: string;
  refresh?: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  komariUrl?: string;
}): Promise<OpsKomariResponse> {
  const timeoutMs = opts.timeoutMs ?? KOMARI_TIMEOUT_MS;

  const compute = async (): Promise<OpsKomariResponse> => {
    const nowDate = opts.now?.() ?? new Date();
    const nowIso = nowDate.toISOString();
    const cfg = opts.komariUrl === undefined
      ? resolveKomariConfig(opts.dataDir)
      : { url: opts.komariUrl.trim().replace(/\/$/, ""), headers: { accept: "application/json" }, token: undefined };
    if (!cfg.url) {
      return {
        configured: false,
        reachable: false,
        url: null,
        nodes: [],
        updatedAt: nowIso,
      };
    }

    const fetchFn = opts.fetch ?? fetch;
    const requestJson = async (endpoint: string) => {
      assertSafeTarget(endpoint);
      const parsed = new URL(endpoint);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error("仅支持 HTTP/HTTPS 地址");
      const resp = await fetchFn(parsed.href, {
        method: "GET",
        headers: cfg.headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    };

    try {
      const rawNodes = await requestJson(`${cfg.url}/api/nodes`);
      const nodesPayload = asRecord(rawNodes);
      const nodesData = nodesPayload?.data ?? rawNodes;
      const nodesObj = asRecord(nodesData);
      const list: unknown[] | null = Array.isArray(nodesData)
        ? nodesData
        : Array.isArray(nodesObj?.nodes)
          ? nodesObj.nodes
          : Array.isArray(nodesObj?.items)
            ? nodesObj.items
            : null;
      if (!list) throw new Error("Komari 节点清单格式异常");

      const validNodes: Array<{ nodeObj: Record<string, unknown>; uuid: string }> = [];
      for (const n of list) {
        if (!n || typeof n !== "object") continue;
        const nodeObj = n as Record<string, unknown>;
        const uuid =
          typeof nodeObj.uuid === "string" && /^[\w-]+$/.test(nodeObj.uuid)
            ? nodeObj.uuid
            : typeof nodeObj.id === "string" && /^[\w-]+$/.test(nodeObj.id)
              ? nodeObj.id
              : null;
        if (uuid) validNodes.push({ nodeObj, uuid });
      }

      const nodes: OpsKomariNodeItem[] = await Promise.all(
        validNodes.map(async ({ nodeObj, uuid }) => {
          let recent: Record<string, unknown> = {};
          let metricError: string | undefined;
          try {
            const payload = await requestJson(cfg.url + "/api/recent/" + encodeURIComponent(uuid));
            const data = payload?.data ?? payload;
            const records = data?.records ?? data;
            for (const value of Array.isArray(records) ? records : [records]) {
              const rec = asRecord(value);
              if (rec && (!Number.isFinite(sampleTime(recent)) || sampleTime(rec) >= sampleTime(recent))) recent = rec;
            }
          } catch (err) {
            metricError = cleanStr(err instanceof Error ? err.message : String(err), cfg.token);
          }

          const metricStamp = sampleTime(recent);
          const age = (opts.now?.().getTime() ?? Date.now()) - metricStamp;
          const online =
            typeof nodeObj.online === "boolean"
              ? nodeObj.online
              : Number.isFinite(age) && age >= -KOMARI_FUTURE_SKEW_MS
                ? age <= KOMARI_ONLINE_WINDOW_MS
                : null;

          const cpuNested = recent.cpu && typeof recent.cpu === "object" ? (recent.cpu as Record<string, unknown>) : undefined;
          const ramNested = recent.ram && typeof recent.ram === "object" ? (recent.ram as Record<string, unknown>) : undefined;
          const memNested = recent.mem && typeof recent.mem === "object" ? (recent.mem as Record<string, unknown>) : undefined;
          const memoryNested = asRecord(recent.memory);
          const netNested =
            recent.network && typeof recent.network === "object" ? (recent.network as Record<string, unknown>) : undefined;

          const trafficNested = asRecord(recent.traffic);
          const upTotal = finiteNum(recent.totalUp ?? recent.total_up ?? netNested?.totalUp ?? netNested?.total_up ?? recent.net_total_up);
          const downTotal = finiteNum(recent.totalDown ?? recent.total_down ?? netNested?.totalDown ?? netNested?.total_down ?? recent.net_total_down);
          const trafficUsedBytes = finiteNum(recent.trafficUsedBytes ?? recent.traffic_used_bytes ?? recent.traffic_used ?? trafficNested?.used ?? recent.traffic ?? recent.total_traffic) ?? (upTotal !== null && downTotal !== null ? upTotal + downTotal : null);
          const diskNested = recent.disk && typeof recent.disk === "object" ? (recent.disk as Record<string, unknown>) : undefined;
          const diskUsedBytes = finiteNum(recent.diskUsedBytes ?? recent.disk_used_bytes ?? recent.disk_used ?? diskNested?.used ?? recent.disk);
          const diskTotalBytes = finiteNum(nodeObj.disk_total ?? nodeObj.disk_total_bytes ?? recent.disk_total ?? recent.disk_total_bytes ?? diskNested?.total);
          const period = asRecord(recent.trafficPeriod ?? recent.traffic_period ?? recent.traffic_cycle ?? recent.period);
          const failureReason = cleanStr(recent.error ?? recent.failureReason ?? recent.failure_reason ?? metricError ?? "", cfg.token) || undefined;
          const target = recent.probe_target ?? recent.ping_target ?? recent.latency_target;
          const probePath = typeof target === "string" && target.trim() ? cleanStr(target.trim(), cfg.token) : null;
          const probeLatencyMs = probePath && Number.isFinite(metricStamp)
            ? finiteNum(recent.probeLatencyMs ?? recent.probe_latency_ms ?? recent.latency_ms ?? recent.ping_ms)
            : null;

          const sampledAt = Number.isFinite(metricStamp) ? new Date(metricStamp).toISOString() : null;
          return {
            id: cleanStr(uuid, cfg.token),
            name: cleanStr(nodeObj.name ?? uuid, cfg.token),
            online,
            cpuPct: finiteNum(cpuNested?.usage ?? recent.cpu_usage ?? recent.cpu_percent ?? recent.cpu ?? recent.cpuPct),
            memUsedBytes: finiteNum(ramNested?.used ?? memNested?.used ?? memoryNested?.used ?? recent.ram ?? recent.mem ?? recent.mem_used),
            memTotalBytes: finiteNum(nodeObj.mem_total ?? nodeObj.memory_total ?? recent.mem_total ?? ramNested?.total ?? memNested?.total ?? memoryNested?.total),
            netInBps: finiteNum(netNested?.down ?? recent.net_in_bps ?? recent.net_in ?? recent.netInBps),
            netOutBps: finiteNum(netNested?.up ?? recent.net_out_bps ?? recent.net_out ?? recent.netOutBps),
            trafficUsedBytes,
            trafficLimitBytes: finiteNum(nodeObj.traffic_limit ?? recent.traffic_limit),
            uptimeSec: finiteNum(recent.uptime ?? nodeObj.uptime),
            updatedAt: sampledAt ?? optIso(nodeObj.updated_at),
            sampledAt,
            diskUsedBytes,
            diskTotalBytes,
            trafficPeriodStart: optIso(period?.start ?? period?.startsAt ?? recent.trafficPeriodStart ?? recent.traffic_period_start ?? recent.traffic_cycle_start),
            trafficPeriodEnd: optIso(period?.end ?? period?.endsAt ?? recent.trafficPeriodEnd ?? recent.traffic_period_end ?? recent.traffic_cycle_end),
            failureReason,
            probeLatencyMs,
            probePath,
          };
        }),
      );

      return {
        configured: true,
        reachable: true,
        url: cleanStr(cfg.url, cfg.token),
        nodes,
        updatedAt: (opts.now?.() ?? new Date()).toISOString(),
      };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        url: cleanStr(cfg.url, cfg.token),
        nodes: [],
        updatedAt: nowIso,
        error: cleanStr(err instanceof Error ? err.message : String(err), cfg.token),
      };
    }
  };

  let stamp = opts.komariUrl !== undefined ? "settings-skipped" : "missing";
  if (opts.komariUrl === undefined) try {
    const st = fs.statSync(path.join(opts.dataDir, "settings.json"), { throwIfNoEntry: false });
    stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch (err) {
    void err;
  }
  const fetchFn = opts.fetch ?? fetch;
  const cacheKey = `${path.resolve(opts.dataDir || ".")}\0${stamp}\0${opts.komariUrl?.trim().replace(/\/$/, "") || "settings"}\0${fetchIdentity(fetchFn)}`;
  return komariCache.getOrLoad(cacheKey, compute, { force: Boolean(opts.refresh) });
}
