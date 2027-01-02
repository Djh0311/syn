import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { redactSecrets } from "../../shared/redaction";
import { loadRuntimeSettings } from "../config";
import { resolveUserEnvConfig } from "../userEnvConfig";
import { execCommandDetailed, isIsolatedTestRuntime, type DetailedRunner, type Runner } from "./io";
import { assertSafeTarget } from "./opsSanitizeGuard";
import { inspectG4InstancesPayload, isSafeCloudCliPath, parseExplicitUnmanagedCount, parseG4DescribePayload, parseG4LeaseList, resolveG4CallBin, resolveInstaboxBin } from "./cloudComputeAdapters";
import { listCloudTasks } from "./cloudTaskLedger";
import type { OpsComputePool, OpsComputeStatusResponse } from "./types";

const COMPUTE_CACHE_TTL_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;

const computeStatusCache = new SingleflightSwrCache<string, OpsComputeStatusResponse>({
  ttlMs: COMPUTE_CACHE_TTL_MS,
  swr: false,
  maxEntries: 8,
});

export function clearComputeStatusCache(): void {
  computeStatusCache.clear();
}

function finiteNum(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function optStr(val: unknown): string | null {
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function tryJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    void err;
    return undefined;
  }
}

function resolveExecutableCandidate(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!candidate.includes("/") && !candidate.includes("\\")) continue;
    try {
      const st = fs.statSync(candidate, { throwIfNoEntry: false });
      if (st && st.isFile()) return candidate;
    } catch (err) {
      void err;
    }
  }
  return null;
}

function isSafeCliCommand(cmd: string): boolean {
  return isSafeCloudCliPath(cmd);
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; data: unknown; text: string; wwwAuth: string }> {
  assertSafeTarget(url);
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Error("仅支持 HTTP/HTTPS 端点");
  }
  const resp = await fetchFn(parsed.href, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  return {
    ok: resp.ok,
    status: resp.status,
    data: tryJson(text),
    text,
    wwwAuth: resp.headers?.get?.("www-authenticate") ?? "",
  };
}

function latestTimestamp(values: ReadonlyArray<string | null | undefined>): string | null {
  let best: { ms: number; iso: string } | undefined;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && (!best || ms > best.ms)) best = { ms, iso: v };
  }
  return best?.iso ?? null;
}

function extractLastCompletedByPool(events: unknown): Map<string, string> {
  const byPool = new Map<string, string>();
  if (!Array.isArray(events)) return byPool;
  for (const raw of events) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ev = raw as Record<string, unknown>;
    const kind = optStr(ev.kind ?? ev.type)?.toLowerCase();
    if (kind !== "completed" && kind !== "job_completed") continue;
    const pool = optStr(ev.pool ?? ev.poolId ?? ev.pool_id);
    const time = optStr(ev.time ?? ev.timestamp ?? ev.completed_at ?? ev.completedAt);
    if (!pool || !time) continue;
    const prev = byPool.get(pool);
    const latest = latestTimestamp([prev, time]);
    if (latest) byPool.set(pool, latest);
  }
  return byPool;
}

