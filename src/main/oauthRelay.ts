import { randomUUID } from "node:crypto";
import http from "node:http";
import { formatStrictOAuthPortBusyMessage, resolveOAuthLoopbackPolicy } from "../shared/oauthProviderPolicy";
import { redactSecrets } from "../shared/redaction";

export type OAuthRelayKind = "account" | "mcp" | "terminal";

export interface OAuthRelayStartOptions {
  kind: OAuthRelayKind;
  provider?: string;
  callbackPath?: string;
  hostLabel?: "127.0.0.1" | "localhost";
  preferredPort?: number;
  strictPort?: boolean;
  listenPort?: number;
  machineId?: string;
  nodeBaseUrl: string;
  completePath: string;
  authToken?: string;
  expectedState?: string;
  relayToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OAuthRelayStartResult {
  relayId: string;
  callbackUrl: string;
  fallbackPasteOnly?: boolean;
  reason?: string;
}

export interface OAuthRelayBindOptions {
  nodeBaseUrl?: string;
  completePath?: string;
  expectedState?: string;
  relayToken?: string;
  machineId?: string;
}

export interface OAuthRelayResult {
  ok: boolean;
  status: number;
  body?: unknown;
  error?: string;
  callbackDelivered?: boolean;
  completed?: boolean;
  sessionStatus?: string;
}

interface ActiveRelay {
  listenPort?: number;
  provider?: string;
  fixedPort?: boolean;
  relayId: string;
  kind: OAuthRelayKind;
  callbackUrl: string;
  callbackPath: string;
  nodeBaseUrl: string;
  completePath: string;
  authToken?: string;
  expectedState?: string;
  relayToken?: string;
  machineId?: string;
  server: http.Server;
  timer: NodeJS.Timeout;
  fetchImpl: typeof fetch;
  inFlight?: boolean;
  completed?: OAuthRelayResult;
  onCompleteResolvers: Array<(result: OAuthRelayResult) => void>;
}

const DEFAULT_RELAY_TIMEOUT_MS = 10 * 60_000;
const OAUTH_RELAY_COMPLETE_PATH_RE =
  /^\/api\/(?:gateway\/accounts\/login\/[a-z0-9-]+\/complete|accounts\/login\/[a-z0-9-]+\/complete|gateway\/official-login\/[A-Za-z0-9_-]+\/callback|mcp\/gateway\/oauth-complete|mcp\/oauth\/complete|gateway\/mcp\/oauth\/complete)$/i;

export function validateOAuthRelayCompletePath(raw: unknown): string {
  if (typeof raw !== "string" || raw.startsWith("//") || !OAUTH_RELAY_COMPLETE_PATH_RE.test(raw)) {
    throw Error("Invalid OAuth relay complete path");
  }
  return raw;
}

export function validateOAuthRelayTarget(options: {
  nodeBaseUrl: unknown;
  completePath: unknown;
  localOrigin: string;
  configuredNodeUrls?: readonly string[];
}): { nodeOrigin: string; completePath: string } {
  const rawBase =
    typeof options.nodeBaseUrl === "string" && options.nodeBaseUrl.trim()
      ? options.nodeBaseUrl.trim()
      : options.localOrigin;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBase);
  } catch {
    throw Error("Invalid node URL");
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw Error("Invalid node URL");
  }
  const allowedOrigins = new Set<string>([new URL(options.localOrigin).origin]);
  for (const rawNodeUrl of options.configuredNodeUrls ?? []) {
    try {
      const nodeUrl = new URL(rawNodeUrl);
      if (["http:", "https:"].includes(nodeUrl.protocol)) {
        allowedOrigins.add(nodeUrl.origin);
      }
    } catch {
      // ignore malformed node entries
    }
  }
  if (!allowedOrigins.has(parsedUrl.origin)) {
    throw Error("Untrusted node origin for OAuth relay");
  }
  const completePath = validateOAuthRelayCompletePath(
    options.completePath === undefined ? "/api/mcp/oauth/complete" : options.completePath,
  );
  return { nodeOrigin: parsedUrl.origin, completePath };
}

