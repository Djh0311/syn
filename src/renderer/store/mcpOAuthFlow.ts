import { toast } from "sonner";
import { isPublicMcpOAuthUrl } from "../../shared/protocol";
import { invalidateGatewayModules, invalidateModule } from "./resourceStore";
import type { NodeEntry } from "./unifiedInbox";
import * as wb from "./workbenchStore";

interface McpOAuthRelayDesktopApi {
  openExternal?: (url: string) => Promise<void>;
  oauthRelayStart?: (opts: {
    kind: "account" | "mcp";
    provider?: string;
    callbackPath?: string;
    hostLabel?: "127.0.0.1" | "localhost";
    preferredPort?: number;
    nodeBaseUrl?: string;
    completePath?: string;
    authToken?: string;
    expectedState?: string;
    relayToken?: string;
  }) => Promise<{ relayId: string; callbackUrl: string }>;
  oauthRelayBind?: (opts: {
    relayId: string;
    nodeBaseUrl?: string;
    completePath?: string;
    expectedState?: string;
    relayToken?: string;
  }) => Promise<{ ok: true; callbackUrl: string }>;
  oauthRelayWait?: (relayId: string) => Promise<{ ok: boolean; status: number; body?: unknown; error?: string }>;
  oauthRelayCancel?: (relayId: string) => Promise<{ ok: true }>;
}

interface ActiveMcpReloginSession {
  controller: AbortController;
  relayId?: string;
  pollTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
}

const activeSessions = new Map<string, ActiveMcpReloginSession>();

function getDesktopRelayApi(): McpOAuthRelayDesktopApi | undefined {
  return typeof window !== "undefined" ? (window.synDesktop as McpOAuthRelayDesktopApi | undefined) : undefined;
}

function cleanupSession(key: string): void {
  const existing = activeSessions.get(key);
  if (!existing) return;
  activeSessions.delete(key);
  existing.controller.abort();
  if (existing.pollTimer) clearTimeout(existing.pollTimer);
  if (existing.deadlineTimer) clearTimeout(existing.deadlineTimer);
  if (existing.relayId) {
    void getDesktopRelayApi()
      ?.oauthRelayCancel?.(existing.relayId)
      .catch((err) => {
        console.warn("[mcpOAuthFlow] cancel relay failed:", err);
      });
  }
}

export function cancelAllMcpReloginFlows(): void {
  for (const key of [...activeSessions.keys()]) {
    cleanupSession(key);
  }
}