function normalizeG4Pool(
  raw: unknown,
  idx: number,
  fallbackKey?: string,
  lastCompletedByPool?: ReadonlyMap<string, string>,
): OpsComputePool | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = optStr(r.id) ?? optStr(r.pool) ?? optStr(r.name) ?? optStr(fallbackKey) ?? `pool-${idx}`;
  const name = optStr(r.name) ?? optStr(r.pool) ?? optStr(fallbackKey) ?? id;
  const activeJobs =
    finiteNum(r.activeJobs ?? r.active_jobs ?? r.running) ??
    (r.running && typeof r.running === "object" && !Array.isArray(r.running)
      ? Object.keys(r.running as Record<string, unknown>).length
      : Array.isArray(r.running)
        ? r.running.length
        : null);
  const queuedJobs =
    finiteNum(r.queuedJobs ?? r.queued_jobs ?? r.queue_length ?? r.queueLength ?? r.queued) ??
    (Array.isArray(r.queued) ? r.queued.length : null);
  const leases = parseG4LeaseList(r.leases ?? r.lease);
  const held = typeof r.held === "boolean" ? r.held : leases && leases.length > 0 ? true : undefined;
  const workerLastActive = Array.isArray(r.workers)
    ? latestTimestamp(
        r.workers.map((w) =>
          w && typeof w === "object" && !Array.isArray(w)
            ? optStr((w as Record<string, unknown>).last_active_at ?? (w as Record<string, unknown>).lastActiveAt)
            : null,
        ),
      )
    : null;
  const lastActiveAt = latestTimestamp([optStr(r.lastActiveAt ?? r.last_active_at), workerLastActive]);
  const lastCompletedAt =
    optStr(r.lastCompletedAt ?? r.last_completed_at) ??
    lastCompletedByPool?.get(id) ??
    lastCompletedByPool?.get(name) ??
    null;
  return {
    id,
    name,
    gpuType: optStr(r.gpuType) ?? optStr(r.gpu_type) ?? optStr(r.gpu),
    status: optStr(r.status) ?? optStr(r.state) ?? "unknown",
    count: finiteNum(
      r.count ?? r.gpus ?? r.gpuCount ?? r.active_workers ?? r.activeWorkers ?? r.max_workers ?? r.maxWorkers,
    ),
    vramTotalGb: finiteNum(r.vramTotalGb ?? r.vram_total_gb),
    vramUsedGb: finiteNum(r.vramUsedGb ?? r.vram_used_gb),
    activeJobs,
    concurrencyLimit: finiteNum(r.concurrency_limit ?? r.concurrencyLimit),
    queuedJobs,
    ...(held !== undefined ? { held } : {}),
    ...(leases !== undefined ? { leases } : {}),
    ...(lastCompletedAt ? { lastCompletedAt } : {}),
    ...(lastActiveAt ? { lastActiveAt } : {}),
  };
}

function extractRawPools(source: unknown): Array<{ raw: unknown; key?: string }> {
  if (Array.isArray(source)) return source.map((raw) => ({ raw }));
  if (source && typeof source === "object") {
    return Object.entries(source as Record<string, unknown>).map(([key, raw]) => ({ raw, key }));
  }
  return [];
}

function parseG4Payload(
  data: unknown,
  nowIso: string,
  reachable: boolean,
  error?: string,
): OpsComputeStatusResponse["g4"] {
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const nested = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
    ? (rec.data as Record<string, unknown>)
    : rec;
  const poolSource =
    nested.pools !== undefined
      ? nested.pools
      : nested.gpus !== undefined
        ? nested.gpus
        : rec.pools;
  const lastCompletedByPool = extractLastCompletedByPool(nested.events ?? rec.events);
  const pools = extractRawPools(poolSource)
    .map(({ raw, key }, idx) => normalizeG4Pool(raw, idx, key, lastCompletedByPool))
    .filter((p): p is OpsComputePool => p !== null);
  const balance = finiteNum(nested.balance ?? nested.credit ?? rec.balance);
  const described = parseG4DescribePayload(data);
  const accountsRaw = Array.isArray(nested.accounts) ? nested.accounts : Array.isArray(rec.accounts) ? rec.accounts : [];
  const accounts = accountsRaw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item))).map((item) => {
    const allowed = item.allowedGpus ?? item.allowed_gpus;
    return {
      id: optStr(item.id ?? item.accountId ?? item.account_id) ?? "unknown",
      status: optStr(item.status ?? item.state) ?? "unknown",
      balance: finiteNum(item.balance ?? item.credit),
      currency: optStr(item.currency),
      allowedGpus: Array.isArray(allowed) ? allowed.filter((gpu): gpu is string => typeof gpu === "string") : undefined,
      maxConcurrent: finiteNum(item.max_concurrent ?? item.maxConcurrent),
      activeGpus: finiteNum(item.activeGpus ?? item.active_gpus ?? item.active_instances),
      detail: optStr(item.detail ?? item.message ?? item.last_error ?? item.notes),
    };
  });
  const inspectedInstances = inspectG4InstancesPayload(data);
  const parsedInstances = inspectedInstances.instances as NonNullable<OpsComputeStatusResponse["g4"]["instances"]>;
  const explicitUnmanaged = finiteNum(described.unmanagedCount) ?? 0;
  const derivedUnmanaged = inspectedInstances.unmanagedCount;
  const hasAccounts = accounts.length > 0;
  const hasInstances = parsedInstances.length > 0;
  const finalUnmanaged = Math.max(explicitUnmanaged, derivedUnmanaged);
  return {
    configured: true,
    reachable,
    balance,
    accountRate: finiteNum(
      nested.accountRate ??
        nested.account_rate ??
        nested.rate ??
        nested.hourlyRate ??
        nested.rate_per_hour ??
        rec.accountRate ??
        rec.account_rate,
    ),
    currency: optStr(nested.currency ?? rec.currency),
    pools,
    ...(typeof described.gatewayVersion === "string" ? { gatewayVersion: described.gatewayVersion } : {}),
    ...(hasAccounts ? { accounts } : {}),
    ...(inspectedInstances.valid ? { instances: parsedInstances } : {}),
    ...(hasInstances || finalUnmanaged > 0 ? { unmanagedCount: finalUnmanaged } : {}),
    updatedAt: nowIso,
    ...(error ? { error: redactSecrets(error) } : {}),
  };
}

