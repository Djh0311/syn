import fs from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readLocalCallerToken } from "../infra/localCallerToken";
import type { Row } from "../infra/gateway/storage";
import { redactSecrets } from "../shared/blackbox";
import { formatCapabilitySummary } from "../shared/capabilitySummaries";
import { SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS } from "../shared/contracts/synHubCodeMode";
import {
  buildSynHubIdentityHeaders,
  type SynHubCallerIdentity,
} from "../shared/contracts/synHubAuthz";
import { describeMcpService } from "../shared/mcpServiceSummaries";
import {
  CapabilityCatalogEntry,
  CapabilityCatalogResponse,
  CapabilityDescriptor,
  MachineNodeConfig,
} from "../shared/protocol";
import {
  LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS,
  isNodeHttpRuntime,
  nodeLongTimeoutFetch,
} from "../shared/remoteClient/nodeLongTimeoutFetch";
import { resolveRequestTimeoutMs } from "../shared/remoteClientTimeout";

export const SYN_LOCAL_SERVICE_ID = "syn-local";
export const SYN_LOCAL_SERVICE_NAME = "Syn 本机能力";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const POSITIVE_CACHE_TTL_MS = 30_000;
const CATALOG_POSITIVE_CACHE_TTL_MS = 15_000;
const NEGATIVE_CACHE_TTL_MS = 5_000;
const LIST_TIMEOUT_MS = 1_500;
const CALL_TIMEOUT_MS = 60_000;

/**
 * Capabilities excluded from `syn-local` because they either:
 * - Stay as direct session MCP tools (`browser_inspect`, `browser_act`),
 * - Mutate/control live session/thread/worktree state or thread message queues,
 * - Perform desktop binary self-replacement (`desktop_upgrade_apply` / `upgrade_apply`), or
 * - Manage auth tokens or recursive meta-invocation (`issue_token`, `revoke_token`, `invoke_capability`).
 */
export const EXCLUDED_SYN_LOCAL_CAPABILITIES: ReadonlySet<string> = new Set([
  "browser_inspect",
  "browser_act",
  "steer_thread",
  "wait_threads",
  "read_queue",
  "mutate_queue",
  "set_session_mcp",
  "send_message",
  "queue_message",
  "create_thread",
  "spawn_subagent",
  "cancel_thread",
  "update_thread",
  "fork_thread",
  "compact_thread",
  "handoff_thread",
  "distill_thread",
  "cancel_auto_resume",
  "create_project",
  "update_project",
  "delete_project",
  "get_thread_worktree",
  "merge_thread_worktree",
  "abort_thread_worktree_merge",
  "thread_worktree_cleanup",
  "discard_thread_worktree",
  "open_file_preview",
  "list_terminals",
  "read_terminal",
  "send_bot_message",
  "desktop_upgrade_rollback",
  "upgrade_rollback",
  "desktop_upgrade_apply",
  "upgrade_apply",
  "issue_token",
  "revoke_token",
  "invoke_capability",
  "invoke_command",
  "list_capabilities",
  "list_capability_catalog",
  "manus_config_set",
]);

export function isCapabilityEligibleForSynLocal(capabilityId: string): boolean {
  if (!capabilityId || EXCLUDED_SYN_LOCAL_CAPABILITIES.has(capabilityId)) return false;
  if (capabilityId.startsWith("browser_")) return false;
  if (/upgrade_(?:apply|rollback)/i.test(capabilityId)) return false;
  return true;
}

function normalizeLoopbackOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function discoverLocalKernelTarget(opts: {
  kernelBaseUrl?: string;
  kernelAuthToken?: string;
  dataDir?: string;
}): { origin: string; token?: string } | null {
  const explicitOrigin = normalizeLoopbackOrigin(opts.kernelBaseUrl);
  const resolveToken = (): string | undefined => {
    if (opts.kernelAuthToken && opts.kernelAuthToken.trim()) {
      return opts.kernelAuthToken.trim();
    }
    if (opts.dataDir) {
      const token =
        readLocalCallerToken(opts.dataDir, "mcp") ??
        readLocalCallerToken(opts.dataDir, "cli") ??
        readLocalCallerToken(opts.dataDir, "desktop");
      if (token) return token;
    }
    if (explicitOrigin && process.env.SYN_V2_AUTH_TOKEN?.trim()) {
      return process.env.SYN_V2_AUTH_TOKEN.trim();
    }
    return undefined;
  };

  if (explicitOrigin) {
    return { origin: explicitOrigin, token: resolveToken() };
  }

  // Only auto-discover default loopback kernel when dataDir has initialized local kernel auth/node state.
  if (!opts.dataDir) return null;
  const token = resolveToken();
  let configuredOrigin: string | null = null;
  for (const fileName of ["nodes.json", "desktop-nodes.json"]) {
    const filePath = join(opts.dataDir, fileName);
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = MachineNodeConfig.array().safeParse(JSON.parse(fs.readFileSync(filePath, "utf8")));
      if (parsed.success) {
        const localNode = parsed.data.find((n) => n.isLocal);
        configuredOrigin = normalizeLoopbackOrigin(localNode?.baseUrl);
        if (configuredOrigin) break;
      }
    } catch (err) {
      void err;
    }
  }

  if (!token && !configuredOrigin) return null;
  const envOrigin = normalizeLoopbackOrigin(process.env.SYN_V2_URL);
  const defaultPort = process.env.SYN_V2_PORT && /^\d+$/.test(process.env.SYN_V2_PORT) ? process.env.SYN_V2_PORT : "18940";
  const origin = configuredOrigin ?? envOrigin ?? `http://127.0.0.1:${defaultPort}`;
  return { origin, token };
}

function compactInputSchema(rawSchema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, properties, ...rest } = rawSchema;
  return {
    type: "object",
    ...rest,
    properties: {
      ...((properties && typeof properties === "object" && !Array.isArray(properties)
        ? (properties as Record<string, unknown>)
        : {})),
      idempotencyKey: { type: "string", description: "可选幂等键" },
      gavelTicketId: { type: "string", description: "可选落槌确认票据 ID" },
    },
  };
}

export interface SynHubLocalBridgeOptions {
  kernelBaseUrl?: string;
  kernelAuthToken?: string;
  dataDir?: string;
  fetch?: typeof fetch;
  ttlMs?: number;
}

export interface SynHubCatalogFetchResult {
  ok: boolean;
  items: CapabilityCatalogEntry[];
  incomplete?: boolean;
  warnings?: string[];
  error?: string;
}

export class SynHubLocalBridge {
  private cache?: { at: number; ok: boolean; tools: Row[] };
  private inFlight?: Promise<Row[]>;
  private catalogCache = new Map<string, { at: number; result: SynHubCatalogFetchResult }>();
  private catalogInFlight = new Map<string, Promise<SynHubCatalogFetchResult>>();

  constructor(private readonly opts: SynHubLocalBridgeOptions = {}) {}

  invalidate(): void {
    this.cache = undefined;
    this.catalogCache.clear();
  }

  cachedToolsSnapshot(): Array<{ name: string; serverId: string; description?: string }> {
    const tools = this.cache?.tools ?? [];
    return tools
      .filter((t) => typeof t.name === "string" && t.name.length > 0)
      .map((t) => ({
        name: String(t.name),
        serverId: SYN_LOCAL_SERVICE_ID,
        ...(typeof t.description === "string" && t.description ? { description: t.description } : {}),
      }));
  }

  getCachedToolCount(): number | null {
    if (!this.cache || !this.cache.ok) return null;
    return this.cache.tools.length;
  }

  getServiceMetadata(): {
    id: string;
    name: string;
    description: string;
  } {
    return {
      id: SYN_LOCAL_SERVICE_ID,
      name: SYN_LOCAL_SERVICE_NAME,
      description:
        describeMcpService(SYN_LOCAL_SERVICE_ID) ??
        "Syn 本机无状态能力总入口（知识库、工具箱、运维、续费、Manus、网关用量）",
    };
  }

  async listTools(): Promise<Row[]> {
    const now = Date.now();
    const positiveTtl = this.opts.ttlMs ?? POSITIVE_CACHE_TTL_MS;
    if (this.cache) {
      const ttl = this.cache.ok ? positiveTtl : Math.min(positiveTtl, NEGATIVE_CACHE_TTL_MS);
      if (now - this.cache.at < ttl) {
        return this.cache.tools;
      }
    }
    if (this.inFlight) return this.inFlight;

    const task = this.fetchToolsFromKernel().finally(() => {
      if (this.inFlight === task) this.inFlight = undefined;
    });
    this.inFlight = task;
    return task;
  }