async function openVerifiedMcpAuthUrl(url: string): Promise<void> {
  if (!url || !isPublicMcpOAuthUrl(url)) {
    throw new wb.WorkbenchInputError("MCP 授权链接未通过安全校验，已拦截跳转");
  }
  const desktop = getDesktopRelayApi();
  if (typeof desktop?.openExternal === "function") {
    await desktop.openExternal(url);
    return;
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export interface StartMcpReloginOptions {
  nodes?: NodeEntry[];
  reload?: () => void | Promise<void>;
  openMcp?: () => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export async function startMcpReloginFlow(
  nodeId: string,
  serviceId: string,
  opts?: StartMcpReloginOptions,
): Promise<{ mode: "local" | "relay"; authUrl: string; expiresAt: number }> {
  const cleanServiceId = serviceId.trim();
  if (!cleanServiceId) {
    throw new wb.WorkbenchInputError("缺少 MCP 服务标识，请前往 MCP 管理处理");
  }

  const key = `${nodeId}::${cleanServiceId}`;
  cleanupSession(key);

  const storeNode = wb.useWorkbench.getState().nodes[nodeId];
  const propNode = opts?.nodes?.find((n) => n.config.nodeId === nodeId);
  const nodeConfig = storeNode?.config ?? propNode?.config;
  const isLocal = nodeConfig?.isLocal ?? true;
  const desktop = getDesktopRelayApi();
  const api = wb.governanceClient(nodeId);

  const notifyAuthorized = async () => {
    invalidateGatewayModules(nodeId);
    invalidateModule("mcp", nodeId);
    wb.useWorkbench.setState((s) => ({
      alertsVersion: s.alertsVersion + 1,
      gatewayRevision: s.gatewayRevision + 1,
    }));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("syn:inbox-sync"));
    }
    if (opts?.reload) {
      await Promise.resolve(opts.reload()).catch((err) => {
        console.warn("[mcpOAuthFlow] reload inbox after oauth failed:", err);
      });
    }
  };

  const controller = new AbortController();
  const sessionEntry: ActiveMcpReloginSession = { controller };
  activeSessions.set(key, sessionEntry);

  try {
    if (!isLocal) {
      if (!desktop?.oauthRelayStart || !desktop?.oauthRelayBind || !desktop?.oauthRelayWait) {
        cleanupSession(key);
        throw new wb.WorkbenchInputError(
          "纯浏览器远程访问不支持直接完成 MCP 网页回调，请在 Syn 桌面端或目标机器上重新授权",
        );
      }
      const activeOrigin = wb.getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
      const relay = await desktop.oauthRelayStart({
        kind: "mcp",
        callbackPath: "/oauth/callback",
        hostLabel: "127.0.0.1",
        ...(activeOrigin ? { nodeBaseUrl: activeOrigin } : {}),
        completePath: "/api/mcp/gateway/oauth-complete",
        ...(nodeConfig?.token ? { authToken: nodeConfig.token } : {}),
      });
      if (controller.signal.aborted) {
        void desktop.oauthRelayCancel?.(relay.relayId).catch((err) => {
          console.warn("[mcpOAuthFlow] cancel aborted relay failed:", err);
        });
        throw new wb.WorkbenchInputError("授权请求已取消");
      }
      sessionEntry.relayId = relay.relayId;
      const started = await api.startMcpOAuth(cleanServiceId, { callbackUrl: relay.callbackUrl }, controller.signal);
      const boundOrigin = wb.getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
      await desktop.oauthRelayBind({
        relayId: relay.relayId,
        ...(boundOrigin ? { nodeBaseUrl: boundOrigin } : {}),
        completePath: "/api/mcp/gateway/oauth-complete",
        ...(started.state ? { expectedState: started.state } : {}),
      });
      await openVerifiedMcpAuthUrl(started.authUrl);

      void desktop.oauthRelayWait(relay.relayId).then(
        async (res) => {
          if (controller.signal.aborted || activeSessions.get(key) !== sessionEntry) return;
          sessionEntry.relayId = undefined;
          cleanupSession(key);
          if (res.ok) {
            await notifyAuthorized();
            toast.success("MCP 服务重新授权成功");
          } else if (res.status !== 499) {
            toast.error("MCP 网页授权未完成：" + (res.error || `HTTP ${res.status}`));
          }
        },
        (err) => {
          if (controller.signal.aborted || activeSessions.get(key) !== sessionEntry) return;
          sessionEntry.relayId = undefined;
          cleanupSession(key);
          toast.error("MCP 网页授权未完成：" + wb.errorLabel(err));
        },
      );

      return { mode: "relay", authUrl: started.authUrl, expiresAt: started.expiresAt };
    }

    const started = await api.startMcpOAuth(cleanServiceId, controller.signal);
    await openVerifiedMcpAuthUrl(started.authUrl);

    if (typeof api.getMcpOAuthStatus === "function") {
      const pollIntervalMs = opts?.pollIntervalMs ?? 2000;
      const maxWaitMs = Math.max(1000, Math.min(opts?.timeoutMs ?? 120_000, started.expiresAt - Date.now()));

      sessionEntry.deadlineTimer = setTimeout(() => {
        if (activeSessions.get(key) !== sessionEntry) return;
        cleanupSession(key);
      }, maxWaitMs);
      (sessionEntry.deadlineTimer as { unref?: () => void }).unref?.();

      const poll = async () => {
        if (controller.signal.aborted || activeSessions.get(key) !== sessionEntry) return;
        try {
          const status = await api.getMcpOAuthStatus(cleanServiceId, controller.signal);
          if (controller.signal.aborted || activeSessions.get(key) !== sessionEntry) return;
          if (status.authorizationFailed) {
            cleanupSession(key);
            toast.error("MCP 网页授权未完成，请重新发起授权");
            return;
          }
          if (status.authenticated && !status.pending) {
            cleanupSession(key);
            await notifyAuthorized();
            toast.success("MCP 服务重新授权成功");
            return;
          }
        } catch (err) {
          console.warn("[mcpOAuthFlow] transient oauth status poll error:", err);
        }
        if (!controller.signal.aborted && activeSessions.get(key) === sessionEntry) {
          sessionEntry.pollTimer = setTimeout(() => {
            void poll();
          }, pollIntervalMs);
          (sessionEntry.pollTimer as { unref?: () => void }).unref?.();
        }
      };

      sessionEntry.pollTimer = setTimeout(() => {
        void poll();
      }, pollIntervalMs);
      (sessionEntry.pollTimer as { unref?: () => void }).unref?.();
    }

    return { mode: "local", authUrl: started.authUrl, expiresAt: started.expiresAt };
  } catch (err) {
    cleanupSession(key);
    throw err;
  }
}
