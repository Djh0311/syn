import { readLocalCallerToken } from "../infra/localCallerToken";
import { readProtectedFile } from "../infra/secretStore";
import { capabilityTools, gatewayControlTools, workbenchTools } from "./cliCatalog";
import { isQuotaTimestampStale } from "../shared/providerProfiles";
import { readFileSync } from "node:fs";
import { homedir, networkInterfaces, release } from "node:os";
import { join } from "node:path";
import * as P from "../shared/protocol";
import { doctorOrigin, RemoteKernelClient } from "../shared/remoteClient";

type Options = { dataDir?: string; url?: string; gavelTicketId?: string; idempotencyKey?: string; pairedIdentity?: boolean; mcpCaller?: string };

function buildMcpCallerHeaders(source: "cli" | "mcp", options?: Options): Record<string, string> | undefined {
  if (source !== "mcp" && !options?.mcpCaller) return undefined;
  const headers: Record<string, string> = {
    "x-syn-mcp-caller": options?.mcpCaller?.trim() || "syn",
  };
  const threadId = process.env.SYN_V2_THREAD_ID?.trim();
  const projectId = process.env.SYN_V2_PROJECT_ID?.trim();
  if (threadId) headers["x-syn-thread-id"] = threadId;
  if (projectId) headers["x-syn-project-id"] = projectId;
  return headers;
}

function createKernelClient(
  baseUrl: string,
  transport: { token?: string; defaultTimeoutMs?: number },
  source: "cli" | "mcp",
  options?: Options,
): RemoteKernelClient {
  const callerHeaders = buildMcpCallerHeaders(source, options);
  if (!callerHeaders) return new RemoteKernelClient(baseUrl, transport);
  return new RemoteKernelClient(baseUrl, {
    ...transport,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(callerHeaders)) {
        if (!headers.has(key)) headers.set(key, value);
      }
      return globalThis.fetch(input, { ...init, headers });
    },
  });
}
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const dataDirectory = (options: Options = {}) => options.dataDir ?? process.env.SYN_V2_DATA_DIR ?? join(homedir(), ".syn-v2");

function loopbackForWildcard(origin: string) {
  return origin.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
}

function isBoundLocalKernel(origin: string, dir: string): boolean {
  const url = new URL(origin);
  if (url.protocol !== "http:") return false;
  try {
    const isLocalAddress = Object.values(networkInterfaces()).flatMap((rows) => rows ?? []).some((row) =>
      row.family === "IPv6" ? new URL(`http://[${row.address}]`).hostname === url.hostname : row.address === url.hostname);
    if (!isLocalAddress) return false;
    const endpoint = JSON.parse(readProtectedFile(join(dir, "kernel-endpoint.json"))?.toString("utf8") ?? "null");
    const lock = JSON.parse(readProtectedFile(join(dir, "kernel.lock"))?.toString("utf8") ?? "null");
    const pid = endpoint?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0 || (typeof lock === "number" ? lock : lock?.pid) !== pid ||
      typeof endpoint.baseUrl !== "string" || doctorOrigin(endpoint.baseUrl) !== origin) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function nodes(options: Options) {
  const dir = dataDirectory(options);
  const configuredUrl = options.url ?? process.env.SYN_V2_URL ?? "http://127.0.0.1:" + (process.env.SYN_V2_PORT || 18940);
  const baseUrl = options.pairedIdentity ? loopbackForWildcard(configuredUrl) : configuredUrl;
  const url = new URL(baseUrl);
  const boundLocal = options.pairedIdentity === true && !LOOPBACK_HOSTS.has(url.hostname) && isBoundLocalKernel(url.origin, dir);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));

  let saved: P.MachineNodeConfig[] = [];
  for (const file of ["nodes.json", "desktop-nodes.json"]) {
    try { saved = P.MachineNodeConfig.array().parse(read(file)); break; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Invalid node configuration"); }
  }
  const localConfig = saved.find(n => n.isLocal);
  const local = {
    nodeId: localConfig?.nodeId ?? "local-" + (new URL(baseUrl).port || 80),
    label: localConfig?.label ?? (process.platform === "darwin" ? "Mac" : /microsoft/i.test(release()) || process.platform === "win32" ? "台式机 · WSL" : "本机"),
    baseUrl, isLocal: true, token: "",
  };
  function localToken(source: "cli" | "mcp" = "cli") {
    if (!options.pairedIdentity && process.env.SYN_V2_AUTH_TOKEN) return process.env.SYN_V2_AUTH_TOKEN;
    if (boundLocal) {
      return process.env.SYN_V2_AUTH_TOKEN || readLocalCallerToken(dir, source) || undefined;
    }
    const paired = saved.find(n => !n.isLocal && new URL(n.baseUrl).origin === url.origin);
    if (paired) return paired.token;
    if (!LOOPBACK_HOSTS.has(url.hostname) &&
        !saved.some(node => new URL(node.baseUrl).origin === url.origin))
      throw Error("Unpaired node origin");
    if (process.env.SYN_V2_AUTH_TOKEN) return process.env.SYN_V2_AUTH_TOKEN;
    return readLocalCallerToken(dir, source) ?? undefined;
  }
  return { dir, records: [local, ...saved.filter(n => !n.isLocal)], localToken, boundLocal };
}

