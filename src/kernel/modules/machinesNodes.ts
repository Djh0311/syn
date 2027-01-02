import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { getAppVersion } from "../../shared/serviceUnit";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { buildCapabilityCatalog } from "../capabilityCatalog";
import { fetchRemoteNodeCatalog } from "../capabilityCatalogRemote";
import { isReadOnlyMachine, loadKernelNodes, saveJson } from "../config";
import { pullCommittedFromPrimary, resolveDefaultPrimaryWriterMachineId } from "./unifiedConfigRoutes";
import { now } from "../db";
import type { CachedMcpToolSnapshot } from "../gateway/ownGatewayBackend";
import { withModuleFileLock } from "../moduleHost";
import { getPeerBridge } from "../peerBridge";
import * as O from "../ops";
import { isWsl, type OpsMachineId } from "../ops/io";
import { collectAllowedOpsHosts, resolveUserEnvConfig } from "../userEnvConfig";
import { createSkillCatalog } from "../skills/skillCatalog";
import type { KernelContext } from "./context";

/** Create the local and paired remote node configuration and status probing service. */
export function createNodeService(
  dir: string,
  machine: P.MachineDescriptor,
  origin: () => string,
  observer = false,
  getProjects?: () => ReturnType<KernelContext["db"]["projects"]>,
) {
  const readOnly = () => observer || isReadOnlyMachine(dir);
  function nodeConfigs(saved = loadKernelNodes(dir, readOnly())): P.MachineNodeConfig[] {
    const local = saved.find((n) => n.isLocal);
    return [
      {
        nodeId: local?.nodeId ?? "local-" + new URL(origin()).port,
        label: local?.label ?? machine.displayName,
        baseUrl: origin().replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:"),
        isLocal: true,
        token: "",
      },
      ...saved.filter((n) => !n.isLocal),
    ];
  }

  const cacheStorage = createModuleStorage(dir, "machines");
  const cacheFile = cacheStorage.resolve("probe-cache.json");
  const currentVersion = getAppVersion();
  let lastNodeStatus: P.KernelNodeStatus[] = [];
  let needsInitialReprobe = false;
  try {
    const rawRows = z.array(z.unknown()).parse(JSON.parse(fs.readFileSync(cacheFile, "utf8")));
    const rawLocal = rawRows.find(
      (row): row is Record<string, unknown> =>
        Boolean(row && typeof row === "object" && (row as { isLocal?: unknown }).isLocal === true),
    );
    const parsed = rawRows.flatMap((row) => {
      const checked = P.KernelNodeStatus.safeParse(row);
      return checked.success ? [checked.data] : [];
    });
    const localCachedVersion =
      parsed.find((n) => n.isLocal)?.version ?? (typeof rawLocal?.version === "string" ? rawLocal.version : undefined);
    if (rawRows.length > 0 && localCachedVersion !== currentVersion) {
      needsInitialReprobe = true;
      lastNodeStatus = [];
      if (!readOnly()) {
        withModuleFileLock(cacheStorage, "probe-cache.json", () => {
          fs.rmSync(cacheFile, { force: true });
        });
      }
    } else {
      lastNodeStatus = parsed.map((n) => ({ ...n, source: "cached" }));
    }
  } catch {
    /* No valid previous observation. */
  }

  const peerBridge = getPeerBridge(dir);
  let sequence = 0;
  async function nodeStatus(configs: P.MachineNodeConfig[]) {
    const generation = ++sequence;
    const nodes = await Promise.all(
      configs.map(async ({ token, ...node }) => {
        let failureKind: P.KernelNodeStatus["failureKind"] = null;
        let failureDetail: string | null = null;
        let authorized: boolean | null = node.isLocal ? true : null;
        let status: Pick<P.KernelNodeStatus, "online" | "version" | "machineId" | "osKind" | "hostname"> = {
          online: false,
          version: null,
        };
        const prevObservation = lastNodeStatus.find((n) => n.nodeId === node.nodeId);
        const wasBackedOff = !node.isLocal && peerBridge.isInBackoff(node.nodeId);
        let lastProbedAt = prevObservation?.lastProbedAt ?? null;
        try {
          const client = peerBridge.createClient({ ...node, token }, { timeoutMs: 5000, trackBackoff: false });
          lastProbedAt = now();
          const health = await client.health(AbortSignal.timeout(5000));
          if (health.ok) {
            status = {
              online: true,
              version: health.version ?? null,
              machineId: health.machine.machineId,
              osKind: health.machine.osKind,
              hostname: health.machine.hostname,
            };
            if (!node.isLocal && token) {
              await client.checkAuthorization(AbortSignal.timeout(5000));
              authorized = true;
            }
            if (!node.isLocal) {
              const reconnected = wasBackedOff || prevObservation?.online === false || prevObservation === undefined;
              if (wasBackedOff || prevObservation?.online === false) peerBridge.markPeerOnline(node.nodeId);
              else peerBridge.recordSuccess(node.nodeId);
              if (reconnected && !readOnly() && node.baseUrl) {
                const primaryId = resolveDefaultPrimaryWriterMachineId(dir, machine, configs, lastNodeStatus);
                const isThisNodePrimary =
                  primaryId !== machine.machineId &&
                  (primaryId === status.machineId ||
                    primaryId === node.nodeId ||
                    (primaryId === null && status.osKind === "wsl"));
                const targetBase = node.baseUrl.trim().replace(/\/+$/, "");
                if (isThisNodePrimary && targetBase) {
                  void pullCommittedFromPrimary(
                    { dir, ...(getProjects ? { db: { projects: getProjects } } : {}) },
                    { nodeId: node.nodeId, baseUrl: targetBase, ...(token?.trim() ? { token: token.trim() } : {}) },
                  ).catch((pullErr) => {
                    console.warn("[machinesNodes] 主写机重连后拉取统一配置与分发全局规则失败:", node.nodeId, pullErr);
                  });
                }
              }
            }
          } else {
            failureKind = "protocol_error";
            failureDetail = "健康检查失败";
          }
        } catch (error) {
          const e = error as Error & {
            status?: number;
            code?: string;
            cause?: { code?: string; errors?: Array<{ code?: string }> };
          };
          const causeCodes = [
            e.code,
            e.cause?.code,
            ...(e.cause?.errors?.map((sub) => sub.code) ?? []),
          ].filter((c): c is string => Boolean(c));
          const networkCodes = new Set([
            "ECONNREFUSED",
            "ECONNRESET",
            "ETIMEDOUT",
            "ENOTFOUND",
            "EHOSTUNREACH",
            "EAI_AGAIN",
            "ENETUNREACH",
            "EPIPE",
            "UND_ERR_SOCKET",
            "UND_ERR_CONNECT_TIMEOUT",
            "UND_ERR_HEADERS_TIMEOUT",
          ]);
          failureKind =
            e.code === "REDLINE_BLOCKED" ||
            /端口受保护|地址(?:无效|受限|限制)|address[_ -]restricted|non.local|loopback.only|local(?:host)?[ -]only|非本机|仅(?:限|允许)?本机/i.test(
              e.message,
            )
              ? "address_restricted"
              : [401, 403].includes(e.status ?? 0)
                ? "auth_failed"
                : /Timeout|Abort/.test(e.name) ||
                    causeCodes.some((c) => networkCodes.has(c)) ||
                    (e.status === undefined && /fetch failed/i.test(e.message))
                  ? "unreachable"
                  : "protocol_error";
          if (failureKind === "auth_failed" || failureKind === "address_restricted") authorized = false;
          failureDetail = redactSecrets(e.message).slice(0, 300);
          if (!node.isLocal && failureKind === "unreachable") {
            peerBridge.recordFailure(node.nodeId, failureDetail);
          }
        }
        const checkedAt = now();
        return {
          ...node,
          baseUrl: new URL(node.baseUrl).origin,
          ...status,
          reachable: status.online,
          authorized,
          failureKind,
          failureDetail,
          lastProbedAt,
          checkedAt,
          source: "live" as const,
        };
      }),
    );

    const cachedAt = now();
    const persist = generation === sequence && !readOnly();
    if (persist) {
      const observations = nodes.map((n) => ({ ...n, cachedAt }));
      const validated = observations.flatMap((row) => {
        const checked = P.KernelNodeStatus.safeParse(row);
        return checked.success ? [checked.data] : [];
      });
      // Merge subset probes with existing cached node statuses so probing one node never wipes other peers.
      const configuredIds = new Set(nodeConfigs().map((c) => c.nodeId));
      const mergedById = new Map<string, P.KernelNodeStatus>();
      for (const prev of lastNodeStatus) {
        if (configuredIds.has(prev.nodeId)) mergedById.set(prev.nodeId, prev);
      }
      for (const next of validated) {
        mergedById.set(next.nodeId, next);
      }
      const merged = [...mergedById.values()];
      withModuleFileLock(cacheStorage, "probe-cache.json", () => {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
        saveJson(
          cacheFile,
          merged.map((n) => ({ ...n, lastProbedAt: n.lastProbedAt ?? null })),
        );
      });
      lastNodeStatus = merged;
    }
    return {
      localNodeId: configs[0].nodeId,
      source: "live",
      cachedAt: persist ? cachedAt : undefined,
      nodes: nodes.map((n) => ({ ...n, cachedAt: persist ? cachedAt : undefined })),
    };
  }

  return {
    nodeConfigs,
    nodeStatus,
    needsInitialReprobe,
    get cached() {
      return lastNodeStatus;
    },
  };
}