function mergeAccountsAndInstances(
  status: OpsComputeStatusResponse["g4"],
  accountsData: unknown,
  instancesData: unknown,
): OpsComputeStatusResponse["g4"] {
  const fromAccounts = accountsData !== undefined ? parseG4Payload({ accounts: Array.isArray(accountsData) ? accountsData : (accountsData as Record<string, unknown>)?.accounts }, status.updatedAt, true).accounts : undefined;
  const inspected = instancesData !== undefined ? inspectG4InstancesPayload(instancesData) : undefined;
  const fromInstances = inspected?.valid ? (inspected.instances as NonNullable<OpsComputeStatusResponse["g4"]["instances"]>) : undefined;
  const instances = fromInstances ?? status.instances;
  const rawExplicit = instancesData !== undefined ? parseExplicitUnmanagedCount(instancesData) : null;
  const explicitFromInstances = typeof rawExplicit === "number" ? rawExplicit : 0;
  const derivedFromInstances = inspected?.valid ? inspected.unmanagedCount : 0;
  const statusUnmanaged = status.unmanagedCount ?? 0;
  const mergedUnmanaged = Math.max(statusUnmanaged, explicitFromInstances, derivedFromInstances);
  const hasUnmanaged =
    status.unmanagedCount !== undefined ||
    typeof rawExplicit === "number" ||
    Boolean(inspected?.valid && (fromInstances?.length || derivedFromInstances > 0));
  return {
    ...status,
    ...(fromAccounts?.length ? { accounts: fromAccounts } : {}),
    ...(instances !== undefined ? { instances } : {}),
    ...(hasUnmanaged ? { unmanagedCount: mergedUnmanaged } : {}),
  };
}