const MESSAGE_CAPABILITIES = new Set([
  "send_message",
  "queue_message",
  "steer_thread",
  "send_bot_message",
]);

export function stampMessageInvocationInput(
  name: string,
  input: Record<string, unknown>,
  source: "cli" | "mcp",
  depth = 0,
): Record<string, unknown> {
  if (depth > 8) return input;
  if (
    name === "invoke_capability" &&
    typeof input.id === "string" &&
    input.input &&
    typeof input.input === "object" &&
    !Array.isArray(input.input)
  ) {
    return {
      ...input,
      input: stampMessageInvocationInput(input.id, input.input as Record<string, unknown>, source, depth + 1),
    };
  }
  if (
    name === "invoke_command" &&
    typeof input.commandId === "string" &&
    input.input &&
    typeof input.input === "object" &&
    !Array.isArray(input.input)
  ) {
    return {
      ...input,
      input: stampMessageInvocationInput(input.commandId, input.input as Record<string, unknown>, source, depth + 1),
    };
  }
  if (name === "spawn_subagent") {
    const parentThreadId = process.env.SYN_V2_THREAD_ID?.trim();
    const projectId = process.env.SYN_V2_PROJECT_ID?.trim();
    input = { ...input };
    if (input.parentThreadId === undefined && parentThreadId) input.parentThreadId = parentThreadId;
    if (input.projectId === undefined && projectId) input.projectId = projectId;
  }
  if (name !== "spawn_subagent" && !MESSAGE_CAPABILITIES.has(name)) return input;
  const hostThreadId = process.env.SYN_V2_THREAD_ID?.trim();
  const { creationSource: _strippedSource, ...rest } = input;
  const next: Record<string, unknown> = { ...rest };
  if (typeof next.createdBy !== "string" || !next.createdBy.trim()) {
    if (hostThreadId) next.createdBy = `agent:${hostThreadId}`;
    else if (source === "mcp") next.createdBy = "relay:mcp";
  }
  return next;
}

