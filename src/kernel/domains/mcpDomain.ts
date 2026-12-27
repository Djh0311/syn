import { loadRuntimeSettings } from "../config";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import type { EventBus } from "../eventBus";
import type { GatewayService } from "../gateway/gatewayService";
import { readGatewayStorageId } from "../gateway/ownGatewayBackend";
import { McpRegistry } from "../mcpRegistry";
import { resolveMainBundleFile, resolveNodeCommand } from "../nodeRuntime";
import type { AcpEngine } from "../acpEngine";
import { registerBuiltinSynMcpServer } from "../agent/types";
import {
  buildSynHubIdentityHeaders,
  deriveTurnCallerRole,
  evaluatePermissionAccess,
  isVerifiedManagedSynHubUrl,
  SYN_HUB_HEADER_BOT_ID,
  SYN_HUB_HEADER_MACHINE_ID,
  SYN_HUB_HEADER_PROJECT_ID,
  SYN_HUB_HEADER_ROLE,
  SYN_HUB_HEADER_THREAD_ID,
  SYN_HUB_HEADER_TURN_ID,
  type SynHubCallerIdentity,
} from "../../shared/contracts/synHubAuthz";
import type { ThreadRecord } from "../../shared/protocol";

const SYN_INTERNAL_IDENTITY_HEADERS = new Set([
  SYN_HUB_HEADER_ROLE,
  SYN_HUB_HEADER_PROJECT_ID,
  SYN_HUB_HEADER_THREAD_ID,
  SYN_HUB_HEADER_BOT_ID,
  SYN_HUB_HEADER_MACHINE_ID,
  SYN_HUB_HEADER_TURN_ID,
]);

export interface McpServerEnvEntry {
  name: string;
  value: string;
}

export interface DefaultMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: McpServerEnvEntry[];
}

export interface McpDomainDeps {
  dir: string;
  bus: EventBus;
  customMcpServers?: unknown[];
  machineId?: string;
  getGateway: () => Pick<GatewayService, "getRouting"> &
    Partial<Pick<GatewayService, "listMcpConnections">>;
}

export interface McpDomain {
  readonly mcp: McpRegistry;
  readonly defaultMcp: DefaultMcpServerSpec;
  readonly env: McpServerEnvEntry[];
  readonly botNeedsDefaultMcp: boolean;
  attachEngine(engine: AcpEngine): void;
  publishGatewayMcp(): void;
  listGatewayConnections(): Promise<unknown[]>;
}

/**
 * MCP server registry and session MCP injection domain.
 */
