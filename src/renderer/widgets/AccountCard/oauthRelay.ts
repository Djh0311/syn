import { resolveOAuthLoopbackPolicy } from "../../../shared/oauthProviderPolicy";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { getNodeActiveOrigin } from "../../store/nodeConnectionStore";
import * as api from "../../store/workbenchStore";
import { safeLoginUrl } from "../../store/gatewayLoginUrl";

export type OAuthRelayDesktopApi = {
  openExternal?: (url: string) => Promise<void>;
  oauthRelayStart?: (opts: {
    kind: "account" | "mcp";
    provider?: string;
    callbackPath?: string;
    hostLabel?: "127.0.0.1" | "localhost";
    preferredPort?: number;
    strictPort?: boolean;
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
};

export function getDesktopRelayApi(): OAuthRelayDesktopApi | undefined {
  return typeof window !== "undefined" ? (window.synDesktop as OAuthRelayDesktopApi | undefined) : undefined;
}

export async function startAccountLoginWithRelay(params: {
  nodeId: string;
  nodeConfig?: { isLocal?: boolean; baseUrl?: string; token?: string };
  opts: { agent: string; email?: string; host?: string };
  onError: (msg: string) => void;
  onLoginError: (msg: string) => void;
  onRelayCompleted: () => void;
}) {
  const { nodeId, nodeConfig, opts, onError, onLoginError, onRelayCompleted } = params;
  const remote = api.governanceClient(nodeId);
  const desktop = getDesktopRelayApi();
  const isRemoteNode = Boolean(nodeConfig && nodeConfig.isLocal === false);
  const brand = normalizeBrandId(opts.agent);
  const isRelayProvider = brand === "agy" || brand === "codex" || opts.agent.toLowerCase() === "antigravity";
  const canUseRelay = Boolean(
    isRemoteNode &&
      isRelayProvider &&
      desktop?.oauthRelayStart &&
      desktop?.oauthRelayBind &&
      desktop?.oauthRelayWait,
  );

  if (!canUseRelay) {
    const result = await remote.gatewayAccountLogin({
      agent: opts.agent,
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.host ? { host: opts.host } : {}),
    });
    api.saveGatewayLoginSession(nodeId, opts.agent, result);
    onLoginError("");
    const targetUrl = safeLoginUrl(result.url);
    if (targetUrl) {
      void desktop?.openExternal?.(targetUrl).catch((err) => onError(api.errorLabel(err)));
    }
    return result;
  }

  const relayProvider = brand === "codex" ? "codex" : "antigravity";
  const policy = resolveOAuthLoopbackPolicy(relayProvider);
  const resolveOrigin = () => getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
  const startedRelay = await desktop!.oauthRelayStart!({
    kind: "account",
    provider: relayProvider,
    callbackPath: policy.callbackPath, hostLabel: policy.hostLabel,
    preferredPort: policy.defaultPort, strictPort: policy.strictPort,
    nodeBaseUrl: resolveOrigin(),
    completePath: "/api/gateway/accounts/login/pending/complete",
    ...(nodeConfig?.token ? { authToken: nodeConfig.token } : {}),
  });

  let result: Awaited<ReturnType<typeof remote.gatewayAccountLogin>>;
  try {
    result = await remote.gatewayAccountLogin({
      agent: opts.agent,
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.host ? { host: opts.host } : {}),
      callbackUrl: startedRelay.callbackUrl,
      relayCallback: true,
    });
    if (result.state !== "running") {
      void desktop?.oauthRelayCancel?.(startedRelay.relayId).catch(() => {});
      api.saveGatewayLoginSession(nodeId, opts.agent, result);
      return result;
    }
    const activeOriginAfterLogin = resolveOrigin();
    await desktop!.oauthRelayBind!({
      relayId: startedRelay.relayId,
      ...(activeOriginAfterLogin ? { nodeBaseUrl: activeOriginAfterLogin } : {}),
      completePath: `/api/gateway/accounts/login/${result.sessionId}/complete`,
      ...(result.callbackState ? { expectedState: result.callbackState } : {}),
      ...(result.relayToken ? { relayToken: result.relayToken } : {}),
    });
  } catch (err) {
    void desktop?.oauthRelayCancel?.(startedRelay.relayId).catch(() => {});
    throw err;
  }

  const { relayId } = startedRelay;
  api.saveGatewayLoginSession(nodeId, opts.agent, { ...result, relayId });
  onLoginError("");
  const targetUrl = safeLoginUrl(result.url);
  if (targetUrl) {
    void desktop?.openExternal?.(targetUrl).catch((err) => onError(api.errorLabel(err)));
  }
  void desktop!.oauthRelayWait!(relayId).then(
    (res) => {
      const error = res.ok || res.status === 499 ? undefined : res.error || "跨机授权回调未完成";
      if (!api.finishGatewayLoginRelay(nodeId, relayId, error) || !res.ok) return;
      onRelayCompleted();
      toast.success("跨机账号登录已完成");
    },
    (err) => api.finishGatewayLoginRelay(nodeId, relayId, api.errorLabel(err)),
  );
  return result;
}
