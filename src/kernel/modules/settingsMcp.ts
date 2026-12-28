import fs from "node:fs";
import path from "node:path";
import { readProtectedFile, loadOrCreateProtectedKey } from "../../infra/secretStore";
import { sealGcm, unsealGcm } from "../../infra/secretBox";
import { safePath } from "../ops/io";
import { assertSafeTarget,assertPublishable } from "../ops/opsSanitizeGuard";
import {
  deleteUnifiedFeishuSecret,
  readUnifiedFeishuSecret,
  writeUnifiedFeishuSecret,
} from "../ops/feishuAlert";
import { syncFeishuEnabledConfig } from "../feishuEvents";
import { SettingsManager } from "../settingsManager";
import { loadRuntimeSettings } from "../config";
import { OperationFailure, defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { withModuleFileLock } from "../moduleHost";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import {
  SharedMcpConnectionConfigSchema,
  findPlaintextSecretViolation,
  type UnifiedConfigDomains,
} from "../../shared/contracts/unifiedConfig";
import { UnifiedConfigError } from "../../infra/config/unifiedConfigStore";
import {
  assertUnifiedConfigSharedWriteReady,
  commitOrForwardSharedUnifiedConfig,
  handleUnifiedConfigRoute,
  resolveUnifiedConfigCallerRole,
} from "./unifiedConfigRoutes";
import { recordExplicitMcpSecretDeletion, triggerActiveCredentialSyncPush } from "../credentialSync";
import { registerRedactionSecrets } from "../../shared/redaction";
import { httpError } from "../db";
function isolateMcpGatewayFailure(error: unknown): OperationFailure | undefined {
  if (error instanceof OperationFailure) return error;
  if (error instanceof z.ZodError) return undefined;
  if (!error || typeof error !== "object") {
    return new OperationFailure(httpError(502, String(error || "MCP 网关请求失败")));
  }
  const err = error as Error & {
    status?: number;
    statusCode?: number;
    name?: string;
    code?: string;
    hint?: string;
    cause?: { code?: string; message?: string };
  };
  const status = typeof err.statusCode === "number" ? err.statusCode : err.status;
  if (typeof status === "number" && status >= 400 && status < 500) return undefined;
  if (typeof status === "number" && status >= 500 && status < 600) {
    const msg = typeof (error as { message?: unknown }).message === "string" ? (error as { message: string }).message : "MCP 网关请求失败";
    return new OperationFailure(
      err instanceof Error ? err : httpError(status, msg),
    );
  }
  const rawMsg = typeof err.message === "string" ? err.message : "";
  const causeCode = typeof err.cause?.code === "string" ? err.cause.code : "";
  const code = typeof err.code === "string" ? err.code : causeCode;
  const isTimeout =
    err.name === "TimeoutError" ||
    err.name === "AbortError" ||
    /^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(code) ||
    /timeout|timed out|aborted/i.test(rawMsg);
  if (isTimeout) {
    return new OperationFailure(httpError(504, rawMsg || "MCP 网关请求超时"));
  }
  return new OperationFailure(
    Object.assign(httpError(502, rawMsg || "MCP 网关请求失败"), {
      ...(code ? { code } : {}),
      ...(err.hint ? { hint: err.hint } : {}),
    }),
  );
}

export function publishSettings(ctx: KernelContext, refreshPermissions: boolean) {
  ctx.bus.emit({ type:"settings-updated", settings:ctx.engine.meta.safeSettings() });
  if (refreshPermissions) {
    for (const project of ctx.db.projects()) ctx.bus.emit({ type:"project-updated", project });
    for (const thread of ctx.db.threads()) ctx.bus.emit({ type:"thread-updated", thread });
  }
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { section, id, action, sub, method, data } = req;
  if (section === "settings" && !id) {
    if (method === "GET") return ctx.settings.read();
    if (method === "PATCH") {
      try {
        const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
        const saved = await ctx.settings.updateAsync(data, { callerRole, headers: req.headers });
        req.setUndo({ kind: "config-restore", snapshotId: saved.snapshotId });
        req.versions(saved.before, saved.after, "settings.json");
        if ((data as { claudeOfficialStopped?: unknown })?.claudeOfficialStopped !== undefined) {
          ctx.invalidateClaudeStatusCache?.();
        }
        publishSettings(ctx, data.defaultPermissionMode !== undefined);
        return saved.after;
      } catch (error) {
        if (error instanceof UnifiedConfigError) return new OperationFailure(error);
        throw error;
      }
    }
  }
  if (section === "settings" && id === "unified-config" && (!sub || action === "cli-adapters")) {
    return handleUnifiedConfigRoute(ctx, req);
  }
  if (section === "mcp" && id === "gateway") {
    const { control } = ctx;
    try {
      if (!action && method === "GET") return { url: control.getMcpHubUrl() };
      if (!sub && method === "POST" && action === "import") {
        const input = P.GatewayMcpImportRequest.parse(data);
        const result = await control.importMcpAuth(input);
        if (!input.dryRun) {
          ctx.publishGatewayMcp();
          void triggerActiveCredentialSyncPush({ reason: "upsert" }).catch((err) => {
            console.warn("[settingsMcp] import 后触发同步失败:", err);
          });
        }
        return result;
      }
      if (!sub && method === "POST" && action === "probe-all") {
        const result = await control.probeAllMcpServices(P.GatewayMcpProbeAllRequest.parse(data));
        ctx.publishGatewayMcp();
        return result;
      }
      if (!sub && method === "POST" && action === "oauth-complete") {
        const result = await control.completeMcpOAuth(P.GatewayMcpOAuthCompleteRequest.parse(data));
        if (result.ok) {
          ctx.publishGatewayMcp();
          void triggerActiveCredentialSyncPush({ reason: "upsert" }).catch((err) => {
            console.warn("[settingsMcp] oauth-complete 后触发同步失败:", err);
          });
        }
        return result;
      }
      const serviceId = P.GatewayMcpServiceId.parse(action);
      if (sub === "oauth-status" && method === "GET") return await control.getMcpOAuthStatus(serviceId);
      let result;
      let shouldPushSync = false;
      if (!sub && method === "PATCH") {
        const parsedPatch = P.GatewayMcpUpdateRequest.parse(data);
        const { allowWrite, headers: secretHeaders, env: secretEnv, ...nonSensitivePatch } = parsedPatch;
        const hasAllowWrite = allowWrite !== undefined;
        const hasNonSensitiveConnChange =
          nonSensitivePatch.enabled !== undefined ||
          nonSensitivePatch.url !== undefined ||
          nonSensitivePatch.description !== undefined;
        const secretPatch = {
          ...(secretHeaders !== undefined ? { headers: secretHeaders } : {}),
          ...(secretEnv !== undefined ? { env: secretEnv } : {}),
        };
        const hasSecretPatch = Object.keys(secretPatch).length > 0;
        const hasGatewayPatch = hasNonSensitiveConnChange || hasSecretPatch;

        // 1. Confirm target serviceId exists BEFORE any write (404 -> zero writes)
        const connections = (await ctx.listGatewayConnections()) as P.GatewayMcpConnection[];
        const existingConn = connections.find((c) => c.id === serviceId);
        if (!existingConn) {
          throw httpError(404, `Unknown MCP service: ${serviceId}`);
        }

        // Validate non-sensitive URL/transport constraints before committing unified config.
        if (nonSensitivePatch.url !== undefined) {
          if (existingConn.transport === "stdio") {
            throw httpError(409, "Only HTTP/SSE services can update their URL");
          }
          const trimmedUrl = nonSensitivePatch.url.trim();
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(trimmedUrl);
          } catch {
            throw httpError(400, "Invalid service URL");
          }
          if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            throw httpError(400, "Invalid service URL");
          }
          if (findPlaintextSecretViolation(trimmedUrl, `mcpConnections.${serviceId}.url`) !== null) {
            throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", "MCP 连接地址不可包含明文密钥或凭据参数", 400);
          }
        }
        if (
          nonSensitivePatch.description !== undefined &&
          findPlaintextSecretViolation(nonSensitivePatch.description, `mcpConnections.${serviceId}.description`) !== null
        ) {
          throw new UnifiedConfigError("PLAINTEXT_SECRET_FORBIDDEN", "MCP 描述不可包含明文密钥或凭据", 400);
        }

        // 2. Preflight unified-config callerRole & primary-writer reachability BEFORE touching gateway
        //    so unauthorized (403) or offline-secondary (503) requests never leave partial gateway writes.
        const shouldCommitUnified = hasAllowWrite || hasNonSensitiveConnChange;
        const callerRole = shouldCommitUnified ? resolveUnifiedConfigCallerRole(ctx, req) : "main";
        if (shouldCommitUnified) {
          await assertUnifiedConfigSharedWriteReady(ctx, callerRole);
        }

        // 3. Apply gateway update (local sealed secrets + live transport state sync); if gateway rejects/502s,
        //    abort before committing unified config so there is zero unified-config residue.
        let updatedConn: P.GatewayMcpConnection = existingConn;
        let clearedServiceAllowWrite = false;
        if (hasGatewayPatch) {
          updatedConn = await control.updateMcpService(serviceId, {
            ...nonSensitivePatch,
            ...secretPatch,
            ...(hasAllowWrite && !allowWrite ? { allowWrite: false } : {}),
          });
          shouldPushSync = true;
        } else if (hasAllowWrite && !allowWrite) {
          // Clear any lingering service-level `allowWrite: true` override on the gateway BEFORE committing unified config.
          try {
            updatedConn = await control.updateMcpService(serviceId, { allowWrite: false });
            clearedServiceAllowWrite = true;
            shouldPushSync = true;
          } catch (clearErr) {
            const errObj = clearErr as {
              status?: number;
              statusCode?: number;
              name?: string;
              code?: string;
              message?: string;
              cause?: { code?: string; message?: string; errors?: Array<{ code?: string }> };
            };
            const status = typeof errObj?.statusCode === "number" ? errObj.statusCode : errObj?.status;
            const code = errObj?.code ?? errObj?.cause?.code ?? errObj?.cause?.errors?.[0]?.code ?? "";
            const msg = typeof errObj?.message === "string" ? errObj.message : "";
            const causeMsg = typeof errObj?.cause?.message === "string" ? errObj.cause.message : "";
            const isTimeout =
              errObj?.name === "TimeoutError" ||
              errObj?.name === "AbortError" ||
              /^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(code) ||
              /timeout|timed out|aborted/i.test(`${msg} ${causeMsg}`);
            const isLocalConnectionRefused =
              status === undefined &&
              !isTimeout &&
              (code === "ECONNREFUSED" || /\b(?:ECONNREFUSED|bad port)\b/i.test(`${msg} ${causeMsg}`));
            if (status === 404 || isLocalConnectionRefused) {
              console.warn("[settingsMcp] 清除服务级 allowWrite 覆盖时网关未就绪，已保留统一配置变更:", serviceId, clearErr);
            } else {
              throw clearErr;
            }
          }
        }

        // 4. Commit non-sensitive MCP config (`allowWrite`, `enabled`, `url`, `description`) into unified config SSOT
        //    (McpHub projects committed unified config on read/rollback so rollbacks always take effect consistently).
        if (shouldCommitUnified) {
          try {
            await commitOrForwardSharedUnifiedConfig(ctx, {
              callerRole,
              headers: req.headers,
              buildInput: (committed) => {
                const domains: Partial<UnifiedConfigDomains> = {};
                if (hasAllowWrite) {
                  const nextAllowWrite = { ...committed.domains.permissions.allowWrite };
                  if (allowWrite) {
                    nextAllowWrite[serviceId] = true;
                  } else {
                    delete nextAllowWrite[serviceId];
                  }
                  domains.permissions = {
                    ...committed.domains.permissions,
                    allowWrite: nextAllowWrite,
                  };
                }
                if (hasNonSensitiveConnChange) {
                  const prevConn = committed.domains["entries-and-connections"].mcpConnections[serviceId];
                  const nextEnabled =
                    nonSensitivePatch.enabled !== undefined
                      ? nonSensitivePatch.enabled
                      : (updatedConn.enabled ?? prevConn?.enabled ?? true);
                  const rawNextUrl =
                    nonSensitivePatch.url !== undefined
                      ? nonSensitivePatch.url.trim()
                      : (prevConn?.url?.trim() ?? updatedConn.url?.trim());
                  const safeUrl =
                    rawNextUrl &&
                    rawNextUrl.length <= 512 &&
                    findPlaintextSecretViolation(rawNextUrl, `mcpConnections.${serviceId}.url`) === null
                      ? rawNextUrl
                      : prevConn?.url;
                  const rawNextDesc =
                    nonSensitivePatch.description !== undefined
                      ? nonSensitivePatch.description.trim()
                      : (prevConn?.description?.trim() ?? updatedConn.description?.trim());
                  const safeDesc =
                    rawNextDesc &&
                    rawNextDesc.length <= 240 &&
                    findPlaintextSecretViolation(rawNextDesc, `mcpConnections.${serviceId}.description`) === null
                      ? rawNextDesc
                      : undefined;
                  const transport =
                    updatedConn.transport === "http" ||
                    updatedConn.transport === "sse" ||
                    updatedConn.transport === "stdio"
                      ? updatedConn.transport
                      : (prevConn?.transport ?? "http");
                  const { description: _prevDesc, ...prevConnWithoutDesc } = prevConn ?? {};
                  const parsedConn = SharedMcpConnectionConfigSchema.safeParse({
                    ...prevConnWithoutDesc,
                    id: serviceId,
                    enabled: nextEnabled,
                    transport,
                    ...(safeUrl ? { url: safeUrl } : {}),
                    ...(safeDesc ? { description: safeDesc } : {}),
                  });
                  if (
                    parsedConn.success &&
                    findPlaintextSecretViolation(parsedConn.data, `mcpConnections.${serviceId}`) === null
                  ) {
                    domains["entries-and-connections"] = {
                      ...committed.domains["entries-and-connections"],
                      mcpConnections: {
                        ...committed.domains["entries-and-connections"].mcpConnections,
                        [serviceId]: parsedConn.data,
                      },
                    };
                  }
                }
                return {
                  baseRev: committed.current?.currentRev ?? 0,
                  domains,
                  summary: hasAllowWrite
                    ? allowWrite
                      ? `Update MCP allowWrite for ${serviceId}: true`
                      : `Reset MCP allowWrite for ${serviceId} to default`
                    : `Update MCP connection ${serviceId}`,
                };
              },
            });
          } catch (commitErr) {
            if (hasNonSensitiveConnChange || ((hasGatewayPatch || clearedServiceAllowWrite) && hasAllowWrite && !allowWrite)) {
              const revertPatch: Partial<P.GatewayMcpUpdateRequest> = {
                ...(nonSensitivePatch.enabled !== undefined ? { enabled: existingConn.enabled } : {}),
                ...(nonSensitivePatch.url !== undefined && existingConn.url ? { url: existingConn.url } : {}),
                ...(nonSensitivePatch.description !== undefined ? { description: existingConn.description ?? "" } : {}),
                ...(hasAllowWrite && !allowWrite && existingConn.allowWrite !== undefined
                  ? { allowWrite: existingConn.allowWrite }
                  : {}),
              };
              if (Object.keys(revertPatch).length > 0) {
                await control.updateMcpService(serviceId, revertPatch).catch((revertErr) => {
                  console.warn("[settingsMcp] unified config commit failed; revert gateway non-sensitive fields failed:", serviceId, revertErr);
                });
              }
            }
            throw commitErr;
          }
        }

        result = hasAllowWrite ? { ...updatedConn, allowWrite } : updatedConn;
      } else if (method === "POST") {
        if (sub === "oauth-start") {
          const body = P.GatewayMcpOAuthStartRequest.parse(data ?? {});
          const hasRelayCallback = Boolean(body.callbackUrl);
          const started = await control.startMcpOAuth(serviceId, hasRelayCallback ? body : undefined);
          if (!hasRelayCallback) {
            const { state: _state, redirectUri: _redirectUri, ...rest } = started;
            return rest;
          }
          return started;
        }
        if (sub === "logout") {
          result = await control.logoutMcpService(serviceId);
          recordExplicitMcpSecretDeletion(ctx.dir, serviceId);
          shouldPushSync = true;
        }
        if (sub === "probe") result = await control.probeMcpService(serviceId);
        if (sub === "reconnect") result = await control.reconnectMcpService(serviceId);
        if (sub === "align-remote") {
          const direct = control as unknown as { alignGatewayMcpRemote?: (id: string) => Promise<P.GatewayMcpConnection> };
          result = typeof direct.alignGatewayMcpRemote === "function"
            ? await direct.alignGatewayMcpRemote(serviceId)
            : await control.requireAccountGateway().alignGatewayMcpRemote(serviceId);
          shouldPushSync = true;
        }
      }
      if (result !== undefined) {
        ctx.publishGatewayMcp();
        if (shouldPushSync) {
          void triggerActiveCredentialSyncPush({ reason: "upsert" }).catch((err) => {
            console.warn("[settingsMcp] MCP 变更后触发同步失败:", err);
          });
        }
        return result;
      }
    } catch (error) {
      if (error instanceof UnifiedConfigError) return new OperationFailure(error);
      const isolated = isolateMcpGatewayFailure(error);
      if (isolated) return isolated;
      throw error;
    }
    throw httpError(404, "Not found");
  }
  if (section === "mcp" && id === "connections" && !sub) {
    if (!action && method === "GET") {
      const remote = await ctx.listGatewayConnections().catch((err) => {
        console.warn("获取网关 MCP 连接列表失败，已降级返回本机连接:", err);
        return [];
      });
      return [
        ...ctx.mcp.list().map((c) => ({ ...c, managedBy: "syn" })),
        ...remote.map((c,i) => ({ ...P.gatewayConnectionRow(c,i), managedBy: "gateway" })),
      ];
    }
    if (!action && method === "POST") {
      const c = ctx.mcp.create(data);
      req.setUndo({ kind: "custom", section: "mcp-create", id: c.id, updatedAt: c.updatedAt });
      req.versions(null, c, "mcp:" + c.id);
      return { ...c, managedBy: "syn" };
    }
    if (action === "probe" && method === "POST") {
      const { id: existing, ...candidate } = data;
      try {
        return await ctx.mcp.probeMcpConnection(candidate, existing);
      } catch (error) {
        const isolated = isolateMcpGatewayFailure(error);
        if (isolated) return isolated;
        throw error;
      }
    }
    if (action && method === "PATCH") {
      const before = ctx.mcp.list().find(c=>c.id === action);
      if (!before) throw httpError(404,"Unknown MCP connection");
      const storage = createModuleStorage(ctx.dir, "mcp");
      const snapshotId = randomUUID();
      withModuleFileLock(storage, "connections.json", () => {
        const sealed = storage.readJson("connections.json", sealedRow.array())?.find((c) => c.id === action);
        if (!sealed) throw httpError(404, "Unknown MCP connection");
        storage.writeJson(snapshotId + ".json", sealed);
        const snapEntries = fs
          .readdirSync(storage.dir, { withFileTypes: true })
          .filter((e) => e.isFile() && /^[0-9a-f-]{36}\.json$/i.test(e.name))
          .map((e) => {
            const p = path.join(storage.dir, e.name);
            return { p, mtimeMs: fs.lstatSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of snapEntries.slice(50)) fs.rmSync(stale.p, { force: true });
      });
      const c = ctx.mcp.update(action, data);
      req.setUndo({
        kind: "custom",
        section: "mcp-update",
        id: c.id,
        snapshotId,
        previousName: before.name,
        updatedAt: c.updatedAt,
      });
      req.versions(before, c, "mcp:" + c.id);
      return { ...c, managedBy: "syn" };
    }
    if (action && method === "DELETE") {
      const c = ctx.mcp.get(action);
      const sealed = createModuleStorage(ctx.dir, "mcp")
        .readJson("connections.json", sealedRow.array())
        ?.find((row) => row.id === action);
      if (!sealed) throw httpError(404, "Unknown MCP connection");
      // Letter-only encoding preserves opaque ciphertext through free-text trash redaction.
      const envelope = Buffer.from(JSON.stringify(sealed))
        .toString("hex")
        .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
      const item = ctx.trash.put({
        kind: "mcp",
        resourceId: c.id,
        title: c.name,
        deletedBy: req.auth.caller,
        payload: { envelope },
      });
      try {
        ctx.mcp.delete(action);
      } catch (error) {
        ctx.trash.permanentlyDelete(item.trashId);
        throw error;
      }
      req.setUndo({ kind: "trash-restore", trashId: item.trashId });
      ctx.bus.emit({ type: "trash-updated", trashId: item.trashId });
      req.versions(c, null, "mcp:" + c.id);
      return { ok: true };
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("settingsMcp", ["settings", "mcp"], handle);

const sealedRow = z.object({ id: z.uuid(), iv: z.string(), tag: z.string(), ciphertext: z.string() });
export function unpackConnection(snapshot: unknown) {
  const parsed = z.object({ envelope: z.string().regex(/^(?:[a-p]{2})+$/) }).safeParse(snapshot);
  if (!parsed.success) return sealedRow.parse(snapshot);
  const hex = parsed.data.envelope.replace(/[a-p]/g, (c) => (c.charCodeAt(0) - 97).toString(16));
  return sealedRow.parse(JSON.parse(Buffer.from(hex, "hex").toString()));
}
export function undoConnectionUpdate(dir: string, id: string, snapshotId: string) {
  const storage = createModuleStorage(dir, "mcp");
  const before = storage.readJson(z.uuid().parse(snapshotId) + ".json", sealedRow);
  if (!before || before.id !== id) throw httpError(409, "Invalid MCP snapshot");
  return withModuleFileLock(storage, "connections.json", () => {
    const rows = storage.readJson("connections.json", sealedRow.array()) ?? [];
    if (!rows.some((c) => c.id === id)) throw httpError(409, "MCP connection deleted");
    storage.writeJson(
      "connections.json",
      rows.map((c) => (c.id === id ? before : c)),
    );
  });
}

const opsCredentials = z.object({
  feishuWebhookUrl: z.string().optional(),
  feishuSigningSecret: z.string().optional(),
  sentryToken: z.string().optional(),
});
const sealedOps = z.object({ iv: z.string(), tag: z.string(), ciphertext: z.string() });
function opsKey(dir: string, store: ReturnType<typeof createModuleStorage>, existingCiphertext: boolean) {
  return loadOrCreateProtectedKey({ dataDir: dir, purpose: "kernel-ops-seal", scope: path.resolve(dir),
    legacyPointerPath: store.resolve("ops-secret.key"), existingCiphertext }).key;
}
function stampForOpsFile(target: string): string {
  try {
    const st = fs.statSync(target, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    return "missing";
  }
}
const opsCredsCache = new Map<
  string,
  { credStamp: string; keyStamp: string; feishuStamp: string; unavailable: boolean; value: z.infer<typeof opsCredentials> }
>();
function unsealOpsCredentials(dir: string): z.infer<typeof opsCredentials> {
  const store = createModuleStorage(dir, "ops");
  try {
    const box = store.readJson("credentials.json", sealedOps);
    if (!box) return {};
    const parsed = opsCredentials.parse(
      JSON.parse(unsealGcm(opsKey(dir, store, true), box).toString("utf8")),
    );
    registerRedactionSecrets([parsed.sentryToken, parsed.feishuSigningSecret].filter((v): v is string => Boolean(v)));
    return parsed;
  } catch {
    throw httpError(503, "Ops 凭据无法解封");
  }
}

export function readOpsCredentials(dir: string) {
  const resolved = path.resolve(dir);
  const store = createModuleStorage(dir, "ops");
  const notifStore = createModuleStorage(dir, "notifications");
  const credStamp = stampForOpsFile(store.resolve("credentials.json"));
  const keyStamp = stampForOpsFile(store.resolve("ops-secret.key"));
  const feishuStamp = stampForOpsFile(notifStore.resolve("feishu-secret.json"));
  const hit = opsCredsCache.get(resolved);
  if (hit && hit.credStamp === credStamp && hit.keyStamp === keyStamp && hit.feishuStamp === feishuStamp) {
    return { credentials: { ...hit.value }, credentialsUnavailable: hit.unavailable };
  }
  const unifiedFeishu = readUnifiedFeishuSecret(dir);
  try {
    const rawOps = unsealOpsCredentials(dir);
    const value: z.infer<typeof opsCredentials> = {
      ...(rawOps.sentryToken ? { sentryToken: rawOps.sentryToken } : {}),
      ...(unifiedFeishu?.webhookUrl
        ? { feishuWebhookUrl: unifiedFeishu.webhookUrl }
        : rawOps.feishuWebhookUrl
          ? { feishuWebhookUrl: rawOps.feishuWebhookUrl }
          : {}),
      ...(unifiedFeishu?.signingSecret
        ? { feishuSigningSecret: unifiedFeishu.signingSecret }
        : rawOps.feishuSigningSecret
          ? { feishuSigningSecret: rawOps.feishuSigningSecret }
          : {}),
    };
    const nextCredStamp = stampForOpsFile(store.resolve("credentials.json"));
    const nextKeyStamp = stampForOpsFile(store.resolve("ops-secret.key"));
    const nextFeishuStamp = stampForOpsFile(notifStore.resolve("feishu-secret.json"));
    if (opsCredsCache.size >= 32 && !opsCredsCache.has(resolved)) {
      const oldest = opsCredsCache.keys().next().value;
      if (oldest !== undefined) opsCredsCache.delete(oldest);
    }
    opsCredsCache.set(resolved, {
      credStamp: nextCredStamp,
      keyStamp: nextKeyStamp,
      feishuStamp: nextFeishuStamp,
      unavailable: false,
      value,
    });
    return { credentials: { ...value }, credentialsUnavailable: false };
  } catch {
    const fallback: z.infer<typeof opsCredentials> = {
      ...(unifiedFeishu?.webhookUrl ? { feishuWebhookUrl: unifiedFeishu.webhookUrl } : {}),
      ...(unifiedFeishu?.signingSecret ? { feishuSigningSecret: unifiedFeishu.signingSecret } : {}),
    };
    opsCredsCache.set(resolved, { credStamp, keyStamp, feishuStamp, unavailable: true, value: fallback });
    return { credentials: fallback, credentialsUnavailable: true };
  }
}
export function updateOpsConfigWithSnapshot(dir: string, input: unknown, settingsManager = new SettingsManager(dir)) {
  const parsed = P.OpsConfigUpdate.safeParse(input);
  if (!parsed.success) throw httpError(400, "Ops 配置无效");
  const { feishuWebhookUrl, feishuSigningSecret, sentryToken, ...patch } = parsed.data;
  const store = createModuleStorage(dir, "ops");
  let warning: string | undefined;
  const { snapshotId } = settingsManager.updateOpsSection(
    (currentOps) => {
      const fields: Record<string, unknown> = { ...currentOps, ...patch };
      for (const [key, value] of Object.entries(fields)) if (value === null) delete fields[key];
      const next = P.OpsSettings.parse(fields);
      const { credentials: previous, credentialsUnavailable } = readOpsCredentials(dir);
      const changingOpsSecret = sentryToken !== undefined;

      const credentials = { ...previous };
      for (const [key, value] of Object.entries({ feishuWebhookUrl, feishuSigningSecret, sentryToken })) {
        if (value === null) delete credentials[key as keyof typeof credentials];
        else if (value !== undefined) credentials[key as keyof typeof credentials] = value;
      }
      const publicText = JSON.stringify(next);
      if ([...Object.values(previous), ...Object.values(credentials)].some((v) => v && publicText.includes(v)))
        throw httpError(400, "公开配置含凭据");
      try {
        assertPublishable(publicText);
        for (const field of [
          next.komariUrl,
          next.uptimeKumaUrl,
          next.backupLogPath,
          ...(next.watchedDomains ?? []),
        ])
          if (field) assertSafeTarget(field);
      } catch {
        throw httpError(400, "Ops 配置含受限目标或敏感信息");
      }
      const settingsPath = store.resolve("credentials.json");
      if (credentialsUnavailable && changingOpsSecret && fs.existsSync(settingsPath)) {
        const raw = readProtectedFile(safePath(settingsPath));
        if (!raw) throw httpError(409, "无法备份原凭据");
        fs.writeFileSync(store.resolve("credentials.corrupt-" + randomUUID() + ".json"), raw, {
          flag: "wx",
          mode: 0o600,
        });
        warning = "原密文已备份，未重新填写的凭据已清空";
      }
      return next;
    },
    () => {
      try {
        if (feishuWebhookUrl !== undefined || feishuSigningSecret !== undefined) {
          if (feishuWebhookUrl === null) {
            deleteUnifiedFeishuSecret(dir);
          } else {
            const existing = readUnifiedFeishuSecret(dir);
            let legacySigningSecret: string | undefined;
            if (feishuSigningSecret === undefined && !existing?.signingSecret) {
              try {
                legacySigningSecret = unsealOpsCredentials(dir).feishuSigningSecret;
              } catch {
                legacySigningSecret = undefined;
              }
            }
            const nextUrl = feishuWebhookUrl ?? existing?.webhookUrl;
            const nextSigning =
              feishuSigningSecret === null
                ? undefined
                : feishuSigningSecret !== undefined
                  ? feishuSigningSecret
                  : (existing?.signingSecret ?? legacySigningSecret);
            if (nextUrl) {
              writeUnifiedFeishuSecret(dir, {
                webhookUrl: nextUrl,
                ...(nextSigning ? { signingSecret: nextSigning } : {}),
              });
            } else if (feishuSigningSecret === null) {
              deleteUnifiedFeishuSecret(dir);
            }
          }
        }
        if (patch.feishuEnabled !== undefined) {
          syncFeishuEnabledConfig(dir, patch.feishuEnabled);
        }
        if (sentryToken !== undefined) {
          let rawOps: z.infer<typeof opsCredentials> = {};
          try {
            rawOps = unsealOpsCredentials(dir);
          } catch {
            rawOps = {};
          }
          const nextOps: z.infer<typeof opsCredentials> = {};
          const nextSentry = sentryToken === null ? undefined : sentryToken ?? rawOps.sentryToken;
          if (nextSentry) nextOps.sentryToken = nextSentry;
          // Preserve un-migrated signingSecret when no webhookUrl exists yet to migrate into unified Feishu store
          if (
            feishuWebhookUrl === undefined &&
            feishuSigningSecret === undefined &&
            !readUnifiedFeishuSecret(dir) &&
            rawOps.feishuSigningSecret
          ) {
            nextOps.feishuSigningSecret = rawOps.feishuSigningSecret;
          }
          const settingsPath = store.resolve("credentials.json");
          store.ensure();
          if (!Object.keys(nextOps).length) {
            fs.rmSync(settingsPath, { force: true });
          } else {
            const key = opsKey(dir, store, fs.existsSync(settingsPath));
            registerRedactionSecrets([nextOps.sentryToken, nextOps.feishuSigningSecret].filter((v): v is string => Boolean(v)));
            const { nonceB64, tagB64, dataB64 } = sealGcm(key, JSON.stringify(nextOps));
            store.writeJson("credentials.json", {
              iv: nonceB64,
              tag: tagB64,
              ciphertext: dataB64,
            });
          }
        }
        opsCredsCache.delete(path.resolve(dir));
      } catch (error) {
        opsCredsCache.delete(path.resolve(dir));
        throw error;
      }
    },
  );
  return { warning, snapshotId };
}

export function updateOpsConfig(dir: string, input: unknown, settingsManager?: SettingsManager) {
  return updateOpsConfigWithSnapshot(dir, input, settingsManager).warning;
}

const PLAINTEXT_SECRET_HINT_RE =
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----|\b(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|sshpass)\s*[:=]\s*\S+|(?:密码|私钥|口令)\s*[:：=]\s*\S+/i;
const RESERVED_LOCAL_MACHINE_IDS = new Set(["mac", "win-wsl", "windows-tasks"]);

function deriveRemoteMachineId(
  input: Pick<P.OpsRemoteMachineInput, "id" | "host" | "name">,
  existingIds: ReadonlySet<string>,
): string {
  if (input.id) return input.id;
  const hostWithoutUser = input.host.replace(/^[^@]+@/, "");
  const hostNoPort = hostWithoutUser.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/:[1-9]\d{0,4}$/, "");
  const rawBase = hostNoPort || input.name;
  let slug = rawBase
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 48);
  if (!slug || RESERVED_LOCAL_MACHINE_IDS.has(slug)) {
    slug = "server";
  }
  if (!existingIds.has(slug)) return slug;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${slug.slice(0, 56)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `server-${randomUUID().slice(0, 8)}`;
}

function assertRemoteMachineSafe(dir: string, machine: P.OpsRemoteMachine): void {
  const fieldsToCheck = [
    machine.id,
    machine.name,
    machine.host,
    machine.fallbackHost,
    machine.note,
    ...(machine.aliases ?? []),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const serialized = JSON.stringify(machine);
  if (fieldsToCheck.some((value) => PLAINTEXT_SECRET_HINT_RE.test(value))) {
    throw httpError(400, "服务器配置禁止填写明文密码、私钥或 Token，请使用 ~/.ssh/config 托管凭据");
  }
  const { credentials } = readOpsCredentials(dir);
  if (Object.values(credentials).some((secret) => secret && serialized.includes(secret))) {
    throw httpError(400, "服务器配置包含敏感凭据，已拒绝写入");
  }
  try {
    assertPublishable(serialized);
    for (const value of fieldsToCheck) assertSafeTarget(value);
  } catch {
    throw httpError(400, "服务器配置含受限凭据路径或敏感信息，已拒绝写入");
  }
}

/** List configured remote servers in `settings.json -> ops.remoteMachines` without touching credentials. */
export function listRemoteMachines(dir: string): P.OpsRemoteMachine[] {
  const settings = loadRuntimeSettings(dir);
  return [...(settings.ops?.remoteMachines ?? [])];
}

/** Atomically add or update one remote server entry in `ops.remoteMachines` with validation and undo snapshot. */
export function upsertRemoteMachineWithSnapshot(
  dir: string,
  input: unknown,
  settingsManager = new SettingsManager(dir),
): P.OpsRemoteMachineUpsertResponse & { snapshotId: string } {
  const parsed = P.OpsRemoteMachineInputSchema.safeParse(input);
  if (!parsed.success) {
    const firstMsg = parsed.error.issues[0]?.message || "服务器参数无效";
    throw httpError(400, firstMsg);
  }
  const data = parsed.data;
  let savedMachine!: P.OpsRemoteMachine;
  let savedList: P.OpsRemoteMachine[] = [];
  let created = false;
  const { snapshotId } = settingsManager.updateOpsSection((currentOps) => {
    const currentList = z.array(P.OpsRemoteMachineSchema).catch([]).parse(currentOps.remoteMachines ?? []);
    const existingIds = new Set(currentList.map((m) => m.id));
    const targetId = deriveRemoteMachineId(data, existingIds);
    const existingIdx = currentList.findIndex((m) => m.id === targetId);
    const existing = existingIdx >= 0 ? currentList[existingIdx] : undefined;
    created = existingIdx < 0;

    const nextFallback =
      data.fallbackHost === null || data.fallbackHost === ""
        ? undefined
        : data.fallbackHost !== undefined
          ? data.fallbackHost
          : existing?.fallbackHost;
    const nextNote =
      data.note === null || data.note === ""
        ? undefined
        : data.note !== undefined
          ? data.note
          : existing?.note;
    const nextAliases =
      data.aliases !== undefined
        ? data.aliases.length > 0
          ? [...new Set(data.aliases)]
          : undefined
        : existing?.aliases;

    const nextMachine: P.OpsRemoteMachine = P.OpsRemoteMachineSchema.parse({
      id: targetId,
      name: data.name,
      host: data.host,
      ...(nextFallback ? { fallbackHost: nextFallback } : {}),
      ...(nextAliases?.length ? { aliases: nextAliases } : {}),
      ...(nextNote ? { note: nextNote } : {}),
    });
    assertRemoteMachineSafe(dir, nextMachine);

    const nextList = [...currentList];
    if (existingIdx >= 0) {
      nextList[existingIdx] = nextMachine;
    } else {
      nextList.push(nextMachine);
    }
    const nextOps = P.OpsSettings.parse({ ...currentOps, remoteMachines: nextList });
    savedMachine = nextMachine;
    savedList = nextList;
    return nextOps;
  });
  return { machine: savedMachine, machines: savedList, created, snapshotId };
}

/** Atomically remove one remote server entry by ID from `ops.remoteMachines` with undo snapshot. */
export function deleteRemoteMachineWithSnapshot(
  dir: string,
  rawId: unknown,
  settingsManager = new SettingsManager(dir),
): P.OpsRemoteMachineDeleteResponse & { snapshotId: string } {
  const parsed = P.OpsRemoteMachineDeleteRequest.safeParse(
    typeof rawId === "string" ? { id: rawId } : rawId,
  );
  if (!parsed.success) {
    throw httpError(400, parsed.error.issues[0]?.message || "服务器 ID 无效");
  }
  const targetId = parsed.data.id;
  let savedList: P.OpsRemoteMachine[] = [];
  const { snapshotId } = settingsManager.updateOpsSection((currentOps) => {
    const currentList = z.array(P.OpsRemoteMachineSchema).catch([]).parse(currentOps.remoteMachines ?? []);
    if (!currentList.some((m) => m.id === targetId)) {
      throw httpError(404, `未找到服务器：${targetId}`);
    }
    const nextList = currentList.filter((m) => m.id !== targetId);
    const nextOps = P.OpsSettings.parse({ ...currentOps, remoteMachines: nextList });
    savedList = nextList;
    return nextOps;
  });
  return { removedId: targetId, machines: savedList, snapshotId };
}