async function probeG4(opts: {
  dataDir: string;
  nowIso: string;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  fetchFn?: typeof fetch;
  g4BinPaths?: string[];
  timeoutMs: number;
}): Promise<OpsComputeStatusResponse["g4"]> {
  const settings = loadRuntimeSettings(opts.dataDir);
  const envCfg = resolveUserEnvConfig(opts.dataDir).ops.remoteServices.g4;
  const rawG4 = settings.ops?.remoteServices?.g4;
  const statusUrl = rawG4?.statusUrl?.trim() || rawG4?.healthUrl?.trim() || envCfg?.healthUrl?.trim() || "";
  const configuredCli = rawG4?.cliCommand?.trim();
  const hasExplicitConfig = Boolean(statusUrl || configuredCli || rawG4?.machine?.trim() || envCfg?.machine?.trim());

  const binCandidates =
    opts.g4BinPaths ??
    (configuredCli && isSafeCliCommand(configuredCli)
      ? [configuredCli]
      : isIsolatedTestRuntime()
        ? []
        : [path.join(os.homedir(), ".local/bin/g4-call"), "/usr/local/bin/g4-call"]);
  const existingBin = resolveExecutableCandidate(binCandidates);
  const hasMockRunner = Boolean(opts.runner || opts.detailedRunner);
  const cliTarget =
    existingBin ??
    (configuredCli && isSafeCliCommand(configuredCli) ? configuredCli : null) ??
    (hasExplicitConfig && hasMockRunner ? "g4-call" : null);

  if (!hasExplicitConfig && !existingBin) {
    return {
      configured: false,
      reachable: false,
      balance: null,
      accountRate: null,
      currency: null,
      pools: [],
      updatedAt: opts.nowIso,
    };
  }

  if (cliTarget && (existingBin || configuredCli || hasMockRunner)) {
    const res = await execCommandDetailed(cliTarget, ["status"], {
      runner: opts.runner,
      detailedRunner: opts.detailedRunner,
      timeoutMs: opts.timeoutMs,
    });
    if (!res.enoent) {
      const enrichStatus = async (base: OpsComputeStatusResponse["g4"]) => {
        const [acctRes, instRes] = await Promise.all([
          execCommandDetailed(cliTarget, ["accounts"], {
            runner: opts.runner,
            detailedRunner: opts.detailedRunner,
            timeoutMs: opts.timeoutMs,
          }),
          execCommandDetailed(cliTarget, ["instances"], {
            runner: opts.runner,
            detailedRunner: opts.detailedRunner,
            timeoutMs: opts.timeoutMs,
          }),
        ]);
        const acctData = acctRes.ok ? tryJson(acctRes.stdout) : undefined;
        const instData = instRes.ok ? tryJson(instRes.stdout) : undefined;
        return mergeAccountsAndInstances(base, acctData, instData);
      };
      const parsed = tryJson(res.stdout);
      if (res.ok && parsed !== undefined) {
        return enrichStatus(parseG4Payload(parsed, opts.nowIso, true));
      }
      if (res.ok && parsed === undefined) {
        const retry = await execCommandDetailed(cliTarget, ["status", "--json"], {
          runner: opts.runner,
          detailedRunner: opts.detailedRunner,
          timeoutMs: opts.timeoutMs,
        });
        if (!retry.enoent) {
          const retryParsed = tryJson(retry.stdout);
          if (retry.ok && retryParsed !== undefined) {
            return enrichStatus(parseG4Payload(retryParsed, opts.nowIso, true));
          }
        }
      }
      if (!statusUrl) {
        const errText = res.stderr.trim() || res.stdout.trim() || `g4 CLI 退出码 ${res.code}`;
        return parseG4Payload(parsed, opts.nowIso, false, errText);
      }
    }
  }

  if (statusUrl) {
    try {
      const resp = await fetchJsonWithTimeout(statusUrl, opts.fetchFn ?? fetch, opts.timeoutMs);
      if (resp.ok || (resp.status === 401 && /gpu-gateway/i.test(resp.wwwAuth))) {
        return parseG4Payload(resp.data, opts.nowIso, true);
      }
      return parseG4Payload(resp.data, opts.nowIso, false, `HTTP ${resp.status}`);
    } catch (err) {
      return parseG4Payload(
        undefined,
        opts.nowIso,
        false,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return {
    configured: true,
    reachable: false,
    balance: null,
    accountRate: null,
    currency: null,
    pools: [],
    updatedAt: opts.nowIso,
    error: "已配置 G4，但未找到可用的状态端点或命令行工具",
  };
}

async function probeListProvider<TItem>(opts: {
  cfg?: { machine?: string; statusUrl?: string; cliCommand?: string };
  nowIso: string;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  fetchFn?: typeof fetch;
  timeoutMs: number;
  binPaths?: readonly string[];
  cliArgs?: readonly string[];
  extractItems: (data: unknown) => TItem[];
  extractTextItems?: (rawStdout: string) => TItem[];
}): Promise<{ configured: boolean; reachable: boolean; items: TItem[]; updatedAt: string; error?: string }> {
  const statusUrl = opts.cfg?.statusUrl?.trim() || "";
  const cliCommand = opts.cfg?.cliCommand?.trim() || "";
  const existingBin = opts.binPaths ? resolveExecutableCandidate(opts.binPaths) : null;
  const hasExplicit = Boolean(statusUrl || cliCommand || opts.cfg?.machine?.trim());
  if (!hasExplicit && !existingBin) {
    return { configured: false, reachable: false, items: [], updatedAt: opts.nowIso };
  }

  if (statusUrl) {
    try {
      const resp = await fetchJsonWithTimeout(statusUrl, opts.fetchFn ?? fetch, opts.timeoutMs);
      if (!resp.ok) {
        return {
          configured: true,
          reachable: false,
          items: [],
          updatedAt: opts.nowIso,
          error: `HTTP ${resp.status}`,
        };
      }
      return {
        configured: true,
        reachable: true,
        items: opts.extractItems(resp.data),
        updatedAt: opts.nowIso,
      };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        items: [],
        updatedAt: opts.nowIso,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  const cliTarget =
    existingBin ?? (cliCommand && isSafeCliCommand(cliCommand) ? cliCommand : null);
  if (cliTarget) {
    const res = await execCommandDetailed(cliTarget, [...(opts.cliArgs ?? ["status", "--json"])], {
      runner: opts.runner,
      detailedRunner: opts.detailedRunner,
      timeoutMs: opts.timeoutMs,
    });
    const parsed = tryJson(res.stdout);
    if (res.ok) {
      return {
        configured: true,
        reachable: true,
        items:
          parsed !== undefined
            ? opts.extractItems(parsed)
            : opts.extractTextItems
              ? opts.extractTextItems(res.stdout)
              : [],
        updatedAt: opts.nowIso,
      };
    }
    return {
      configured: true,
      reachable: false,
      items: [],
      updatedAt: opts.nowIso,
      error: redactSecrets(res.stderr.trim() || res.stdout.trim() || `CLI 退出码 ${res.code}`),
    };
  }

  return {
    configured: true,
    reachable: false,
    items: [],
    updatedAt: opts.nowIso,
    error: "已配置但缺少可用的 statusUrl 或安全的 cliCommand",
  };
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

function parseSimularBoxTextRows(rawStdout: string): OpsComputeStatusResponse["simularBox"]["boxes"] {
  const out: OpsComputeStatusResponse["simularBox"]["boxes"] = [];
  const lines = rawStdout
    .replace(ANSI_ESCAPE_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^[-─━═\s+|]+$/.test(line)) continue;
    if (/^(?:no\s+boxes|none|empty|暂无|没有)/i.test(line)) continue;
    let cols = line
      .split(/\s{2,}|\t+/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (cols.length < 2) {
      const singleSpace = line.split(/\s+/).filter(Boolean);
      if (singleSpace.length >= 2 && singleSpace.length <= 4 && /^[a-z][a-z0-9_-]*$/i.test(singleSpace[1]!)) {
        cols = singleSpace;
      } else {
        continue;
      }
    }
    if (/^(?:name|box|box\s*name|id)$/i.test(cols[0]!) && /^(?:status|state)$/i.test(cols[1]!)) {
      continue;
    }
    const name = cols[0]!;
    const status = cols[1]!;
    const rest = cols.slice(2);
    const id = rest[0] || name;
    const detail = rest.length > 0 ? rest.join(" · ") : null;
    out.push({ id, name, status, detail });
  }
  return out;
}

function normalizeBoxRows(data: unknown): OpsComputeStatusResponse["simularBox"]["boxes"] {
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec.boxes)
      ? rec.boxes
      : Array.isArray(rec.items)
        ? rec.items
        : Array.isArray(rec.data)
          ? rec.data
          : [];
  const out: OpsComputeStatusResponse["simularBox"]["boxes"] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = optStr(r.id) ?? optStr(r.name) ?? `box-${i}`;
    out.push({
      id,
      name: optStr(r.name) ?? id,
      status: optStr(r.status) ?? optStr(r.state) ?? "unknown",
      detail: optStr(r.detail) ?? optStr(r.message),
    });
  }
  return out;
}

function normalizeInstaboxRows(data: unknown): OpsComputeStatusResponse["instabox"]["instances"] {
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec.instances)
      ? rec.instances
      : Array.isArray(rec.items)
        ? rec.items
        : Array.isArray(rec.data)
          ? rec.data
          : [];
  const out: OpsComputeStatusResponse["instabox"]["instances"] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = optStr(r.id) ?? optStr(r.name) ?? `instabox-${i}`;
    out.push({
      id,
      name: optStr(r.name) ?? id,
      status: optStr(r.status) ?? optStr(r.state) ?? "unknown",
      url: optStr(r.url),
      detail: optStr(r.detail) ?? optStr(r.message),
    });
  }
  return out;
}

/** Read-only compute cluster status aggregation (G4, Simular Box, InstaBox) with short TTL cache. */
export async function getComputeStatus(opts: {
  dataDir: string;
  refresh?: boolean;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  fetch?: typeof fetch;
  now?: () => Date;
  g4BinPaths?: string[];
  simularBoxBinPaths?: string[];
  instaboxBinPaths?: string[];
  timeoutMs?: number;
}): Promise<OpsComputeStatusResponse> {
  const hasCustomDeps = Boolean(
    opts.runner ||
      opts.detailedRunner ||
      opts.fetch ||
      opts.now ||
      opts.g4BinPaths ||
      opts.simularBoxBinPaths || opts.instaboxBinPaths,
  );
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;

  const compute = async (): Promise<OpsComputeStatusResponse> => {
    const nowIso = (opts.now?.() ?? new Date()).toISOString();
    const settings = loadRuntimeSettings(opts.dataDir);
    const services = settings.ops?.remoteServices;
    const configuredSimularCli = services?.simularBox?.cliCommand?.trim();
    const simularBinPaths =
      opts.simularBoxBinPaths ??
      (configuredSimularCli && isSafeCliCommand(configuredSimularCli)
        ? [configuredSimularCli]
        : isIsolatedTestRuntime()
          ? []
          : [
              path.join(os.homedir(), ".local/node24/bin/simular-box"),
              path.join(os.homedir(), ".local/bin/simular-box"),
              path.join(os.homedir(), ".local/bin/sbox"),
              "/usr/local/bin/simular-box",
            ]);
    const resolvedG4Bin = resolveG4CallBin(opts.dataDir, opts.g4BinPaths);
    const g4BinPaths = opts.g4BinPaths ?? (resolvedG4Bin ? [resolvedG4Bin] : []);
    const resolvedInstaboxBin = resolveInstaboxBin(opts.dataDir, opts.instaboxBinPaths);
    const instaboxBinPaths = opts.instaboxBinPaths ?? (resolvedInstaboxBin ? [resolvedInstaboxBin] : []);

    const [g4, simular, instabox] = await Promise.all([
      probeG4({
        dataDir: opts.dataDir,
        nowIso,
        runner: opts.runner,
        detailedRunner: opts.detailedRunner,
        fetchFn: opts.fetch,
        g4BinPaths,
        timeoutMs,
      }),
      probeListProvider({
        cfg: services?.simularBox,
        nowIso,
        runner: opts.runner,
        detailedRunner: opts.detailedRunner,
        fetchFn: opts.fetch,
        timeoutMs,
        binPaths: simularBinPaths,
        cliArgs: ["ls"],
        extractItems: normalizeBoxRows,
        extractTextItems: parseSimularBoxTextRows,
      }),
      probeListProvider({
        cfg: services?.instabox,
        nowIso,
        runner: opts.runner,
        detailedRunner: opts.detailedRunner,
        fetchFn: opts.fetch,
        timeoutMs,
        binPaths: instaboxBinPaths,
        cliArgs: ["ls", "--json"],
        extractItems: normalizeInstaboxRows,
      }),
    ]);

    const activeTasks = listCloudTasks(opts.dataDir).filter((task) => task.status === "running" || task.status === "uncertain");
    const activeG4Count = activeTasks.filter((task) => task.provider === "g4_colab").length;
    const countTarget = (provider: "simular_box" | "instabox", id: string, name?: string) =>
      activeTasks.filter((task) => task.provider === provider && (task.target === id || (name && task.target === name))).length;

    const withActive = <T extends { id: string; name?: string }>(provider: "simular_box" | "instabox", item: T) => {
      const n = countTarget(provider, item.id, item.name);
      return n > 0 ? { ...item, activeSynTasks: n } : item;
    };

    return {
      g4: {
        ...g4,
        // The accounts command may supply a multi-account pool after status.
        ...(g4.currency == null && !g4.accounts?.length && g4.balance != null ? { currency: "USD" } : {}),
        ...(activeG4Count > 0 ? { activeSynTasks: activeG4Count } : {}),
      },
      simularBox: {
        configured: simular.configured,
        reachable: simular.reachable,
        boxes: simular.items.map((box) => withActive("simular_box", box)),
        updatedAt: simular.updatedAt,
        ...(simular.error ? { error: simular.error } : {}),
      },
      instabox: {
        configured: instabox.configured,
        reachable: instabox.reachable,
        instances: instabox.items.map((instance) => withActive("instabox", instance)),
        updatedAt: instabox.updatedAt,
        ...(instabox.error ? { error: instabox.error } : {}),
      },
      updatedAt: nowIso,
    };
  };

  if (hasCustomDeps) return compute();

  let stamp = "missing";
  try {
    const st = fs.statSync(path.join(opts.dataDir, "settings.json"), { throwIfNoEntry: false });
    stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch (err) {
    stamp = "stat-error:" + (err instanceof Error ? err.message : "unknown");
  }
  const cacheKey = `${path.resolve(opts.dataDir)}\0${stamp}`;
  return computeStatusCache.getOrLoad(cacheKey, compute, { force: Boolean(opts.refresh) });
}