/** Resolve the local OpsMachineId from OS kind or runtime platform. */
export function resolveLocalOpsMachine(osKind?: string): OpsMachineId | undefined {
  if (osKind === "wsl" || isWsl()) return "win-wsl";
  if (osKind === "mac" || process.platform === "darwin") return "mac";
  if (osKind === "win" || process.platform === "win32") return "windows-tasks";
  return undefined;
}

async function withShortTimeout<T>(promise: Promise<T>, timeoutMs = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gateway snapshot timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Aggregate the unified capability catalog across local capabilities, toolbox tools,
 * non-blocking MCP snapshots, remote services, ops actions, and optional paired nodes.
 */
export async function readCapabilityCatalog(
  ctx: KernelContext,
  rawQuery: P.CapabilityCatalogQuery = {},
): Promise<P.CapabilityCatalogResponse> {
  const configs = ctx.nodeConfigs();
  const localNode = configs.find((n) => n.isLocal) ?? configs[0];
  const localNodeId = localNode?.nodeId ?? "local";
  const localMachine = resolveLocalOpsMachine(ctx.machine.osKind) ?? ctx.machine.machineId;
  const cachedById = new Map(ctx.lastNodeStatus.map((n) => [n.nodeId, n]));
  const nodes = configs.map((n) => {
    const cached = cachedById.get(n.nodeId);
    return {
      nodeId: n.nodeId,
      label: n.label,
      isLocal: n.isLocal,
      ...(cached
        ? {
            online: cached.online,
            reachable: cached.reachable,
            ...(cached.machineId ? { machineId: cached.machineId } : {}),
            hostname: cached.hostname ?? (cached.osKind ? resolveLocalOpsMachine(cached.osKind) : undefined),
          }
        : {}),
    };
  });

  const machineReachability: Record<string, { reachable: boolean; reason?: string }> = {};
  try {
    const fleet = O.readFleetDevices({
      kbDir: ctx.memory?.kbDir ?? path.join(ctx.dir, "kb"),
      dataDir: ctx.dir,
    });
    const hasAnyScan = fleet.some((d) => Boolean(d.scanFile));
    if (hasAnyScan) {
      for (const d of fleet) {
        if (d.id === localMachine) {
          machineReachability[d.id] = { reachable: true };
          continue;
        }
        const offlineIssue = d.issues.find((i) => /离线|不可达|超时|ssh.*失败/i.test(i));
        if (offlineIssue) {
          machineReachability[d.id] = {
            reachable: false,
            reason: offlineIssue,
          };
        } else if (d.scanFile && d.freshness !== "missing") {
          machineReachability[d.id] = { reachable: true };
        } else {
          machineReachability[d.id] = { reachable: false, reason: "尚未成功探测到该主机" };
        }
      }
    }
  } catch {
    /* Non-fatal fleet observation read; nodes reachability still applies below. */
  }

  const userEnv = resolveUserEnvConfig(ctx.dir);
  const configuredMachines = [...collectAllowedOpsHosts(ctx.dir)];

  return buildCapabilityCatalog(
    {
      localNodeId,
      localMachine,
      localMachineId: ctx.machine.machineId,
      dataDir: ctx.dir,
      machineReachability,
      remoteServices: userEnv.ops.remoteServices,
      configuredMachines,
      listCapabilities: () => ctx.capabilities.listCapabilities(),
      listTools: () => ctx.toolbox.list(),
      listGlobalSkills: () => {
        const catalog = createSkillCatalog({
          machineId: ctx.machine.machineId,
          machineName: ctx.machine.displayName || ctx.machine.hostname || ctx.machine.machineId,
          userHome: (ctx.control as { selectorClosureOptions?: { userHome?: string } } | undefined)?.selectorClosureOptions
            ?.userHome,
        });
        return catalog.listSkills().items;
      },
      listProjects: () => ctx.db.projects(),
      listDistilledCapabilities: () => ctx.memory?.listDistilledCapabilities?.() ?? [],
      listMcpConnections: () => (rawQuery.skipExternalMcp ? [] : ctx.mcp.list()),
      listGatewayMcpConnections: async () => {
        if (rawQuery.skipExternalMcp || ctx.gatewayInitError) return [];
        const rows = await withShortTimeout<unknown[]>(ctx.listGatewayConnections());
        return rows.flatMap((row) => {
          const parsed = P.GatewayMcpConnection.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
      },
      listCachedMcpTools: async () => {
        if (rawQuery.skipExternalMcp || ctx.gatewayInitError) return [];
        const gw = ctx.gateway as {
          listCachedMcpTools?: (signal?: AbortSignal) => Promise<CachedMcpToolSnapshot[]>;
          accountGateway?: { listCachedMcpTools?: (signal?: AbortSignal) => Promise<CachedMcpToolSnapshot[]> };
        };
        const signal = AbortSignal.timeout(1500);
        if (typeof gw.listCachedMcpTools === "function") return withShortTimeout(gw.listCachedMcpTools(signal));
        if (typeof gw.accountGateway?.listCachedMcpTools === "function") {
          return withShortTimeout(gw.accountGateway.listCachedMcpTools(signal));
        }
        if (typeof ctx.control?.accountGateway?.listCachedMcpTools === "function") {
          return withShortTimeout(ctx.control.accountGateway.listCachedMcpTools(signal));
        }
        return [];
      },
      nodes,
      fetchRemoteCatalog: async (nodeId, signal) => {
        const target = configs.find((n) => n.nodeId === nodeId && !n.isLocal);
        if (!target) throw new Error(`Unknown remote node: ${nodeId}`);
        const cached = cachedById.get(nodeId);
        const fallbackMachine =
          cached?.hostname ??
          (cached?.osKind ? resolveLocalOpsMachine(cached.osKind) : undefined) ??
          target.label ??
          nodeId;
        return fetchRemoteNodeCatalog({
          nodeId,
          nodeLabel: target.label,
          fallbackMachine,
          localMachineId: ctx.machine.machineId,
          skipExternalMcp: rawQuery.skipExternalMcp,
          client: getPeerBridge(ctx.dir).createClient(target),
          signal,
        });
      },
    },
    rawQuery,
  );
}