  private async fetchToolsFromKernel(): Promise<Row[]> {
    const target = discoverLocalKernelTarget(this.opts);
    if (!target) {
      this.cache = { at: Date.now(), ok: false, tools: [] };
      return [];
    }

    const fetchImpl = this.opts.fetch ?? globalThis.fetch;
    const headers: Record<string, string> = { accept: "application/json" };
    if (target.token) {
      headers.authorization = `Bearer ${target.token}`;
    }

    try {
      const res = await fetchImpl(`${target.origin}/api/capabilities`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.cache = { at: Date.now(), ok: false, tools: [] };
        return [];
      }
      const rawJson = (await res.json()) as unknown;
      const items = Array.isArray(rawJson) ? rawJson : [];
      const mapped: Row[] = [];
      for (const item of items) {
        const parsed = CapabilityDescriptor.safeParse(item);
        if (!parsed.success) continue;
        const cap = parsed.data;
        if (!isCapabilityEligibleForSynLocal(cap.id)) continue;
        const singleStepOnly = SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(cap.id.trim().toLowerCase());
        mapped.push({
          name: `${SYN_LOCAL_SERVICE_ID}__${cap.id}`,
          description: formatCapabilitySummary(cap.description, cap.id),
          inputSchema: compactInputSchema(cap.inputSchema),
          annotations: {
            title: cap.title || cap.id,
            readOnlyHint: !cap.mutating && !singleStepOnly,
            destructiveHint: cap.permission !== "normal",
          },
          _meta: {
            moduleId: cap.moduleId,
            permission: cap.permission,
            mutating: cap.mutating,
            ...(cap.gavelCategory ? { gavelCategory: cap.gavelCategory } : {}),
          },
        });
      }
      this.cache = { at: Date.now(), ok: true, tools: mapped };
      return mapped;
    } catch (err) {
      void err;
      this.cache = { at: Date.now(), ok: false, tools: [] };
      return [];
    }
  }

  async fetchCatalog(opts: { includeRemoteNodes?: boolean } = {}): Promise<SynHubCatalogFetchResult> {
    const includeRemoteNodes = opts.includeRemoteNodes !== false;
    const cacheKey = includeRemoteNodes ? "remote" : "local";
    const now = Date.now();
    const positiveTtl = Math.min(this.opts.ttlMs ?? CATALOG_POSITIVE_CACHE_TTL_MS, CATALOG_POSITIVE_CACHE_TTL_MS);
    const cached = this.catalogCache.get(cacheKey);
    if (cached) {
      const ttl = cached.result.ok ? positiveTtl : Math.min(positiveTtl, NEGATIVE_CACHE_TTL_MS);
      if (now - cached.at < ttl) return cached.result;
    }
    const existing = this.catalogInFlight.get(cacheKey);
    if (existing) return existing;

    const task = this.fetchCatalogFromKernel(includeRemoteNodes)
      .then((result) => {
        this.catalogCache.set(cacheKey, { at: Date.now(), result });
        return result;
      })
      .finally(() => {
        if (this.catalogInFlight.get(cacheKey) === task) {
          this.catalogInFlight.delete(cacheKey);
        }
      });
    this.catalogInFlight.set(cacheKey, task);
    return task;
  }