function renderRelayHtml(ok: boolean, detail?: string, mode: "completed" | "forwarded" = "completed"): string {
  const safeDetail = detail ? redactSecrets(detail).replace(/[<>&"']/g, "") : "";
  const title = ok
    ? mode === "forwarded"
      ? "授权回调已转交目标机"
      : "跨机授权回调已完成"
    : "跨机授权回调未完成";
  const body = ok
    ? mode === "forwarded"
      ? "授权回调已安全转交至目标 Syn 节点，正在等待目标机 CLI 完成最终令牌交换，请返回 Syn 查看结果。"
      : "授权码已通过本地主进程安全转交至目标 Syn 节点，可关闭此标签页返回 Syn。"
    : `回调转接失败${safeDetail ? "：" + safeDetail : ""}，请返回 Syn 重试。`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui,sans-serif;padding:32px;max-width:540px;margin:0 auto"><h2>${title}</h2><p>${body}</p></body></html>`;
}

// Different manager instances in this process can own the same provider's previous login.
const listeners = new Map<ActiveRelay, () => Promise<void>>();
let binding = Promise.resolve();

export function createOAuthRelayManager() {
  const relays = new Map<string, ActiveRelay>();
  const completedResults = new Map<string, OAuthRelayResult>();

  function rememberCompleted(relayId: string, result: OAuthRelayResult) {
    completedResults.set(relayId, result);
    if (completedResults.size > 64) {
      const oldestKey = completedResults.keys().next().value;
      if (oldestKey !== undefined) completedResults.delete(oldestKey);
    }
    setTimeout(() => {
      completedResults.delete(relayId);
    }, 5 * 60_000).unref();
  }

  function closeRelayAndWait(relay: ActiveRelay): Promise<void> {
    clearTimeout(relay.timer);
    relays.delete(relay.relayId);
    listeners.delete(relay);
    return new Promise(resolve => {
      const timeout = setTimeout(resolve, 500);
      const done = () => { clearTimeout(timeout); resolve(); };
      try {
        relay.server.close(done);
        relay.server.closeAllConnections?.();
      } catch {
        done();
      }
    });
  }

  function settleRelay(relay: ActiveRelay, result: OAuthRelayResult) {
    // The remote completion may arrive after cancellation or timeout closed the listener.
    if (relay.completed) return;
    relay.completed = result;
    rememberCompleted(relay.relayId, result);
    const resolvers = relay.onCompleteResolvers.splice(0);
    for (const resolve of resolvers) resolve(result);
    return closeRelayAndWait(relay);
  }

  async function startListener(options: OAuthRelayStartOptions): Promise<OAuthRelayStartResult> {
    const safeCompletePath = validateOAuthRelayCompletePath(options.completePath);
    const relayId = randomUUID();
    const normalizedProvider = options.provider?.trim().toLowerCase();
    const policy = resolveOAuthLoopbackPolicy(normalizedProvider);
    const listenPort = options.preferredPort ?? options.listenPort ?? (options.kind === "account" ? policy.defaultPort : 0);
    const strictPort = options.strictPort ?? (options.kind === "account" && policy.strictPort);
    const rawCallbackPath = options.callbackPath ?? (options.kind === "mcp" ? "/oauth/callback" : policy.callbackPath);
    if (!rawCallbackPath.startsWith("/") || /[\s?#]/.test(rawCallbackPath)) {
      throw Error("Invalid OAuth relay callback path");
    }
    const callbackPath = rawCallbackPath;
    const hostLabel = options.hostLabel ?? policy.hostLabel;
    const fetcher = options.fetchImpl ?? fetch;

    const relay: ActiveRelay = {
      relayId,
      kind: options.kind,
      provider: normalizedProvider,
      callbackUrl: "",
      callbackPath,
      nodeBaseUrl: options.nodeBaseUrl,
      completePath: safeCompletePath,
      authToken: options.authToken,
      expectedState: options.expectedState,
      relayToken: options.relayToken,
      machineId: options.machineId?.trim() || undefined,
      server: undefined as unknown as http.Server,
      timer: undefined as unknown as NodeJS.Timeout,
      fetchImpl: fetcher,
      onCompleteResolvers: [],
    };

    const server = http.createServer(async (req, res) => {
      let acquiredFlight = false;
      try {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname !== relay.callbackPath) {
          res.writeHead(404).end("Not found");
          return;
        }
        if (relay.completed) {
          res.writeHead(409, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(relay.completed.ok, relay.completed.error ?? "授权回调已处理"),
          );
          return;
        }
        if (relay.kind === "terminal") {
          if (!relay.relayToken || !relay.machineId) {
            res.writeHead(409, { "content-type": "text/html; charset=utf-8" }).end(
              renderRelayHtml(false, "409 授权会话尚未完成绑定，请稍后重试"),
            );
            return;
          }
          if (relay.inFlight) {
            res.writeHead(409, { "content-type": "text/html; charset=utf-8" }).end(
              renderRelayHtml(false, "409 回调正在处理中，请勿重复提交"),
            );
            return;
          }
          if (relay.expectedState) {
            const state = reqUrl.searchParams.get("state") ?? undefined;
            if (state !== relay.expectedState) {
              res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
                renderRelayHtml(false, "400 State mismatch"),
              );
              return;
            }
          }
          if (reqUrl.search.length <= 1) {
            res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
              renderRelayHtml(false, "缺少 OAuth 回调参数"),
            );
            return;
          }
          relay.inFlight = true;
          acquiredFlight = true;
          const targetUrl = new URL(relay.completePath, relay.nodeBaseUrl);
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (relay.authToken?.trim()) {
            headers.authorization = `Bearer ${relay.authToken.trim()}`;
          }
          const payload = {
            relayToken: relay.relayToken,
            machineId: relay.machineId,
            callbackUrl: `${relay.callbackUrl}${reqUrl.search}`,
          };
          const resp = await relay.fetchImpl(targetUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          });
          const body = await resp.json().catch(() => undefined);
          const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
          const sessionObj =
            rec?.session && typeof rec.session === "object"
              ? (rec.session as Record<string, unknown>)
              : undefined;
          const sessionStatus = typeof sessionObj?.status === "string" ? sessionObj.status : undefined;
          const callbackDelivered =
            typeof rec?.callbackDelivered === "boolean" ? rec.callbackDelivered : resp.ok;
          const completed =
            typeof rec?.completed === "boolean"
              ? rec.completed
              : sessionStatus === "completed";
          const bodyOk = typeof rec?.ok === "boolean" ? rec.ok : resp.ok;
          if (!resp.ok || !bodyOk) {
            const msg =
              (typeof rec?.error === "string" ? rec.error : undefined) ??
              (typeof rec?.message === "string" ? rec.message : undefined) ??
              (typeof sessionObj?.error === "string" ? sessionObj.error : undefined) ??
              `HTTP ${resp.status}`;
            res.writeHead(resp.ok ? 502 : resp.status, { "content-type": "text/html; charset=utf-8" }).end(
              renderRelayHtml(false, msg),
            );
            settleRelay(relay, {
              ok: false,
              status: resp.ok ? 502 : resp.status,
              body,
              error: redactSecrets(msg),
              callbackDelivered,
              completed: false,
              ...(sessionStatus ? { sessionStatus } : {}),
            });
            return;
          }
          res
            .writeHead(200, { "content-type": "text/html; charset=utf-8" })
            .end(renderRelayHtml(true, undefined, completed ? "completed" : "forwarded"));
          settleRelay(relay, {
            ok: true,
            status: resp.status,
            body,
            callbackDelivered,
            completed,
            ...(sessionStatus ? { sessionStatus } : {}),
          });
          return;
        }
        if (!relay.expectedState) {
          res.writeHead(409, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(false, "409 授权会话尚未完成绑定，请稍后重试"),
          );
          return;
        }
        if (relay.inFlight) {
          res.writeHead(409, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(false, "409 回调正在处理中，请勿重复提交"),
          );
          return;
        }
        const errParam = reqUrl.searchParams.get("error") ?? undefined;
        const errDesc = reqUrl.searchParams.get("error_description") ?? undefined;
        const state = reqUrl.searchParams.get("state") ?? undefined;
        const code = reqUrl.searchParams.get("code") ?? undefined;

        if (state !== relay.expectedState) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(false, "400 State mismatch"),
          );
          return;
        }
        if (!errParam && (!state || !code)) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(false, "缺少 OAuth state 或 code 参数"),
          );
          return;
        }

        relay.inFlight = true;
        acquiredFlight = true;
        const targetUrl = new URL(relay.completePath, relay.nodeBaseUrl);
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (relay.authToken?.trim()) {
          headers.authorization = `Bearer ${relay.authToken.trim()}`;
        }
        const payload = {
          ...(code !== undefined ? { code } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(relay.relayToken ? { relayToken: relay.relayToken } : {}),
          ...(errParam !== undefined ? { error: errParam } : {}),
          ...(errDesc !== undefined ? { errorDescription: errDesc } : {}),
        };
        const resp = await relay.fetchImpl(targetUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        const body = await resp.json().catch(() => undefined);
        if (!resp.ok || errParam) {
          const msg =
            (body && typeof body === "object" && "error" in body && typeof body.error === "string"
              ? body.error
              : undefined) ??
            errDesc ??
            errParam ??
            `HTTP ${resp.status}`;
          res.writeHead(resp.ok ? 400 : resp.status, { "content-type": "text/html; charset=utf-8" }).end(
            renderRelayHtml(false, msg),
          );
          settleRelay(relay, { ok: false, status: resp.status, body, error: redactSecrets(msg) });
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(renderRelayHtml(true));
        settleRelay(relay, { ok: true, status: resp.status, body });
      } catch (error) {
        const msg = redactSecrets(error instanceof Error ? error.message : "OAuth 回调转接失败");
        res.writeHead(502, { "content-type": "text/html; charset=utf-8" }).end(renderRelayHtml(false, msg));
        settleRelay(relay, { ok: false, status: 502, error: msg });
      } finally {
        if (acquiredFlight) relay.inFlight = false;
      }
    });

    relay.server = server;
    const bindPort = async (p: number) =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once("error", onError);
        server.listen(p, "127.0.0.1", () => {
          server.off("error", onError);
          resolve();
        });
      });

    if (options.kind === "terminal") {
      const targetPort = options.listenPort ?? options.preferredPort;
      if (typeof targetPort !== "number" || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        throw Error("Invalid terminal OAuth relay listenPort");
      }
      try {
        await bindPort(targetPort);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EADDRINUSE" || code === "EACCES") {
          try {
            server.close();
          } catch (closeErr) {
            console.warn("[oauthRelay] close unbound terminal relay server failed:", closeErr);
          }
          return {
            relayId: "",
            callbackUrl: `http://${hostLabel}:${targetPort}${callbackPath}`,
            fallbackPasteOnly: true,
            reason: `操作端本机端口 ${targetPort} 已被占用，已切换为「粘贴回调网址」兜底模式`,
          };
        }
        throw error;
      }
    } else {
      if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) throw Error("Invalid OAuth relay port");
      if (listenPort > 0) {
        const old = [...listeners].filter(([r]) => r.listenPort === listenPort ||
          (r.fixedPort && strictPort && normalizedProvider && r.provider === normalizedProvider && r.kind === options.kind));
        await Promise.all(old.map(([, close]) => close()));
      }
      try {
        await bindPort(listenPort);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE" && listenPort > 0) {
          if (strictPort) {
            await closeRelayAndWait(relay);
            throw Error(formatStrictOAuthPortBusyMessage(listenPort, normalizedProvider));
          }
          await bindPort(0);
        } else {
          throw error;
        }
      }
    }

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw Error("无法分配本地 OAuth 转接监听端口");
    }
    relay.listenPort = addr.port;
    relay.fixedPort = options.kind !== "terminal" && listenPort > 0 && addr.port === listenPort;
    relay.callbackUrl = `http://${hostLabel}:${addr.port}${callbackPath}`;
    relay.timer = setTimeout(() => {
      settleRelay(relay, { ok: false, status: 408, error: "OAuth 跨机回调等待超时" });
    }, options.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS).unref();

    relays.set(relayId, relay);
    listeners.set(relay, async () => {
      await settleRelay(relay, { ok: false, status: 499, error: "已重新发起登录，旧授权回调已取消" });
    });
    return { relayId, callbackUrl: relay.callbackUrl };
  }

  // Serialize just listener setup so two rapid clicks cannot race between cleanup and listen().
  function start(options: OAuthRelayStartOptions) {
    const task = binding.then(() => startListener(options));
    binding = task.then(() => {}, () => {});
    return task;
  }

  function bind(relayId: string, opts: OAuthRelayBindOptions): { ok: true; callbackUrl: string } {
    const relay = relays.get(relayId);
    if (!relay) throw Error("OAuth relay session not found or already closed");
    if (opts.nodeBaseUrl !== undefined) relay.nodeBaseUrl = opts.nodeBaseUrl;
    if (opts.completePath !== undefined) relay.completePath = validateOAuthRelayCompletePath(opts.completePath);
    if (opts.expectedState !== undefined) relay.expectedState = opts.expectedState;
    if (opts.relayToken !== undefined) relay.relayToken = opts.relayToken;
    if (opts.machineId !== undefined) relay.machineId = opts.machineId.trim() || undefined;
    return { ok: true, callbackUrl: relay.callbackUrl };
  }

  function waitForResult(relayId: string): Promise<OAuthRelayResult> {
    const relay = relays.get(relayId);
    if (!relay) {
      const settled = completedResults.get(relayId);
      if (settled) return Promise.resolve(settled);
      return Promise.resolve({ ok: false, status: 404, error: "OAuth relay session not found" });
    }
    if (relay.completed) return Promise.resolve(relay.completed);
    return new Promise((resolve) => {
      relay.onCompleteResolvers.push(resolve);
    });
  }

  function cancel(relayId: string): { ok: true } {
    const relay = relays.get(relayId);
    if (relay) {
      settleRelay(relay, { ok: false, status: 499, error: "OAuth 跨机回调已取消" });
    }
    return { ok: true };
  }

  function closeAll() {
    for (const relay of [...relays.values()]) {
      settleRelay(relay, { ok: false, status: 499, error: "主进程退出，关闭 OAuth 转接" });
    }
  }

  return { start, bind, waitForResult, cancel, closeAll };
}