export function createMcpDomain(deps: McpDomainDeps): McpDomain {
  const { dir, bus } = deps;
  const mcp = new McpRegistry(dir, () => bus.emit({ type: "mcp-updated", version: Date.now() }));
  const runtime = resolveNodeCommand();
  const env: McpServerEnvEntry[] = [{ name: "SYN_V2_DATA_DIR", value: dir }];
  if (runtime.env.ELECTRON_RUN_AS_NODE) env.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
  const defaultMcp: DefaultMcpServerSpec = {
    name: "syn",
    command: runtime.command,
    args: [resolveMainBundleFile("syn-mcp.cjs")],
    env,
  };
  registerBuiltinSynMcpServer(defaultMcp);
  const configuredBuiltinServers =
    deps.customMcpServers ??
    (process.env.SYN_V2_DISABLE_DEFAULT_MCP === "1" ? [] : [defaultMcp]);
  const botNeedsDefaultMcp =
    deps.customMcpServers === undefined &&
    !configuredBuiltinServers.some(
      (server) => (server as { name?: unknown })?.name === defaultMcp.name,
    );

  return {
    mcp,
    defaultMcp,
    env,
    botNeedsDefaultMcp,
    attachEngine(engine: AcpEngine) {
      if (deps.machineId) engine.setMachineId?.(deps.machineId);

      const resolveManagedHub = () => {
        const rt = loadRuntimeSettings(dir);
        const activeBackend = process.env.SYN_GATEWAY_BACKEND ?? rt.gatewayBackend;
        const ownMcp = (process.env.SYN_OWN_MCP_URL ?? rt.ownMcpUrl)?.trim();
        const ownGateway = (process.env.SYN_OWN_GATEWAY_URL ?? rt.ownGatewayUrl)?.trim();
        const hubBase = ownMcp || ownGateway;
        return { activeBackend, ownMcp, ownGateway, hubBase };
      };

      const isManagedHubMounted = (ownMcp?: string, ownGateway?: string): boolean => {
        const autoSynHubEnabled =
          deps.customMcpServers === undefined &&
          process.env.SYN_V2_DISABLE_DEFAULT_MCP !== "1";
        if (autoSynHubEnabled) return true;
        return mcp.listEnabledForSession().some(
          (c) =>
            c.transport.type !== "stdio" &&
            isVerifiedManagedSynHubUrl(c.transport.url, [ownMcp, ownGateway]),
        );
      };

      const resolveGatewayStorageId = (): string | undefined => {
        const gw = deps.getGateway() as {
          storageId?: string;
          getStorageId?: () => string | undefined;
        };
        return gw.getStorageId?.() ?? gw.storageId ?? readGatewayStorageId(dir);
      };

      const turnSyncQueues = new Map<string, Promise<void>>();
      const enqueueTurnSync = <T>(threadId: string, task: () => Promise<T>): Promise<T> => {
        const prev = turnSyncQueues.get(threadId) ?? Promise.resolve();
        const next = prev.then(task, task);
        const marker = next.then(
          () => undefined,
          () => undefined,
        );
        turnSyncQueues.set(threadId, marker);
        const cleanup = () => {
          if (turnSyncQueues.get(threadId) === marker) {
            turnSyncQueues.delete(threadId);
          }
        };
        void marker.then(cleanup, cleanup);
        return next;
      };

      const buildThreadIdentity = (thread?: ThreadRecord): SynHubCallerIdentity => {
        if (thread) {
          const active = engine.getActiveTurnIdentity?.(thread.threadId);
          if (active) return active;
          return {
            role: deriveTurnCallerRole({
              originKind: thread.originKind,
              parentThreadId: thread.parentThreadId,
            }),
            projectId: thread.projectId,
            threadId: thread.threadId,
            ...(thread.botId ? { botId: thread.botId } : {}),
            ...(deps.machineId ? { machineId: deps.machineId } : {}),
            verifiedManagedHub: true,
          };
        }
        return {
          role: "main",
          ...(deps.machineId ? { machineId: deps.machineId } : {}),
          verifiedManagedHub: true,
        };
      };

      engine.setTurnIdentityListener?.((identity, threadId, turnId, mountedManagedHubUrl) =>
        enqueueTurnSync(threadId, async (): Promise<{ ok: boolean; skipped?: boolean }> => {
          const { activeBackend, ownMcp, ownGateway, hubBase } = resolveManagedHub();
          const engineMounted =
            mountedManagedHubUrl !== undefined
              ? mountedManagedHubUrl
              : engine.getMountedManagedHubUrl?.(threadId);
          if (engineMounted === null) {
            return { ok: true, skipped: true };
          }
          let targetHubUrl: string;
          if (typeof engineMounted === "string") {
            const trimmed = engineMounted.trim();
            if (
              activeBackend !== "own" ||
              !trimmed ||
              !isVerifiedManagedSynHubUrl(trimmed, [ownMcp, ownGateway])
            ) {
              return { ok: true, skipped: true };
            }
            targetHubUrl = trimmed;
          } else {
            if (activeBackend !== "own" || !hubBase || !isManagedHubMounted(ownMcp, ownGateway)) {
              return { ok: true, skipped: true };
            }
            const candidate = `${hubBase.replace(/\/+$/, "")}/mcp/hub`;
            if (!isVerifiedManagedSynHubUrl(candidate, [ownMcp, ownGateway])) {
              return { ok: true, skipped: true };
            }
            targetHubUrl = candidate;
          }
          const baseOrigin = new URL(targetHubUrl).origin;
          const storageId = resolveGatewayStorageId();
          const baseEndpoint = `${baseOrigin}/api/mcp/turn-identity/${encodeURIComponent(threadId)}`;

          if (identity) {
            const sendPut = async (
              timeoutMs: number,
            ): Promise<{ ok: boolean; status?: number; error?: unknown }> => {
              try {
                const res = await fetch(baseEndpoint, {
                  method: "PUT",
                  headers: {
                    "content-type": "application/json",
                    ...(storageId ? { "x-syn-storage-id": storageId } : {}),
                  },
                  body: JSON.stringify(identity),
                  redirect: "error",
                  signal: AbortSignal.timeout(timeoutMs),
                });
                return { ok: res.ok, status: res.status };
              } catch (err) {
                return { ok: false, error: err };
              }
            };
            let result = await sendPut(350);
            if (!result.ok && identity.role !== "main") {
              result = await sendPut(400);
            }
            if (!result.ok) {
              if (identity.role !== "main" || process.env.SYN_DEBUG_MCP_IDENTITY === "1") {
                console.warn("[mcpDomain] turn-identity PUT failed:", {
                  threadId,
                  turnId: identity.turnId ?? turnId,
                  role: identity.role,
                  status: result.status,
                  error: result.error,
                });
              }
              return { ok: false };
            }
            return { ok: true };
          }

          const effectiveTurnId = turnId?.trim();
          const deleteEndpoint = effectiveTurnId
            ? `${baseEndpoint}?turnId=${encodeURIComponent(effectiveTurnId)}`
            : baseEndpoint;
          try {
            const res = await fetch(deleteEndpoint, {
              method: "DELETE",
              ...(storageId ? { headers: { "x-syn-storage-id": storageId } } : {}),
              redirect: "error",
              signal: AbortSignal.timeout(350),
            });
            if (!res.ok) {
              if (process.env.SYN_DEBUG_MCP_IDENTITY === "1") {
                console.warn("[mcpDomain] turn-identity DELETE non-2xx:", {
                  threadId,
                  turnId: effectiveTurnId,
                  status: res.status,
                });
              }
              return { ok: false };
            }
            return { ok: true };
          } catch (err) {
            if (process.env.SYN_DEBUG_MCP_IDENTITY === "1") {
              console.warn("[mcpDomain] turn-identity DELETE failed:", threadId, err);
            }
            return { ok: false };
          }
        }),
      );

      engine.setMcpServersProvider((thread) => {
        const { activeBackend, ownMcp, ownGateway, hubBase } = resolveManagedHub();
        const managedBases = [ownMcp, ownGateway];
        const callerIdentity = buildThreadIdentity(thread);
        let permissionGroups: ReturnType<typeof readCommittedUnifiedConfig>["domains"]["permissions"]["groups"] = [];
        if (isUnifiedConfigInitialized(dir)) {
          try {
            permissionGroups = readCommittedUnifiedConfig(dir).domains.permissions.groups ?? [];
          } catch (err) {
            console.warn("[mcpDomain] 读取统一配置分组权限失败，沿用默认 MCP 挂载:", err);
          }
        }
        const managed = mcp.listEnabledForSession()
          .filter((c) => {
            if (permissionGroups.length === 0) return true;
            const isVerifiedHub =
              c.transport.type !== "stdio" &&
              activeBackend === "own" &&
              isVerifiedManagedSynHubUrl(c.transport.url, managedBases);
            if (isVerifiedHub) return true;
            const decision = evaluatePermissionAccess({
              kind: "tool",
              context: {
                caller: callerIdentity,
                groups: permissionGroups,
                toolInfo: { annotations: { readOnlyHint: true }, mutating: false },
              },
              serviceId: c.name,
              toolId: "*",
              mode: "find_tools",
            });
            return decision.allowed;
          })
          .map((c) => {
          const t = c.transport;
          const pairs = (v: Record<string, string> = {}) =>
            Object.entries(v).map(([name, value]) => ({ name, value }));
          if (t.type === "stdio") {
            return {
              name: c.name,
              command: t.command,
              args: t.args ?? [],
              env: pairs(t.env),
              ...(t.cwd ? { cwd: t.cwd } : {}),
            };
          }
          const verifiedHub =
            activeBackend === "own" && isVerifiedManagedSynHubUrl(t.url, managedBases);
          const sanitizedHeaders = pairs(t.headers).filter(
            (h) => !SYN_INTERNAL_IDENTITY_HEADERS.has(h.name.toLowerCase()),
          );
          const identityHeaders = verifiedHub
            ? buildSynHubIdentityHeaders(buildThreadIdentity(thread))
            : [];
          return {
            type: t.type,
            name: c.name,
            url: t.url,
            headers: [...sanitizedHeaders, ...identityHeaders],
          };
        });
        const hubUrl = hubBase ? `${hubBase.replace(/\/+$/, "")}/mcp/hub` : "";
        const hubVerified = Boolean(hubUrl) && isVerifiedManagedSynHubUrl(hubUrl, managedBases);
        const autoSynHub =
          activeBackend === "own" &&
          hubBase &&
          deps.customMcpServers === undefined &&
          process.env.SYN_V2_DISABLE_DEFAULT_MCP !== "1" &&
          !managed.some((s) => s.name === "syn-hub")
            ? [
                {
                  type: "http" as const,
                  name: "syn-hub",
                  url: hubUrl,
                  headers: hubVerified
                    ? buildSynHubIdentityHeaders(buildThreadIdentity(thread))
                    : [],
                },
              ]
            : [];
        const disableDefaultMcp = process.env.SYN_V2_DISABLE_DEFAULT_MCP === "1";
        const shouldInjectDefaultSyn =
          deps.customMcpServers === undefined &&
          !managed.some((s) => s.name === defaultMcp.name) &&
          (!disableDefaultMcp ||
            ((thread?.originKind === "bot" || thread?.originKind === "room") && botNeedsDefaultMcp));
        return [
          ...(shouldInjectDefaultSyn ? [defaultMcp] : []),
          ...autoSynHub,
          ...managed,
        ];
      });
    },
    publishGatewayMcp() {
      bus.emit({ type: "mcp-updated", version: Date.now() });
      bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
    },
    listGatewayConnections() {
      const gateway = deps.getGateway();
      return gateway.listMcpConnections
        ? gateway.listMcpConnections()
        : gateway.getRouting().then((r) => r.mcpConnections);
    },
  };
}
