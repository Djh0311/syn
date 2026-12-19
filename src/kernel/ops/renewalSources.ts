import fs from "node:fs";
import path from "node:path";
import { SingleflightSwrCache } from "../../infra/singleflight";
import type { GatewayQuotasPayload, RenewalsPayload } from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { loadRuntimeSettings } from "../config";
import { docPath as renewalsDocPath, evaluateRenewal, parseRenewalTable } from "../memory/renewals";
import { checkCertDomains, probeDomain as defaultProbeDomain, probeTls as defaultProbeTls } from "./certDomain";
import { getComputeStatus } from "./computeStatus";
import { optionalText, type DetailedRunner, type Runner } from "./io";
import type {
  CertDomainProbeResult,
  LocalMcpSummaryItem,
  OpsRenewalSourceItem,
  OpsRenewalSourcesResponse,
} from "./types";

const RENEWAL_SOURCES_CACHE_TTL_MS = 15_000;
const SOURCE_TIMEOUT_MS = 4_000;

const renewalSourcesCache = new SingleflightSwrCache<string, OpsRenewalSourcesResponse>({
  ttlMs: RENEWAL_SOURCES_CACHE_TTL_MS,
  swr: false,
  maxEntries: 8,
});

export function clearRenewalSourcesCache(): void {
  renewalSourcesCache.clear();
}