export function invoke(name: string, args: Record<string, unknown>, source: "cli" | "mcp", options: Options = {}) {
  return (async () => {
    const { node, ...rawInput } = args;
    const input = stampMessageInvocationInput(name, rawInput, source);
    const home = getManusSessionHome(manusAction(name, input));
    const target = await resolveDoctorTarget(home ? { ...options, pairedIdentity: true } : options, node, source);
    const manus = manusSessionRoute(name, input, target.url, target.nodeId);
    const sessionClient = manus && createKernelClient(manus.url, {
      token: readLocalCallerToken(dataDirectory(), source) ?? undefined,
      defaultTimeoutMs: 60_000,
    }, source, options);
    try {
      const result = (await (sessionClient || target.client).invokeCapability(name, input, {
        idempotencyKey: options.idempotencyKey, gavelTicketId: options.gavelTicketId,
        manusOriginProof: manus?.proof, manusTargetOrigin: manus?.targetOrigin, manusTargetNode: manus?.targetNode,
      })).result;
      return result;
    } catch (error) {
      if (name !== "list_nodes" || !(error instanceof TypeError)) throw error;
      const { records, dir } = nodes(options);
      let cached: P.KernelNodeStatus[] = [];
      let cacheError: string | undefined;
      try {
        cached = P.KernelNodeStatus.array().parse(JSON.parse(readFileSync(join(dir, "modules/machines/probe-cache.json"), "utf8")));
      } catch (cacheErr) {
        if ((cacheErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
          cacheError = cacheErr instanceof Error ? cacheErr.message : "probe-cache.json unreadable";
        }
      }
      return records.map(({ token, ...n }) => {
        const baseUrl = new URL(n.baseUrl).origin;
        const observation = cached.find(row => row.nodeId === n.nodeId && row.baseUrl === baseUrl);
        const observedAt = observation?.lastProbedAt ?? observation?.checkedAt ?? null;
        const stale = observedAt ? isQuotaTimestampStale(observedAt, "antigravity") : true;
        return {
          authorized: null,
          lastProbedAt: null,
          ...observation,
          ...n,
          baseUrl,
          source: "cached",
          observedAt,
          stale,
          ...(cacheError ? { cacheError } : {}),
        };
      });
    }
  })();
}

function manusAction(name: string, input: Record<string, unknown>) {
  let active = name;
  let inner: Record<string, unknown> = input;
  for (let depth = 0; depth < 8 && (active === "invoke_capability" || active === "invoke_command"); depth++) {
    const id = active === "invoke_capability" ? inner.id : inner.commandId;
    if (typeof id !== "string") return;
    active = id;
    inner = (inner.input && typeof inner.input === "object" ? inner.input : {}) as Record<string, unknown>;
  }
  return active === "manus_submit" || active === "manus_download" ? active : undefined;
}

export function getManusSessionHome(action: ReturnType<typeof manusAction>) {
  const proof = process.env.SYN_V2_MANUS_ORIGIN;
  if (!action || !proof) return;
  let address: string | undefined;
  try {
    if (process.env.SYN_V2_URL) address = doctorOrigin(process.env.SYN_V2_URL);
  } catch {
    address = undefined;
  }
  if (address) {
    const url = loopbackForWildcard(address);
    if (LOOPBACK_HOSTS.has(new URL(url).hostname) || isBoundLocalKernel(url, dataDirectory())) {
      return { address, url, proof };
    }
  }
  if (action === "manus_submit") throw Error("无法确认本机 Syn Kernel 地址，无法自动回传 Manus 结果");
}

export function manusSessionRoute(name: string, input: Record<string, unknown>, targetUrl: string, targetNode?: string) {
  const active = manusAction(name, input);
  const home = getManusSessionHome(active);
  if (!home) return;
  const { address, url, proof } = home;
  const selected = doctorOrigin(targetUrl);
  const target = selected === address ? url : selected;
  if (target !== url && active !== "manus_submit") return;
  return { url, proof, targetOrigin: target === url ? undefined : target, targetNode: target === url ? undefined : targetNode };
}

export async function resolveDoctorTarget(options: Options, node?: unknown, source: "cli" | "mcp" = "cli"):
Promise<{ client: RemoteKernelClient; url: string; local: boolean; token?: string; nodeId?: string }> {
  const { records, localToken, boundLocal } = nodes(options);
  const first = records[0];
  const url = doctorOrigin(first.baseUrl);
  const local = (LOOPBACK_HOSTS.has(new URL(url).hostname) &&
    !records.some(n => !n.isLocal && new URL(n.baseUrl).origin === url)) ||
    boundLocal;
  let token: string | undefined;
  try { token = localToken(source); }
  catch (error) { if (!local) throw error; } // An uninitialized local kernel still supports offline diagnosis.
  const client = createKernelClient(url, { token }, source, options);
  if (!node || node === first.nodeId || node === first.label) return { client, url, local, token };
  const configs = await client.listNodeConfigs(AbortSignal.timeout(2000)).catch(() => records);
  const selected = configs.find(n => n.nodeId === node || n.label === node);
  if (!selected) throw Error("Unknown node");
  if (selected.isLocal) return { client, url, local, token };
  const remote = doctorOrigin(selected.baseUrl);
  return { client: createKernelClient(remote, { token: selected.token }, source, options), url: remote, local: false, token: selected.token, nodeId: selected.nodeId };
}

export const tools = new Map(workbenchTools);
export { capabilityTools, gatewayControlTools };