  private async fetchCatalogFromKernel(includeRemoteNodes: boolean): Promise<SynHubCatalogFetchResult> {
    const target = discoverLocalKernelTarget(this.opts);
    if (!target) {
      return { ok: false, items: [], error: "本机 Syn Kernel 未连接或未初始化" };
    }
    const fetchImpl = this.opts.fetch ?? globalThis.fetch;
    const headers: Record<string, string> = { accept: "application/json" };
    if (target.token) {
      headers.authorization = `Bearer ${target.token}`;
    }
    const qs = new URLSearchParams({
      skipExternalMcp: "true",
      includeRemoteNodes: includeRemoteNodes ? "true" : "false",
    });
    try {
      const res = await fetchImpl(`${target.origin}/api/capabilities/catalog?${qs.toString()}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS + (includeRemoteNodes ? 1_600 : 0)),
      });
      if (!res.ok) {
        return { ok: false, items: [], error: `Kernel catalog HTTP ${res.status}` };
      }
      const parsed = CapabilityCatalogResponse.safeParse(await res.json());
      if (!parsed.success) {
        return { ok: false, items: [], error: "Kernel catalog 响应格式无效" };
      }
      return {
        ok: true,
        items: parsed.data.items,
        ...(parsed.data.incomplete !== undefined ? { incomplete: parsed.data.incomplete } : {}),
        ...(parsed.data.warnings?.length ? { warnings: parsed.data.warnings } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        items: [],
        error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160) || "Kernel catalog 拉取失败",
      };
    }
  }

  async invokeTool(
    bareCapabilityId: string,
    rawArgs: Record<string, unknown>,
    caller?: SynHubCallerIdentity,
  ): Promise<
    | { ok: true; value: unknown }
    | {
        ok: false;
        error: string;
        status?: number;
        code?: string;
        ticket?: unknown;
        targetNode?: string;
      }
  > {
    if (!isCapabilityEligibleForSynLocal(bareCapabilityId)) {
      return {
        ok: false,
        error: `本机能力 ${bareCapabilityId} 属于直连会话或受保护能力，请通过直连 syn 工具调用。`,
      };
    }

    const target = discoverLocalKernelTarget(this.opts);
    if (!target) {
      return {
        ok: false,
        error: "本机 Syn Kernel 当前未连接或未初始化，暂无法调用 syn-local 能力。",
      };
    }

    const fetchImpl = this.opts.fetch ?? globalThis.fetch;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (target.token) {
      headers.authorization = `Bearer ${target.token}`;
    }
    if (caller) {
      for (const h of buildSynHubIdentityHeaders(caller)) {
        headers[h.name] = h.value;
      }
    }

    const { idempotencyKey, gavelTicketId, ...rawInputArgs } = rawArgs;
    const inputArgs: Record<string, unknown> = { ...rawInputArgs };
    if (
      (bareCapabilityId === "run_tool" || bareCapabilityId === "start_tool") &&
      typeof inputArgs.node === "string" &&
      inputArgs.node.trim() &&
      (typeof inputArgs.targetNode !== "string" || !inputArgs.targetNode.trim())
    ) {
      inputArgs.targetNode = inputArgs.node.trim();
    }
    const parsedIdem = z.string().min(1).safeParse(idempotencyKey);
    const parsedTicket = z.string().min(1).safeParse(gavelTicketId);
    if (parsedTicket.success) {
      headers["x-gavel-ticket"] = parsedTicket.data;
    }
    if (parsedIdem.success) {
      headers["x-idempotency-key"] = parsedIdem.data;
    }

    const invokePath = `/api/capabilities/${encodeURIComponent(bareCapabilityId)}/invoke`;
    const timeoutMs = resolveRequestTimeoutMs(invokePath, undefined, CALL_TIMEOUT_MS);
    const url = `${target.origin}${invokePath}`;
    const reqInit: RequestInit = {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({
        input: inputArgs,
        ...(parsedIdem.success ? { idempotencyKey: parsedIdem.data } : {}),
        ...(parsedTicket.success ? { gavelTicketId: parsedTicket.data } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    };
    const useNodeLongTransport =
      !this.opts.fetch &&
      timeoutMs > LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS &&
      isNodeHttpRuntime();

    try {
      const res = useNodeLongTransport
        ? await nodeLongTimeoutFetch(url, reqInit, timeoutMs)
        : await fetchImpl(url, reqInit);
      const rawText = await res.text();
      let payload: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch (err) {
        void err;
      }

      if (!res.ok) {
        const errMsg =
          typeof payload?.error === "string"
            ? redactSecrets(payload.error)
            : typeof (payload?.error as { message?: unknown } | undefined)?.message === "string"
              ? redactSecrets(String((payload!.error as { message: string }).message))
              : redactSecrets(rawText).slice(0, 220) || `Kernel HTTP ${res.status}`;
        const code = typeof payload?.code === "string" ? payload.code : undefined;
        const ticket = payload?.ticket && typeof payload.ticket === "object" ? payload.ticket : undefined;
        const targetNode = typeof inputArgs.targetNode === "string" && inputArgs.targetNode.trim() ? inputArgs.targetNode.trim() : undefined;
        return {
          ok: false,
          error: errMsg,
          status: res.status,
          ...(code ? { code } : {}),
          ...(ticket ? { ticket } : {}),
          ...(targetNode ? { targetNode } : {}),
        };
      }

      const resultValue = payload && "result" in payload ? payload.result : (payload ?? rawText);
      return { ok: true, value: resultValue };
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 220);
      return { ok: false, error: safeMsg || "调用本机 Kernel 能力失败" };
    }
  }
}