function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时（>${timeoutMs}ms）`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function parseAmountNum(raw?: string | null): number | null {
  if (!raw) return null;
  const match = /-?\d+(?:\.\d+)?/.exec(raw.replaceAll(",", ""));
  if (!match) return null;
  const val = Number(match[0]);
  return Number.isFinite(val) ? val : null;
}

/** Read-only live renewal sources aggregator (G4, cert/domain probes, gateway quotas/MCP, manual fallback). */
export async function getRenewalSources(opts: {
  dataDir: string;
  kbDir: string;
  refresh?: boolean;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  fetch?: typeof fetch;
  probeTls?: typeof defaultProbeTls;
  probeDomain?: typeof defaultProbeDomain;
  getQuotas?: () => Promise<GatewayQuotasPayload>;
  listGatewayConnections?: () => Promise<unknown[]>;
  listLocalMcp?: () => LocalMcpSummaryItem[];
  readRenewals?: () => RenewalsPayload | Promise<RenewalsPayload>;
  g4BinPaths?: string[];
  now?: () => Date;
}): Promise<OpsRenewalSourcesResponse> {
  const hasCustomDeps = Boolean(
    opts.runner ||
      opts.detailedRunner ||
      opts.fetch ||
      opts.probeTls ||
      opts.probeDomain ||
      opts.getQuotas ||
      opts.listGatewayConnections ||
      opts.listLocalMcp ||
      opts.readRenewals ||
      opts.g4BinPaths ||
      opts.now,
  );

  const compute = async (): Promise<OpsRenewalSourcesResponse> => {
    const nowDate = opts.now?.() ?? new Date();
    const nowIso = nowDate.toISOString();
    const settings = loadRuntimeSettings(opts.dataDir);
    const items: OpsRenewalSourceItem[] = [];
    const errors: Array<{ source: string; message: string }> = [];

    const renewalsPromise = withBoundedTimeout(
      (async (): Promise<RenewalsPayload | null> => {
        if (opts.readRenewals) return opts.readRenewals();
        const text = optionalText(path.join(opts.kbDir, renewalsDocPath));
        if (text === null) return null;
        const parsed = parseRenewalTable(text, { tolerant: true });
        return {
          items: parsed.rows.map((r) => evaluateRenewal(r, nowDate)),
          warnings: [],
          totalMonthlyCny: 0,
          totalMonthlyUsd: 0,
          exchangeRate: 7.2,
          fxSource: "fallback",
          generatedAt: nowIso,
        } as unknown as RenewalsPayload;
      })(),
      SOURCE_TIMEOUT_MS,
      "台账读取",
    );

    const g4Promise = withBoundedTimeout(
      getComputeStatus({
        dataDir: opts.dataDir,
        refresh: opts.refresh,
        runner: opts.runner,
        detailedRunner: opts.detailedRunner,
        fetch: opts.fetch,
        now: opts.now,
        g4BinPaths: opts.g4BinPaths,
        timeoutMs: SOURCE_TIMEOUT_MS,
      }),
      SOURCE_TIMEOUT_MS,
      "G4 算力状态",
    );

    const certsPromise = withBoundedTimeout(
      (async (): Promise<CertDomainProbeResult[]> => {
        const watched = settings.ops?.watchedDomains ?? [];
        const renewalsPayload = await renewalsPromise.catch(() => null);
        const rows = renewalsPayload?.items ?? [];
        if (!watched.length && !rows.some((r) => r.category === "域名证书")) return [];
        const res = await checkCertDomains(
          {
            domains: watched,
            now: nowDate,
            probeTls: opts.probeTls,
            probeDomain: opts.probeDomain
              ? (d, n) => opts.probeDomain!(d, n, opts.fetch)
              : (d, n) => defaultProbeDomain(d, n, opts.fetch),
          },
          rows,
        );
        return res.results;
      })(),
      SOURCE_TIMEOUT_MS,
      "证书与域名巡检",
    );

    const quotasPromise = opts.getQuotas
      ? withBoundedTimeout(opts.getQuotas(), SOURCE_TIMEOUT_MS, "网关额度状态")
      : Promise.resolve(null);

    const mcpPromise =
      opts.listGatewayConnections || opts.listLocalMcp
        ? withBoundedTimeout(
            (async () => {
              const [gatewayConns, localConns] = await Promise.all([
                opts.listGatewayConnections ? opts.listGatewayConnections() : Promise.resolve([]),
                Promise.resolve(opts.listLocalMcp ? opts.listLocalMcp() : []),
              ]);
              return { gatewayConns, localConns };
            })(),
            SOURCE_TIMEOUT_MS,
            "MCP 连接状态",
          )
        : Promise.resolve(null);

    const [renewalsRes, g4Res, certsRes, quotasRes, mcpRes] = await Promise.allSettled([
      renewalsPromise,
      g4Promise,
      certsPromise,
      quotasPromise,
      mcpPromise,
    ]);

    const coveredKeys = new Set<string>();

    if (g4Res.status === "fulfilled") {
      const g4 = g4Res.value.g4;
      if (g4.configured) {
        coveredKeys.add("g4");
        items.push({
          id: "live:g4",
          key: "g4",
          label: "G4 算力账户",
          sourceKind: "live",
          status: g4.reachable ? "ok" : "degraded",
          balance: g4.balance,
          amount: g4.accountRate,
          currency: g4.currency ?? null,
          summary: g4.reachable
            ? `余额 ${g4.balance !== null ? `${g4.currency ? `${g4.currency} ` : ""}${g4.balance}` : "未知"}${g4.accountRate !== null ? ` · 速率 ${g4.accountRate}/h` : ""}`
            : g4.error ?? "G4 不可达",
          updatedAt: g4.updatedAt,
        });
      }
    } else {
      errors.push({ source: "live", message: redactSecrets(String(g4Res.reason)) });
    }

    if (certsRes.status === "fulfilled") {
      for (const cert of certsRes.value) {
        coveredKeys.add(cert.domain.toLowerCase());
        const tlsDays = cert.tls.daysRemaining;
        const regDays = cert.registration.daysRemaining;
        const minDays = [tlsDays, regDays]
          .filter((d): d is number => typeof d === "number")
          .sort((a, b) => a - b)[0];
        const status =
          cert.error || (cert.tls.error && cert.registration.error)
            ? "error"
            : minDays !== undefined && minDays <= 7
              ? "critical"
              : minDays !== undefined && minDays <= 14
                ? "warn"
                : "ok";
        items.push({
          id: `probe:cert:${cert.domain}`,
          key: cert.domain,
          label: `${cert.domain} 证书/域名`,
          sourceKind: "probe",
          status,
          expiresAt: cert.registration.expiresAt ?? cert.tls.validTo ?? null,
          summary: [
            tlsDays !== null ? `TLS 剩余 ${tlsDays} 天` : cert.tls.error,
            regDays !== null ? `域名剩余 ${regDays} 天` : cert.registration.error,
          ]
            .filter(Boolean)
            .join(" · "),
          updatedAt: nowIso,
        });
      }
    } else {
      errors.push({ source: "probe", message: redactSecrets(String(certsRes.reason)) });
    }

    if (quotasRes.status === "fulfilled" && quotasRes.value) {
      const quotaUpdatedAt = quotasRes.value.at ?? nowIso;
      for (const src of quotasRes.value.sources ?? []) {
        const srcMeta = src as { id: string; label?: string; name?: string };
        const srcLabel = srcMeta.label ?? srcMeta.name ?? src.id;
        const srcKey = String(src.id ?? srcLabel ?? "gateway").toLowerCase();
        coveredKeys.add(srcKey);
        for (let idx = 0; idx < (src.accounts ?? []).length; idx++) {
          const acc = src.accounts[idx] as Record<string, unknown>;
          const accId = String(acc.accountId ?? acc.id ?? acc.email ?? idx);
          const windows = Array.isArray(acc.windows) ? (acc.windows as Array<Record<string, unknown>>) : [];
          const firstReset = windows.find((w) => typeof w.resetsAt === "string")?.resetsAt;
          const resetAt =
            typeof acc.resetAt === "string"
              ? acc.resetAt
              : typeof acc.resetsAt === "string"
                ? acc.resetsAt
                : typeof firstReset === "string"
                  ? firstReset
                  : null;
          const status = typeof acc.state === "string" ? acc.state : typeof acc.status === "string" ? acc.status : "ok";
          const plan = typeof acc.plan === "string" ? acc.plan : typeof acc.tier === "string" ? acc.tier : null;
          const normSrcId = src.id.trim().toLowerCase() === "antigravity" ? "agy" : src.id.trim().toLowerCase();
          items.push({
            id: `gateway:quota:${src.id}:${accId}`,
            key: `${normSrcId}/${accId.toLowerCase()}`,
            label: `${srcLabel} (${accId})`,
            sourceKind: "gateway",
            status,
            resetAt,
            summary: [plan, typeof acc.summary === "string" ? acc.summary : null].filter(Boolean).join(" · ") || null,
            updatedAt: quotaUpdatedAt,
          });
        }
      }
    } else if (quotasRes.status === "rejected") {
      errors.push({ source: "gateway", message: redactSecrets(String(quotasRes.reason)) });
    }

    if (mcpRes.status === "fulfilled" && mcpRes.value) {
      const seenMcp = new Set<string>();
      for (const rawConn of mcpRes.value.gatewayConns ?? []) {
        if (!rawConn || typeof rawConn !== "object") continue;
        const c = rawConn as Record<string, unknown>;
        const id = String(c.id ?? c.serviceId ?? c.name ?? "").trim();
        if (!id || seenMcp.has(id)) continue;
        seenMcp.add(id);
        const status =
          typeof c.authStatus === "string"
            ? c.authStatus
            : typeof c.status === "string"
              ? c.status
              : c.connected === false
                ? "disconnected"
                : "ok";
        items.push({
          id: `gateway:mcp:${id}`,
          key: `mcp:${id}`,
          label: `MCP · ${String(c.name ?? id)}`,
          sourceKind: "gateway",
          status,
          expiresAt: typeof c.expiresAt === "string" ? c.expiresAt : null,
          summary: typeof c.error === "string" && c.error ? redactSecrets(c.error) : null,
          updatedAt: nowIso,
        });
      }
      for (const localConn of mcpRes.value.localConns ?? []) {
        if (seenMcp.has(localConn.name)) continue;
        seenMcp.add(localConn.name);
        const transportLabel =
          typeof localConn.transport === "string"
            ? localConn.transport
            : localConn.transport?.type ?? null;
        items.push({
          id: `gateway:mcp:local:${localConn.name}`,
          key: `mcp:${localConn.name}`,
          label: `MCP · ${localConn.name}`,
          sourceKind: "gateway",
          status: localConn.enabled !== false ? "ok" : "disabled",
          summary: transportLabel,
          updatedAt: nowIso,
        });
      }
    } else if (mcpRes.status === "rejected") {
      errors.push({ source: "gateway_mcp", message: redactSecrets(String(mcpRes.reason)) });
    }

    if (renewalsRes.status === "fulfilled" && renewalsRes.value) {
      for (const row of renewalsRes.value.items ?? []) {
        const normName = row.name.trim().toLowerCase();
        if (coveredKeys.has(normName)) continue;
        items.push({
          id: `manual:${row.id}`,
          key: row.id,
          label: row.name,
          sourceKind: "manual",
          status: row.alertLevel && row.alertLevel !== "none" ? row.alertLevel : "ok",
          amount: parseAmountNum(row.costRaw),
          expiresAt: row.nextDueDate || null,
          summary: [row.category, row.costRaw, row.method].filter(Boolean).join(" · "),
          updatedAt: nowIso,
        });
      }
    } else if (renewalsRes.status === "rejected") {
      errors.push({ source: "manual", message: redactSecrets(String(renewalsRes.reason)) });
    }

    return { items, errors, updatedAt: nowIso };
  };

  if (hasCustomDeps) return compute();

  let stamp = "missing";
  try {
    const st = fs.statSync(path.join(opts.dataDir, "settings.json"), { throwIfNoEntry: false });
    const kbSt = fs.statSync(path.join(opts.kbDir, renewalsDocPath), { throwIfNoEntry: false });
    stamp = `${st ? `${st.ino}:${st.mtimeMs}` : "m"}|${kbSt ? `${kbSt.ino}:${kbSt.mtimeMs}` : "m"}`;
  } catch (err) {
    void err;
  }
  const cacheKey = `${path.resolve(opts.dataDir)}\0${path.resolve(opts.kbDir)}\0${stamp}`;
  return renewalSourcesCache.getOrLoad(cacheKey, compute, { force: Boolean(opts.refresh) });
}
