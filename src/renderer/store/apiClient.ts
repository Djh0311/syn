import { useCallback } from "react";
import { z, type ZodType } from "zod";
import { RemoteHttpError, RemoteKernelClient } from "../../shared/remoteClient";
import { useCachedNodeRead, type CachedNodeReadResult } from "./cachedReadHook";
import { humanizeError, humanizeToastError, type HumanizedError } from "./errorHumanize";
import { desktopFetch, errorLabel, governanceClient, useWorkbench } from "./workbenchStore";
import {
  DEFAULT_RESOURCE_TTL_MS,
  getReadModelRevision,
  isResourceFresh,
  readResource,
  resourceKey,
  writeResource,
  type ResourceRevision,
} from "./resourceStore";

/**
 * The renderer's single API exit.
 *
 * Every node request goes through `getNodeApiClient(nodeId)` (the same per-node `RemoteKernelClient`
 * that `workbenchStore.client()` hands out), cached reads go through `apiRead` / `useApiQuery`
 * (backed by the `resourceStore` SWR cache), and every error shown to a person goes through
 * `humanizeApiError`. Feature clients (`botMemoryClient`, `mcpClient`, `roomsClient`,
 * `sessionHistoryClient`, `uiMetaClient`) are thin typed wrappers over this module.
 */
export type NodeApiClient = RemoteKernelClient;

export { humanizeError, humanizeToastError, type HumanizedError };

/** Per-node API client (throws 「机器已移除」 for unknown nodes, exactly like `workbenchStore.client`). */
export function getNodeApiClient(nodeId: string): NodeApiClient {
  return governanceClient(nodeId);
}

/** Run one request against a node through the unified client. */
export function apiCall<T>(nodeId: string, run: (client: NodeApiClient) => Promise<T>): Promise<T> {
  return Promise.resolve().then(() => run(getNodeApiClient(nodeId)));
}

/** Send a mutating JSON request against a node through the single API exit. */
export function apiWrite<T>(
  nodeId: string,
  path: string,
  schema: ZodType<T>,
  body?: unknown,
  method: "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): Promise<T> {
  return apiCall(nodeId, (client) =>
    client.request(path, schema, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
}

export interface MintHtmlPreviewRequest {
  projectId?: string;
  relPath?: string;
  kbRelPath?: string;
  absPath?: string;
  threadId?: string;
}

export const MintHtmlPreviewResponse = z.object({
  token: z.string().min(1),
  path: z.string().startsWith("/api/preview-html/"),
  expiresAt: z.number(),
  fileName: z.string().min(1),
});
export type MintHtmlPreviewResponse = z.infer<typeof MintHtmlPreviewResponse>;

function normalizeOrigin(raw?: string): string {
  if (!raw) return "";
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}

/** Locate the paired local kernel node id (prefers `isLocal`, falls back to authenticated default local origin). */
export function resolvePairedLocalNodeId(): string | undefined {
  const nodes = Object.values(useWorkbench.getState().nodes);
  const localNode = nodes.find((n) => Boolean(n.config.isLocal && n.config.baseUrl));
  if (localNode) return localNode.config.nodeId;
  const defaultOriginNode = nodes.find(
    (n) =>
      Boolean(n.config.baseUrl) &&
      normalizeOrigin(n.config.baseUrl) === "http://127.0.0.1:18940" &&
      Boolean(n.config.token?.trim()),
  );
  return defaultOriginNode?.config.nodeId;
}

function resolveHtmlPreviewClient(nodeId: string): RemoteKernelClient {
  try {
    return getNodeApiClient(nodeId);
  } catch {
    const node = useWorkbench.getState().nodes[nodeId];
    if (!node?.config.baseUrl) {
      throw new Error("目标节点未连接或缺少服务地址");
    }
    return new RemoteKernelClient(node.config.baseUrl, {
      token: node.config.token,
      fetch: desktopFetch,
    });
  }
}

/** Mint a short-lived local/remote HTML preview token via the unified client exit. */
export function mintNodeHtmlPreview(
  nodeId: string,
  body: MintHtmlPreviewRequest,
): Promise<MintHtmlPreviewResponse> {
  return Promise.resolve().then(() =>
    resolveHtmlPreviewClient(nodeId).request("/api/preview-html/mint", MintHtmlPreviewResponse, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

export interface ApiReadOptions {
  /** Read-model revision; defaults to the node's ReadModelIndex revision for `moduleKey`, else "0". */
  revision?: ResourceRevision;
  subKey?: string;
  /** Serve a cached value younger than this without hitting the network (default 180s). */
  ttlMs?: number;
  /** Skip the cache and always refetch. */
  force?: boolean;
  signal?: AbortSignal;
}

const inflight = new Map<string, Promise<unknown>>();

/**
 * Cached read through the SWR resource store: fresh cache hits return immediately, concurrent
 * identical reads share one request, and successful results are written back for every consumer.
 */
export async function apiRead<T>(
  nodeId: string,
  moduleKey: string,
  fetcher: (client: NodeApiClient, signal?: AbortSignal) => Promise<T>,
  opts: ApiReadOptions = {},
): Promise<T> {
  const revision = opts.revision ?? getReadModelRevision(nodeId, moduleKey) ?? "0";
  const subKey = opts.subKey ?? "";
  if (!opts.force) {
    const cached = readResource<T>(nodeId, moduleKey, revision, subKey);
    if (cached && isResourceFresh(cached, opts.ttlMs ?? DEFAULT_RESOURCE_TTL_MS)) return cached.data;
  }
  const key = resourceKey(nodeId, moduleKey, revision, subKey);
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending && !opts.force) return pending;
  const request = apiCall(nodeId, (client) => fetcher(client, opts.signal))
    .then((data) => {
      writeResource(nodeId, moduleKey, revision, data, subKey);
      return data;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

/** Test helper: drop shared in-flight reads. */
export function resetApiClientForTest(): void {
  inflight.clear();
}

/**
 * React hook over the same SWR cache (`useCachedNodeRead`): keeps the last good data as stale while
 * surfacing a refresh error. `fetcher` should be stable (module-level or memoized).
 */
export function useApiQuery<T>(
  nodeId: string,
  moduleKey: string,
  revision: number | string,
  fetcher: (client: NodeApiClient, signal: AbortSignal) => Promise<T>,
  ttlMs?: number,
): CachedNodeReadResult<T> | undefined {
  const read = useCallback((signal: AbortSignal) => fetcher(getNodeApiClient(nodeId), signal), [nodeId, fetcher]);
  return useCachedNodeRead<T>(moduleKey, nodeId, revision, read, ttlMs);
}

/** One human-readable sentence for any API error (structured envelopes are humanized first). */
export function humanizeApiError(error: unknown): string {
  if (error instanceof RemoteHttpError && error.errorEnvelope) {
    return humanizeToastError(error.message, error.errorEnvelope);
  }
  return errorLabel(error);
}
