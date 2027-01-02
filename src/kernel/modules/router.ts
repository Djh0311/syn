import { guardThreadWorktree } from "../gitWorktree";
import { collectDescendantSubagents } from "../domains/sessionsDomain";
import { serveProjectMedia } from "./conversations";
import { isNodeFilesMediaPath, isReadOnlyFileResolvePath, serveNodeMedia } from "./projectFilesRoutes";
import { kernelSnapshot } from "./core";
import { replayQuery } from "./notifications";
import type { KernelContext, DomainRequest } from "./context";
import type { ModuleHost } from "../moduleHost";
import type { CapabilityDefinition } from "../capabilityRegistry";
import { OperationFailure } from "./domain";
import { domains, domainFor } from "./domains";
import { buildCapabilityEnvelope } from "../domains/capabilitySpine";
import type { ChannelKind } from "../../shared/contracts/domains";
import { AsyncLocalStorage } from "node:async_hooks";
import { capabilityTools as workbench } from "../capabilityCatalog";
import { redactSecrets } from "../../shared/redaction";
import {
  assertNotKillingPoracodeHost,
  atAccountTarget,
  digestArgs,
  GavelRequiredError,
} from "../gavelGate";
import { readCapabilityCatalog } from "./machines";
import { assertMachineWritable, assertNotRedline, RedlineBlockedError, guardAccount } from "../../infra/gateway/redlineGate";
import { type UndoSpec } from "../auditStore";
import { getAppVersion } from "../../shared/serviceUnit";
import { RemoteKernelClient } from "../../shared/remoteClient";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { isReadOnlyMachine } from "../config";
import { CURRENT_DB_SCHEMA_VERSION, httpError } from "../db";
import { assertOwnerPersonalAction } from "../agent/userOriginPolicy";
import { kbVersions } from "../memory/markdownStore";
import { MarkdownStore } from "../memory";
import {
  computeKernelEntryIdentity, parseCatalogQuery,
  registerGavelOrigin, registerRouterCapabilities,
  type RouterCallContext,
} from "./routerCapabilities";
import { isWslPathNegativelyCached } from "../nodeFileLocator";
import {
  attachVerifiedCommandDigest, buildFrozenGavelReplayContext, fixedCapabilityGavelCategory,
  hasProtectedMemoryRevertFile, isDesktopDirectPersonalEdit, isProfileOnlyMemoryRevert,
  isReadOnlyOpsCapabilityCall, resolveHarnessVerifyRunTarget, resolveOriginalDesktopGavelFlags, resolveRouterGavelDecision,
} from "./routerGavel";
import { readGatewayStorageId } from "../gateway/ownGatewayBackend";
import { buildPatchRowUndoSpec, handleCustomAuditUndo } from "./routerUndo";

// N-14: capture the answering process identity when this module is loaded.  The
// first /api/health request must never influence which file is being reported.
const kernelEntryIdentity = computeKernelEntryIdentity();
export async function readRequestBody(req: http.IncomingMessage, limit = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch {
    throw httpError(400, "Invalid JSON");
  }
}
export async function createRouter(ctx: KernelContext, host: ModuleHost<KernelContext>) {
  const { saveDeleted, db, machine, dir, config, gavel, audit, trash, capabilities, bus, resources, bots, nodeConfigs, nodeStatus, started, changes, upgradeHealth, configSnapshot } = ctx;
  type MemoryWrite = ReturnType<MarkdownStore["applyBatchChanges"]>;
  const calls = new AsyncLocalStorage<RouterCallContext>();
  const current = () => calls.getStore()!;
  registerGavelOrigin(ctx, current);
  function receipt(
    capabilityId: string,
    undoSpec?: UndoSpec,
    snapshotId?: string,
    versions?: { beforeVersion: string; afterVersion: string; target: string },
    meta?: DomainRequest["auditMeta"],
  ) {
    const { auth, options } = current();
    const value = audit.record({
      ...versions,
      ...(meta?.target !== undefined ? { target: meta.target } : {}),
      ...(meta?.paramsPreview !== undefined ? { paramsPreview: meta.paramsPreview } : {}),
      ...(meta?.status !== undefined ? { status: meta.status } : {}),
      ...(meta?.error !== undefined ? { error: meta.error } : {}),
      capabilityId,
      moduleId: catalogById.get(capabilityId)?.moduleId ?? "kernel",
      caller: auth.caller,
      tokenId: auth.tokenId,
      summary:
        meta?.summary ??
        (capabilityId === "ops_config_update" ? "Ops 配置已更新，撤销只恢复公开配置" : capabilityId),
      undoSpec,
      snapshotId,
      trashId: undoSpec?.kind === "trash-restore" ? undoSpec.trashId : undefined,
      idempotencyKey: options.idempotencyKey,
      gavelTicketId: options.gavelTicketId,
    });
    bus.emit({ type: "audit-recorded", record: audit.get(value.auditId)! });
    return { ...value, ...versions, ...(meta?.target !== undefined ? { target: meta.target } : {}) };
  }
  function stripDesktopUiHeader(headers: http.IncomingHttpHeaders, markInternal = true): http.IncomingHttpHeaders {
    const next: http.IncomingHttpHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "x-syn-desktop-ui") continue;
      next[key] = value;
    }
    if (markInternal) next["x-syn-internal-capability"] = "1";
    return next;
  }
  class KernelActions extends RemoteKernelClient {
    override async request<T>(pathname: string, schema: z.ZodType<T>, init: RequestInit = {}) {
      const store = calls.getStore();
      const rawHeaders = store?.headers ?? {};
      const inheritedHeaders = store?.directRoute ? rawHeaders : stripDesktopUiHeader(rawHeaders);
      const result = await dispatch(
        new URL(pathname, "http://localhost"),
        init.method ?? "GET",
        JSON.parse(String(init.body ?? "{}")),
        inheritedHeaders,
        undefined,
        true,
      ).catch((error) => {
        if (error.moduleId && (error.status === 503 || error.statusCode === 503))
          throw Object.assign(httpError(424, "Module dependency unavailable"), { cause: error });
        throw error;
      });
      // Preserve handled upstream failures so outer capability guards don't trip module degradation.
      if (result instanceof OperationFailure) throw result;
      // Match the HTTP response body, including omission of undefined optional fields.
      const body = result === undefined ? undefined : JSON.parse(JSON.stringify(result));
      const parsed = schema.parse(body);
      if (parsed && typeof parsed === "object") {
        if (body?.receipt) Object.assign(parsed, { receipt: body.receipt });
        if (body?.jobId) Object.assign(parsed, { jobId: body.jobId });
      }
      return parsed;
    }
  }
  const local = new KernelActions("http://localhost");
  const resolveGavelDecision = (id: string, input: Record<string, unknown>) =>
    resolveRouterGavelDecision({ ctx, db, audit, getCallState: () => calls.getStore() }, id, input);
  const category = async (id: string, input: Record<string, unknown>) =>
    (await resolveGavelDecision(id, input))?.category;
  const definitions = ctx.definitions;
  function register<S extends z.ZodType, R>(definition: CapabilityDefinition<S, R>) {
    definitions.push(definition as CapabilityDefinition);
  }
  registerRouterCapabilities({
    ctx,
    dir,
    local,
    register,
    resolveGavelDecision,
    current,
    runWithCall: (call, fn) => calls.run(call, fn),
    dispatch,
    receipt,
  });
  for (const domain of domains) {
    if (isReadOnlyMachine(dir)) {
      host.register({...domain,init:domain.id === "memory" ? () => ctx.initializeMemory() :
        domain.id === "workflows" ? () => ctx.initializeMarkdown() : undefined});
    } else host.register(domain);
  }
  await host.initAll(ctx);
  const activeModuleIds = new Set(host.listModuleStates().map((m) => m.id));
  const orphanDefinitions = definitions.filter((def) => !activeModuleIds.has(def.moduleId));
  if (orphanDefinitions.length > 0) {
    const details = orphanDefinitions.map((d) => `${d.id}(moduleId=${d.moduleId})`).join(", ");
    throw new Error(`Orphan capability definition(s) bound to unregistered moduleId: ${details}`);
  }
  const catalogById = new Map(definitions.map((c) => [c.id, c]));
  const recoveries = new Map<string, Promise<P.ModuleState>>();
  async function recoverModule(id: string) {
    if (!ctx.modules().some((m) => m.id === id)) throw httpError(404, "Unknown module");
    const pending = recoveries.get(id);
    if (pending) return pending;
    const recovery = host.recoverModule(id, ctx).then(() => ctx.modules().find((m) => m.id === id)!);
    recoveries.set(id, recovery);
    try {
      return await recovery;
    } finally {
      recoveries.delete(id);
    }
  }
  async function invoke(
    id: string,
    input: Record<string, unknown>,
    depth = 0,
  ): Promise<{ result: unknown; idempotentReplay: boolean; receipt?: P.ActionReceipt }> {
    const targetDef = definitions.find((d) => d.id === id);
    const effectiveMutating = targetDef
      ? targetDef.isMutating
        ? targetDef.isMutating(input)
        : targetDef.mutating
      : false;
    if (id === "recover_module" || effectiveMutating) assertMachineWritable(isReadOnlyMachine(ctx.dir));
    if (id === "recover_module" && !ctx.healthy("core")) {
      const target = z.object({ id: z.string().min(1) }).parse(input);
      const finish = ctx.switchGuard.beginWrite();
      try { return { result: await recoverModule(target.id), idempotentReplay: false }; }
      finally { finish(); }
    }
    if (id === "confirm_gavel_ticket") throw httpError(403, "落槌只能在桌面界面确认");
    if (id === "issue_token") assertOwnerPersonalAction({ caller: current().auth.caller, headers: current().headers, viaCapability: !current().directRoute }, "签发访问口令");
    if (depth > 8) throw httpError(400, "Too many nested invocations");
    if (id === "invoke_capability")
      return invoke(
        z.string().parse(input.id),
        z.record(z.string(), z.unknown()).parse(input.input ?? {}),
        depth + 1,
      );
    if (id === "invoke_command") {
      const command = P.InvokeCommandRequest.parse(input);
      const inner = await invoke(command.commandId, command.input ?? {}, depth + 1);
      return { ...inner, result: { ok: true, result: inner.result } };
    }
    const owner = definitions.find((d) => d.id === id)?.moduleId;
    if (owner && host.listModuleStates().some((s) => s.id === owner && s.status === "degraded"))
      await host.runGuarded(owner, () => {});
    if (!catalogById.has(id)) throw Object.assign(httpError(404, "Unknown capability"), { code: "CAPABILITY_NOT_FOUND" });
    const moduleAlias: Record<string, string> = {
      "overview.refresh": "refresh_overview",
      "memory.distill": "distill_thread",
    };
    if (Object.hasOwn(moduleAlias, id)) return invoke(moduleAlias[id], input, depth + 1);
    if (/^toolbox\.(start|run|stop)$/.test(id)) return invoke(id.slice(8) + "_tool", input, depth + 1);
    // Resolve invoke_command / invoke_capability first. Plain reads can overlap a
    // switch, while a plan which stages an installation package is a write.
    const finish = effectiveMutating && id !== "fleet_upgrade_execute" && !current().directRoute
      ? ctx.switchGuard.beginWrite() : undefined;
    const call = { ...current(), originInput: input, capabilityId: id, consumedGavel: false };
    return calls.run(call, async () => {
      if(id==="gateway_account_delete"){
        const {agent,email}=P.GatewayAccountInputs.delete.parse(input);
        guardAccount(agent,email);
        await ctx.control.resolveAccountTarget();
        const list=await ctx.control.accountAdmin.listAccounts();
        const target=list.accounts.find(a=>a.agent===agent.replace(/^plugin:/,"").replace(/^agy$/,"antigravity") && a.email.toLowerCase()===email.toLowerCase());
        if(target && !target.canManage)throw new RedlineBlockedError("claude_team");
        if (!target) throw httpError(409,"账号已变化，请刷新");
      }
      const headers = call.headers ?? {};
      const manusContext = id === "manus_submit" || id === "manus_status" || id === "manus_config_get" || id === "manus_download"
        ? {
            manusOriginProof: z.string().max(1024).optional().parse(headers["x-syn-manus-origin"]),
            manusTargetOrigin: z.string().max(2048).optional().parse(headers["x-syn-manus-target"]),
            manusTargetNode: z.string().max(256).optional().parse(headers["x-syn-manus-node"]),
            manusConnection: z.string().max(128).optional().parse(headers["x-syn-manus-connection"]),
          }
        : undefined;
      const { originalDesktopUiAuthorized, originalDirectRoute, originalOwnerActionDenied } = resolveOriginalDesktopGavelFlags(call);
      const originThreadId =
        (typeof headers["x-syn-origin-thread-id"] === "string" && headers["x-syn-origin-thread-id"].trim()) ||
        (typeof headers["x-syn-thread-id"] === "string" && headers["x-syn-thread-id"].trim()) ||
        undefined;
      const invokeCtx = { ...call.options, authCaller: call.options.authCaller ?? call.auth.caller, ...(originThreadId ? { originThreadId } : {}), ...manusContext, ...(id === "ops_service_logs" ? { idempotencyKey: undefined } : {}), desktopUiAuthorized: originalDesktopUiAuthorized, directRoute: originalDirectRoute, ownerActionDenied: originalOwnerActionDenied };
      const response = await capabilities.invoke(id, input, invokeCtx);
      let result = response.result as Record<string, unknown>;
      if (id === "issue_token" && call.issued) result = { ...result, token: call.issued };
      if (id === "list_capabilities") return { ...response, result: capabilities.listCapabilities() };
      // An acceptance receipt is deliberately not an ActionReceipt (no mutation yet).
      return { ...response, result, receipt: P.PendingMemoryJob.safeParse(result).success ? undefined : result?.receipt as P.ActionReceipt | undefined };
    }).finally(finish);
  }
  function readOnlyFileResolve(url: URL, method: string) {
    return (
      method === "POST" &&
      (isReadOnlyFileResolvePath(url.pathname) ||
        /^\/api\/projects\/[^/]+\/harness-template\/preview$/.test(url.pathname))
    );
  }
  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost"),
      method = req.method ?? "GET";
    if (url.pathname === "/api/health" && method === "GET") {
      return {
        ok: true,
        version: getAppVersion(),
        ...upgradeHealth(),
        dbSchemaVersion: CURRENT_DB_SCHEMA_VERSION,
        pid: process.pid,
        ...(kernelEntryIdentity.entrySha256 ? { entrySha256: kernelEntryIdentity.entrySha256 } : {}),
        ...(kernelEntryIdentity.entryPath ? { entryPath: kernelEntryIdentity.entryPath } : {}),
        launcher: kernelEntryIdentity.launcher,
        machine,
        epoch: bus.epoch,
        seq: bus.seq,
        uptimeMs: Date.now() - started,
        protocolVersion: 1,
      };
    }
    if (method === "POST" && /^\/api\/governance\/audit\/[^/]+\/undo$/.test(url.pathname))
      url.pathname = url.pathname.replace("/governance", "");
    const alignDocsRoute = method === "POST" && /^\/api\/projects\/([^/]+)\/harness-align-docs$/.exec(url.pathname);
    if (alignDocsRoute) {
      url.pathname = `/api/projects/${alignDocsRoute[1]}/harness-plan/align-docs`;
    }
    const isMediaMethod = method === "GET" || method === "HEAD";
    const media = isMediaMethod && /^\/api\/projects\/([^/]+)\/files\/media$/.exec(url.pathname);
    if (isMediaMethod && isNodeFilesMediaPath(url.pathname)) { if (ctx.closing) throw httpError(503, "Kernel shutting down"); await host.runGuarded("conversations", () => {}); return serveNodeMedia(ctx, url, req.headers.range, res); }
    if (media) {
      if (ctx.closing) throw httpError(503, "Kernel shutting down");
      await host.runGuarded("conversations", () => {});
      return serveProjectMedia(ctx, media[1], url, req.headers.range, res);
    }
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const initialAuth = config.authStore.authenticate(token);
    if (!initialAuth) throw httpError(401, "Unauthorized");
    const hasBody = ["POST", "PATCH", "PUT", "DELETE"].includes(method);
    const data = hasBody
      ? await readRequestBody(
          req,
          /^\/api\/projects\/[^/]+\/attachments$/.test(url.pathname)
            ? 16 * 1024 * 1024
            : undefined,
        )
      : {};
    const auth = hasBody ? config.authStore.authenticate(token) : initialAuth;
    if (!auth) throw httpError(401, "Revoked");
    if (ctx.closing) throw httpError(503, "Kernel shutting down");
    const options = {
      caller: auth.tokenId,
      gavelTicketId: z
        .string()
        .optional()
        .parse(req.headers["x-gavel-ticket"] ?? data?.gavelTicketId),
      idempotencyKey: z
        .string()
        .optional()
        .parse(req.headers["x-idempotency-key"] ?? data?.idempotencyKey),
    };
    if (data === null || typeof data !== "object" || Array.isArray(data))
      throw httpError(400, "Expected object");
    delete data.gavelTicketId;
    delete data.idempotencyKey;
    const match = method === "POST" && /^\/api\/capabilities\/([^/]+)\/invoke$/.exec(url.pathname);
    const isCommandInvoke = method === "POST" && /^\/api\/commands\/invoke\/?$/.test(url.pathname);
    const isWork = hasBody && !match && !isCommandInvoke && !(method === "POST" && /^\/api\/gavel\/[^/]+\/(?:confirm|reject)$/.test(url.pathname))
      && !["/api/ws-ticket", "/api/threads/wait"].includes(url.pathname) && !readOnlyFileResolve(url, method);
    const finishWrite = isWork ? ctx.switchGuard.beginWrite() : undefined;
    const requestAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded && !requestAbort.signal.aborted) {
        requestAbort.abort();
      }
    };
    if (res.destroyed || req.socket?.destroyed) requestAbort.abort();
    else res.once("close", onClose);
    const callHeaders = ["desktop", "desktop_ui", "remote"].includes(auth.caller) ? req.headers : stripDesktopUiHeader(req.headers, false);
    try {
      const response = await calls.run(
        { auth, options: { ...options, signal: requestAbort.signal }, headers: callHeaders },
        async () => {
        if (
          method === "GET" &&
          url.pathname === "/api/modules" &&
          ctx.modules().some((m) => m.id === "core" && m.status === "degraded")
        )
          return ctx.modules();
        if (match) {
          const id = decodeURIComponent(match[1]);
          if (Object.hasOwn(P.gatewayControlCapabilities, id) || id === "invoke_capability" || id === "invoke_command")
            res.setHeader("cache-control", "no-store");
          current().headers = stripDesktopUiHeader(current().headers ?? {});
          return invoke(id, data.input ?? {});
        }
        if (isCommandInvoke) {
          res.setHeader("cache-control", "no-store");
          current().headers = stripDesktopUiHeader(current().headers ?? {});
          return (await invoke("invoke_command", data)).result;
        }
        const direct = directCapability(url, method, data);
        const readOnlyOpsDirect = direct ? isReadOnlyOpsCapabilityCall(direct.id, direct.input, true) : false;
        if (!readOnlyFileResolve(url, method) && !readOnlyOpsDirect && method !== "GET" && direct?.id !== "gateway_accounts_migrate_verify" && !["/api/ws-ticket","/api/threads/wait"].includes(url.pathname)) assertMachineWritable(isReadOnlyMachine(dir));
        if (direct) {
          if (Object.hasOwn(P.gatewayControlCapabilities, direct.id)) res.setHeader("cache-control", "no-store");
          current().directRoute = true;
          return (await invoke(direct.id, direct.input)).result;
        }
        const result = await dispatch(url, method, data, callHeaders, res, false, requestAbort.signal);
        return result;
      });
      const maybeJob = response?.result ?? response;
      if (maybeJob && typeof maybeJob === "object" && "jobId" in maybeJob && P.PendingMemoryJob.safeParse(maybeJob).success)
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(response));
      return response;
    } finally {
      finishWrite?.();
      res.off("close", onClose);
    }
  }
  function directCapability(url: URL, method: string, data: Record<string, unknown>) {
    const [, base, section, id, action, sub, last] = url.pathname.split("/");
    if (base !== "api") return;
    for (const [capability, spec] of Object.entries(P.gatewayControlCapabilities)) {
      if (method !== spec.method) continue;
      const serviceRoute = spec.route.includes(":id");
      if (url.pathname === (serviceRoute ? spec.route.replace(":id", action ?? "") : spec.route) && (!serviceRoute || action)) {
        const input = serviceRoute ? { ...data, serviceId: action } :
          capability === "gateway_sync_apply" && !Object.hasOwn(data, "bundle") ? { bundle: data } : data;
        return { id: capability, input };
      }
    }
    const morningRoute: Record<string, string> = {
      "POST /api/memory/project-facts": "record_project_fact", "GET /api/memory/distill/materials": "list_distill_materials",
      "GET /api/memory/distill/digest": "get_distill_digest", "GET /api/overview/morning-report": "get_morning_report",
      "POST /api/overview/morning-report/undo": "undo_morning_change", "POST /api/overview/morning-report/decide": "decide_morning_item",
      "POST /api/overview/morning-report/instruct": "instruct_morning_item", "POST /api/overview/morning-report/instruct-batch": "instruct_morning_batch",
    };
    const morning=morningRoute[method+" "+url.pathname];
    if(morning) return {id:morning,input:method==="GET"?Object.fromEntries(url.searchParams):data};
    if (
      section === "memory" &&
      id === "distill" &&
      action === "items" &&
      sub &&
      last === "resolve" &&
      method === "POST" &&
      url.pathname.split("/").length === 7
    ) {
      return { id: "resolve_distill_item", input: { ...data, itemId: decodeURIComponent(sub) } };
    }
    if (section === "ops" && !sub && !last) {
      const resource =
        id === "devices" && action
          ? "devices/:id"
          : id === "remote-machines" && action
            ? "remote-machines/:id"
            : [id, action].filter(Boolean).join("/");
      const capability = P.opsRoutes[method + " " + resource];
      if (capability) {
        const decodedId = action ? decodeURIComponent(action) : "";
        const input =
          resource === "devices/:id"
            ? { id: decodedId }
            : resource === "remote-machines/:id"
              ? method === "DELETE"
                ? { id: decodedId }
                : { ...(data && typeof data === "object" ? data : {}), id: decodedId }
              : method === "GET"
                ? Object.fromEntries(url.searchParams)
                : data;
        return { id: capability, input };
      }
    }
    if(method==="POST" && section==="gateway" && id==="routing" && ["order","first"].includes(action))
      guardAccount(String(data.engine),typeof data.user==="string"?data.user:undefined);
    if(section==="gateway" && id==="accounts" && action==="login" && sub){
      if(method==="GET" && !last)return {id:"gateway_login_status",input:{sessionId:sub}};
      if(method==="POST" && last==="cancel" && !url.pathname.endsWith("/"))return {id:"gateway_login_cancel",input:{sessionId:sub}};
    }
    if (section === "skills" && method !== "GET") {
      throw httpError(405, "Skills 仅支持只读浏览");
    }
    if (section === "projects" && action === "git-info" && method === "GET")
      return {id:"get_project_git_info",input:{projectId:id}};
    if (
      section === "projects" &&
      id &&
      action === "harness-plan" &&
      !sub &&
      !last &&
      method === "GET" &&
      !url.searchParams.has("packet") &&
      !url.searchParams.has("listPackets") &&
      workbench.has("get_project_harness_plan")
    ) {
      return { id: "get_project_harness_plan", input: { projectId: id } };
    }
    if (section === "threads" && action === "worktree") {
      const name = method === "GET" && !sub ? "get_thread_worktree"
        : method === "POST" && sub === "cleanup" ? "thread_worktree_cleanup"
        : method === "POST" && sub === "discard" ? "discard_thread_worktree"
        : method === "POST" && sub === "merge" ? (last === "abort" ? "abort_thread_worktree_merge" : "merge_thread_worktree") : undefined;
      if (name) return {id:name,input:{...data,threadId:id}};
    }
    if(section==="threads" && action==="auto-resume" && sub==="cancel" && method==="POST")return {id:"cancel_auto_resume",input:{threadId:id}};
    const toolSections: Record<string, [string, string]> = {
      workflows: ["workflow", "id"],
      renewals: ["renewal", "id"],
      schedules: ["schedule", "scheduleId"],
      tools: ["tool", "toolId"],
      bots: ["bot", "botId"],
      projects: ["project", "projectId"],
      threads: ["thread", "threadId"],
    };
    const resource = Object.hasOwn(toolSections, section) ? toolSections[section] : undefined;
    if (resource && !sub) {
      const [kind, key] = resource;
      const op =
        !id && method === "POST"
          ? "create"
          : id && !action && method === "DELETE"
            ? "delete"
            : id && !action && method === "PATCH"
              ? "update"
              : method === "POST" && ["start", "stop", "run"].includes(action)
                ? action
                : undefined;
      if (op && workbench.has(op + "_" + kind))
        return { id: op + "_" + kind, input: id ? { ...data, [key]: id } : data };
    }
    if (
      section === "threads" &&
      id &&
      !sub &&
      method === "POST" &&
      ["fork", "handoff", "compact"].includes(action)
    )
      return { id: action + "_thread", input: { ...data, threadId: id } };
    if (section === "modules" && method === "POST" && id && action === "recover" && !sub)
      return { id: "recover_module", input: { id } };
    if (section === "trash" && method === "DELETE" && id && !action)
      return { id: "delete_trash_item", input: { id } };
    if (section === "threads" && method === "PATCH" && id && !action)
      return { id: "update_thread", input: { ...data, threadId: id } };
    if (section === "renewals" && !sub && action === "mark-renewed" && method === "POST")
      return { id: "mark_renewal_renewed", input: { ...data, id } };
    if (section === "jobs" && !sub && method === "POST" && ["retry", "cancel"].includes(action))
      return { id: action + "_job", input: { id } };
    if (section === "gavel" && method === "GET" && id && !action)
      return { id: "get_gavel_ticket", input: { id } };
    if (
      section === "mcp" &&
      id === "connections" &&
      action &&
      action !== "probe" &&
      !sub &&
      ["PATCH", "DELETE"].includes(method)
    )
      return {
        id: method === "PATCH" ? "update_mcp_connection" : "delete_mcp_connection",
        input: { ...data, id: action },
      };
    const routes: Record<string, string> = {
      "GET tools": "list_tools",
      "GET schedules": "list_schedules",
      "GET terminals": "list_terminals",
      "GET bots": "list_bots",
      "GET workflows": "workflows_list",
      "GET renewals": "renewals_list",
      "POST renewals/reconcile-gateway": "reconcile_gateway_renewals",
      "GET overview": "list_overview_items",
      "GET commands": "list_commands",
      "GET entries": "list_entries",
      "POST gateway/accounts/alias":"gateway_account_alias",
      "POST gateway/accounts/preferred":"gateway_account_set_preferred",
      "POST gateway/accounts/lock":"gateway_account_lock",
      "POST gateway/accounts/pool":"gateway_account_pool_toggle",
      "POST gateway/accounts/delete":"gateway_account_delete",
      "POST gateway/accounts/login":"gateway_account_login",
      "POST gateway/accounts/import":"gateway_account_import",
      "POST gateway/accounts/reset-quota":"gateway_account_reset_quota",
      "POST gateway/quotas/refresh":"gateway_quota_refresh",
      "GET usage/ledger": url.searchParams.has("range") || url.searchParams.has("offset") ? "" : "usage_ledger",
      "GET usage/agy-metering":"usage_agy_metering",
      "GET gateway/accounts":"gateway_accounts_list",
      "GET gateway/live-feed":"gateway_live_feed",
      "POST gateway/routing/order":"gateway_account_set_order",
      "POST gateway/routing/first":"gateway_account_set_order",
      "GET gateway/status": "gateway_status",
      "GET gateway/quotas": "gateway_quotas",
      "GET gateway/routing": "gateway_routing",
      "GET gateway/realtime-state": "gateway_realtime_state",
      "GET threads": "list_threads",
      "GET projects": "list_projects",
      "POST notifications": "notify_user",
      "POST ui/open-file-preview": "open_file_preview",
      "GET settings": "get_settings",
      "PATCH settings": "update_settings",
      "GET jobs": "list_jobs",
      "POST jobs/clear": "clear_jobs",
      "GET modules": "list_modules",
      "POST mcp/connections": "create_mcp_connection",
      "GET mcp/connections": "list_mcp_connections",
      "POST mcp/connections/probe": "probe_mcp_connection",
      "POST notifications/deliveries/ack": "ack_notifications",
      "GET notifications/deliveries": "replay_notifications",
      "POST notifications/deliveries/dispatch": "dispatch_notification",
      "GET capabilities": "list_capabilities",
      "GET redlines": "list_redlines",
      "GET audit": "list_audit_log",
      "GET trash": "list_trash",
      "GET gavel": "list_gavel_tickets",
      "GET tokens": "list_tokens",
      "POST tokens/issue": "issue_token",
      "POST tokens/revoke": "revoke_token",
      "GET upgrade/desktop/status": "desktop_upgrade_status",
      "POST upgrade/desktop/apply": "desktop_upgrade_apply",
      "POST upgrade/desktop/rollback": "desktop_upgrade_rollback",
    };
    if (method === "GET" && url.pathname === "/api/capabilities/catalog") {
      return { id: "list_capability_catalog", input: parseCatalogQuery(url) };
    }
    let name = routes[method + " " + url.pathname.slice(5)];
    if (name === "replay_notifications")
      return { id: name, input: JSON.parse(JSON.stringify(replayQuery(url))) };
    if (name === "desktop_upgrade_status") {
      const installDir = url.searchParams.get("installDir") || undefined;
      return { id: name, input: installDir ? { installDir } : {} };
    }
    if (name) {
      if (method === "GET") {
        const queryEntries = [...url.searchParams.entries()].filter(([, value]) => value !== "");
        if (queryEntries.length > 0) {
          return { id: name, input: { ...Object.fromEntries(queryEntries), ...data } };
        }
      }
      return { id: name, input: data };
    }
    if (method === "POST" && id && action && !sub)
      name = (
        {
          "gavel/reject": "reject_gavel_ticket",
          "audit/undo": "undo_action",
          "trash/restore": "restore_trash_item",
        } as Record<string, string>
      )[section + "/" + action];
    if (name) return { id: name, input: action ? { ...data, id } : data };
  }
  async function dispatch(
    url: URL,
    method: string,
    data: any,
    headers: http.IncomingHttpHeaders,
    res?: http.ServerResponse,
    preserveOperationFailure = false,
    signal?: AbortSignal,
  ): Promise<any> {
    const [base, section, id, action, sub, ...rest] = url.pathname.slice(1).split("/");
    if (base !== "api") throw httpError(404, "Not found");
    const verifyMigration = method === "POST" && url.pathname === P.gatewayControlCapabilities.gateway_accounts_migrate_verify.route;
    const opsResource =
      id === "devices" && action
        ? "devices/:id"
        : id === "remote-machines" && action
          ? "remote-machines/:id"
          : [id, action].filter(Boolean).join("/");
    const opsRouteCap = section === "ops" && !sub && !rest.length
      ? P.opsRoutes[method + " " + opsResource]
      : undefined;
    const readOnlyOpsRequest = isReadOnlyOpsCapabilityCall(current().capabilityId ?? opsRouteCap, data, true);
    if (!readOnlyFileResolve(url, method) && !readOnlyOpsRequest && !verifyMigration && method !== "GET" && !(method === "POST" && ["/api/threads/wait","/api/ws-ticket"].includes(url.pathname))) assertMachineWritable(isReadOnlyMachine(ctx.dir));
    const domain = domainFor(section);
    if (
      section === "snapshot" &&
      method === "GET" &&
      !id &&
      ctx.modules().some((m) => m.id === "core" && m.status === "degraded")
    )
      return kernelSnapshot(ctx);
    if (
      section === "modules" &&
      id &&
      action === "recover" &&
      !sub &&
      method === "POST" &&
      !ctx.healthy("core")
    )
      return recoverModule(id);
    await host.runGuarded(domain.id, () => {});
    const { auth, options, capabilityId, consumedGavel } = current();
    const name =
      capabilityId ??
      [
        section,
        action ?? (id && ["gateway", "memory"].includes(section) ? id : undefined),
        method.toLowerCase(),
      ]
        .filter(Boolean)
        .join(".");
    const confirming = section === "gavel" && action === "confirm";
    const mixedOpsRead = isReadOnlyOpsCapabilityCall(capabilityId ?? opsRouteCap, data, true);
    const write = !readOnlyFileResolve(url, method) && !mixedOpsRead && !verifyMigration && method !== "GET" && section !== "ws-ticket" && !(section === "threads" && id === "wait");
    const storedTool =
      section === "tools" && id && (method === "PATCH" || action === "run" || action === "start")
        ? db.tool(id)
        : undefined;
    const scheduled =
      section === "schedules" && id && (method === "PATCH" || action === "run") ? db.schedule(id) : undefined;
    if (
      section === "terminals" &&
      id &&
      method === "POST" &&
      !sub &&
      !rest.length &&
      (action === "input" || action === "resize")
    )
      return execute();
    const kbDoc = section === "kb" && id === "doc" && method === "GET";
    const isVerifyRun =
      section === "projects" && Boolean(id) && action === "harness-verify" && sub === "run" && method === "POST";
    const verifyRunTarget = isVerifyRun ? resolveHarnessVerifyRunTarget(ctx, id, data) : null;
    if (isVerifyRun && !verifyRunTarget) {
      if (options.gavelTicketId) {
        throw Object.assign(httpError(409, "审批单对应的验收命令已删除或不存在，请重新发起"), {
          code: "GAVEL_INVALID",
        });
      }
      throw httpError(404, "未找到已登记的验收命令");
    }
    if (verifyRunTarget && data && typeof data === "object") {
      attachVerifiedCommandDigest(data, verifyRunTarget.commandDigest);
    }
    const projectId =
      data.projectId ??
      scheduled?.projectId ??
      storedTool?.projectId ??
      (section === "projects" ? id : undefined);
    const cwd = kbDoc
      ? ctx.memory.kbDir
      : (verifyRunTarget?.cwd ?? data.cwd ?? storedTool?.cwd ?? (projectId ? db.project(projectId).cwd : undefined));
    const target = data.relPath ?? url.searchParams.get("path");
    const file = target && path.resolve(cwd ?? dir, target);
    const command = verifyRunTarget?.command ?? data.command ?? storedTool?.command;
    const resolvedCwd = cwd && !isWslPathNegativelyCached(cwd) && fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : undefined;
    const resolvedTarget = file && !isWslPathNegativelyCached(file) && fs.existsSync(file) ? fs.realpathSync(file) : undefined;
    assertNotRedline({
      capabilityId: kbDoc ? "kb.doc.get" : undefined,
      mutating: write,
      input: data,
      query: Object.fromEntries(url.searchParams),
      command,
      cwd,
      target: file ?? target,
      resolvedCwd,
      resolvedTarget,
      schedule: scheduled && { ...scheduled, ...data },
      gateway: section === "gateway" && id !== "claude" ? { operation: id } : undefined,
    });
    if ((section === "threads" || section === "projects") && method === "DELETE" && !action) {
      const metaSnapshot = ctx.engine.meta.requireReadable();
      const targets =
        section === "threads"
          ? [
              db.thread(id),
              ...collectDescendantSubagents(db, metaSnapshot, id).map((cid) => db.thread(cid)),
            ]
          : db.threads().filter((t) => t.projectId === id);
      for (const t of targets) {
        await guardThreadWorktree(ctx.engine.meta, t.threadId, { cwd: db.project(t.projectId).cwd, dryRun: true });
      }
    }
    const gavelId =
      section === "gateway"
        ? "gateway." + id + "." + action
        : isVerifyRun
          ? "projects.harness-verify.run"
          : name;
    if (write && typeof command === "string") assertNotKillingPoracodeHost(command);
    const profileRevert =
      method === "POST" &&
      section === "memory" &&
      id === "history" &&
      sub === "revert" &&
      hasProtectedMemoryRevertFile(ctx.memory, action) &&
      !(isDesktopDirectPersonalEdit(current()) && isProfileOnlyMemoryRevert(ctx.memory, action));
    const isKbDocWrite =
      section === "kb" && id === "doc" && !action && ["POST", "PUT", "PATCH"].includes(method);
    const kbWriteRelPath = isKbDocWrite
      ? (url.searchParams.get("path") ??
        (typeof data?.relPath === "string"
          ? data.relPath
          : typeof data?.path === "string"
            ? data.path
            : undefined))
      : undefined;
    const gavelInput = {
      ...data,
      ...(section === "threads" && id && !data?.threadId ? { threadId: id } : {}),
      ...(section === "workflows" && id && !data?.id ? { id } : {}),
      ...(kbWriteRelPath ? { kbRelPath: kbWriteRelPath } : {}),
      ...(verifyRunTarget
        ? {
            projectId: id,
            commandId: verifyRunTarget.commandId,
            kind: verifyRunTarget.kind,
            scope: verifyRunTarget.scope,
            commandDigest: verifyRunTarget.commandDigest,
          }
        : {}),
      command,
      ...(cwd ? { cwd } : {}),
      ...(file ? { target: file } : {}),
      ...(resolvedCwd ? { resolvedCwd } : {}),
      ...(resolvedTarget ? { resolvedTarget } : {}),
    };
    const allowOperational = write && (section !== "threads" || action === "worktree" || data?.worktree === true || method === "DELETE");
    const alreadyCheckedByCapability =
      consumedGavel ||
      Boolean(
        capabilityId &&
          (allowOperational ? await category(capabilityId, gavelInput) : fixedCapabilityGavelCategory(capabilityId, gavelInput)),
      );
    const fixedGavel = alreadyCheckedByCapability ? undefined : fixedCapabilityGavelCategory(gavelId, { ...data, command });
    const gated = profileRevert
      ? { category: "identity_or_rules" as const, summary: "恢复受保护个人画像或长期规则（我是谁.md / AGENTS.md / 工作流）历史版本，请确认" }
      : alreadyCheckedByCapability || capabilityId === "undo_morning_change"
        ? undefined
        : allowOperational
          ? await resolveGavelDecision(gavelId, gavelInput)
          : fixedGavel
            ? { category: fixedGavel, summary: gavelId }
            : undefined;
    const verifyRunGavelArgs = verifyRunTarget
      ? {
          path: url.pathname,
          projectId: id,
          commandId: verifyRunTarget.commandId,
          command: verifyRunTarget.command,
          cwd: verifyRunTarget.cwd,
          kind: verifyRunTarget.kind,
          commandDigest: verifyRunTarget.commandDigest,
        }
      : null;
    if (verifyRunGavelArgs && options.gavelTicketId && !gated) {
      const ticket = gavel.getTicket(options.gavelTicketId);
      if (
        ticket &&
        ticket.capabilityId === "projects.harness-verify.run" &&
        ticket.argsDigest !== digestArgs(verifyRunGavelArgs)
      ) {
        throw Object.assign(httpError(409, "审批单对应的验收命令已变更，请重新发起"), {
          code: "GAVEL_INVALID",
        });
      }
    }
    if (gated && (!alreadyCheckedByCapability || profileRevert)) {
      const baseArgs =
        verifyRunGavelArgs ??
        (isKbDocWrite && kbWriteRelPath
          ? { path: url.pathname, relPath: kbWriteRelPath, data, command: command ?? null }
          : { path: url.pathname, data, command: command ?? null });
      const args =
        !verifyRunGavelArgs && "bind" in gated && gated.bind !== undefined
          ? { ...baseArgs, bind: gated.bind }
          : baseArgs;
      current().originInput = { projectId, ...gavelInput };
      if (!options.gavelTicketId) {
        const flags = resolveOriginalDesktopGavelFlags({ ...current(), headers });
        const ticketSummary = gated.summary ?? gavelId;
        throw new GavelRequiredError(
          gavel.requestTicket({
            args, category: gated.category, caller: auth.tokenId, capabilityId: gavelId, summary: ticketSummary,
            frozenInvocation: {
              kind: "http", capabilityId: gavelId, args, argsDigest: digestArgs(args),
              originalCaller: auth.caller, originalTokenId: auth.tokenId, ...flags,
              ticketSummary, ticketCategory: gated.category,
              method, urlPath: url.pathname + url.search, body: data,
            },
          }),
        );
      }
      if (options.preConsumedGavelTicket) {
        const mismatch = options.expectedGavelArgsDigest !== digestArgs(args) ||
          (options.expectedGavelCapabilityId !== undefined && options.expectedGavelCapabilityId !== gavelId) ||
          (options.expectedGavelCategory !== undefined && options.expectedGavelCategory !== gated.category) ||
          (options.expectedGavelMethod !== undefined && options.expectedGavelMethod !== method) ||
          (options.expectedGavelUrlPath !== undefined && options.expectedGavelUrlPath !== url.pathname + url.search);
        if (mismatch) throw Object.assign(httpError(409, "确认单冻结命令与当前路由参数不匹配"), { code: "GAVEL_PAYLOAD_TAMPERED" });
        current().consumedGavel = true;
      } else {
        const ticket = gavel.consumeConfirmedTicket(options.gavelTicketId, {
          caller: auth.tokenId,
          category: gated.category,
          capabilityId: gavelId,
          argsDigest: digestArgs(args),
        });
        bus.emit({ type: "gavel-resolved", ticket });
      }
    }
    if (options.preConsumedGavelTicket && !alreadyCheckedByCapability && !gated)
      throw Object.assign(httpError(409, "确认单对应的高危策略已变化，请重新发起"), { code: "GAVEL_PAYLOAD_TAMPERED" });
    const configFile = write && section === "ops" && (id === "config" || id === "remote-machines") ? "settings.json" :
      write && section === "nodes"
        ? "nodes.json"
        : write && section === "gateway" && id === "claude" && action === "mode"
          ? "gateway/claude-mode.json"
          : undefined;
    const snapshot = configFile && configSnapshot(configFile, name);
    let undoSpec: UndoSpec | undefined = snapshot
      ? { kind: "config-restore", snapshotId: snapshot.snapshotId }
      : undefined;
    function recordConfigHash() {
      if (configFile && snapshot)
        undoSpec = {
          kind: "config-restore",
          snapshotId: snapshot.snapshotId,
          afterHashes: {
            [configFile]: createHash("sha256")
              .update(fs.readFileSync(path.join(dir, configFile)))
              .digest("hex"),
          },
        };
    }
    const written: MemoryWrite[] = [];
    const reverted: Pick<MemoryWrite,"versionFiles">[] = [];
    let auditMeta: DomainRequest["auditMeta"];
    const receiptHooks: Array<(receipt: P.ActionReceipt) => Record<string, unknown> | void> = [];
    if (section === "threads" && method === "PATCH" && data.archived) {
      const childThreadIds = collectDescendantSubagents(db, ctx.engine.meta.read(), id).filter(
        (cid) => !db.thread(cid).archived,
      );
      undoSpec = {
        kind: "thread-unarchive",
        threadId: id,
        previousArchived: db.thread(id).archived,
        ...(childThreadIds.length ? { childThreadIds } : {}),
      };
    }
    if (method === "PATCH" && id && !action && !undoSpec) {
      undoSpec = buildPatchRowUndoSpec({ db, resources, section, id, data, storedTool, scheduled });
    }
    if (section === "bots" && action === "recipe" && method === "PUT") {
      const content = bots.getRecipe(id).content;
      undoSpec = { kind: "custom", section: "bot-recipe", id, content };
      // A redacted audit preview must never replace the original recipe on disk.
      if (redactSecrets(content) !== content) undoSpec.preservedRecipe = randomUUID();
    }
    let versions: { beforeVersion: string; afterVersion: string; target: string } | undefined;
    function version(value: unknown): string {
      return value == null
        ? "absent"
        : createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
    }
    function recordVersions(before: unknown, after: unknown, target: string) {
      versions = { beforeVersion: version(before), afterVersion: version(after), target };
    }
    let createdProject = false;
    const entity = Object.hasOwn(resources, section)
      ? resources[section as keyof typeof resources]
      : undefined;
    const entityVersion = (key: string) =>
      entity && db.sql.prepare("SELECT * FROM " + entity[0] + " WHERE " + entity[1] + "=?").get(key);
    const beforeEntity = write && entity && id ? entityVersion(id) : undefined;
    const item = method === "DELETE" && !action ? saveDeleted(section, id, auth.caller) : undefined;
    if (item) undoSpec = { kind: "trash-restore", trashId: item.trashId };
    const undo = section === "audit" && action === "undo" && method === "POST";
    const mutatesKbRoute =
      write &&
      (section === "workflows" ||
        section === "renewals" ||
        (section === "overview" && id === "morning-report" && (action === "decide" || action === "undo" || action === "instruct" || action === "instruct-batch")) ||
        (section === "kb" && id === "doc" && !action) ||
        (section === "memory" &&
          ((id === "distill" && action === "items") ||
            (id === "history" && sub === "revert"))) ||
        (section === "audit" && action === "undo" && audit.get(id)?.undoSpec?.kind === "kb-revert"));
    let result;
    try {
      if (mutatesKbRoute) await ctx.memory?.prepareForWrite?.();
      const mapCallerChannel = (caller: string): ChannelKind =>
        caller === "desktop" || caller === "remote" || caller === "mcp" || caller === "cli" || caller === "bot"
          ? caller
          : caller === "scheduler" || caller === "schedule"
            ? "schedule"
            : caller === "system"
              ? "system"
              : "local";
      const runTracked = () => ctx.reversions.run(reverted, () => changes.run(written, () =>
        ctx.memoryRequester.run({caller:auth.caller, tokenId:auth.tokenId}, async () => {
          const out = await execute();
          if ((write && !confirming) || written.length) {
            await ctx.memory?.flushPending?.();
            if (
              ctx.memory?.getStorageMode?.() === "primary" &&
              section === "kb" &&
              id === "doc" &&
              !action &&
              ["POST", "PUT", "PATCH"].includes(method)
            ) {
              ctx.publishMemory("kb-doc-write", true);
            }
          }
          return out;
        })));
      const runViaSpine = () =>
        ctx.capabilitySpine && write
          ? ctx.capabilitySpine
              .dispatch(
                buildCapabilityEnvelope({
                  domain: domain.id,
                  operation: name,
                  scope: {
                    channel: mapCallerChannel(auth.caller),
                    machineId: machine.machineId,
                    ...(projectId ? { projectId: String(projectId) } : {}),
                    ...(section === "threads" && id ? { threadId: id } : {}),
                  },
                  payload: data,
                  idempotencyKey: options.idempotencyKey,
                }),
                runTracked,
                { invalidateDomains: [domain.id, "snapshot"] },
              )
              .then((res) => res.result)
          : runTracked();
      const tracked = () => write && !confirming && ctx.memory?.runWriteTransaction
          ? ctx.memory.runWriteTransaction(runViaSpine)
          : runViaSpine();
      result = undo ? await audit.withUndoAudit({
        caller: auth.caller, tokenId: auth.tokenId, gavelTicketId: options.gavelTicketId, idempotencyKey: options.idempotencyKey,
        versions: () => reverted.length ? kbVersions(reverted) : undefined,
      }, tracked) : await tracked();
    } catch (error) {
      if (item) trash.permanentlyDelete(item.trashId, { rollback: true });
      throw error;
    }
    if (result instanceof OperationFailure) return result;
    if (undo) {
      if (result.written && result.receipt) bus.emit({ type: "audit-recorded", record: audit.get(result.receipt.auditId)! });
      return result;
    }
    if (section === "memory" && id === "history" && sub === "revert" && result.written === false) return result;
    if (method === "POST" && ((section === "memory" && id === "distill" && action === "thread") ||
        (section === "overview" && id === "refresh"))) return result;
    if ((!write && !auditMeta) || (section === "mcp" && action === "probe")) return result;
    if (written.length)
      undoSpec = {
        kind: "kb-revert",
        changeIds: written.map((c) => c.changeId),
        snapshotId: written[0].snapshotId,
      };
    if (
      !id &&
      method === "POST" &&
      (section !== "projects" || createdProject) &&
      ["projects", "tools", "bots", "schedules", "threads"].includes(section) &&
      result
    )
      undoSpec = { kind: "custom", section, id: Reflect.get(result, section.slice(0, -1) + "Id") };
    if (item || section === "trash") bus.emit({ type: "trash-updated", trashId: item?.trashId });
    // A delegated operation inside a governance undo is part of that one event.
    if (audit.auditingUndo) return result;
    if (section === "bots" && action === "recipe" && undoSpec?.kind === "custom") {
      const hash = (content: string) => createHash("sha256").update(content).digest("hex");
      versions = {
        beforeVersion: hash(String(undoSpec.content)),
        afterVersion: hash(result.content),
        target: "recipe:" + id,
      };
    } else if (entity) {
      const key = id || result?.[entity[2] + "Id"];
      if (key) recordVersions(beforeEntity, entityVersion(key), entity[2] + ":" + key);
    }
    if (written.length || reverted.length) versions = kbVersions([...written,...reverted]);
    if (!versions) {
      const resource = resources[section as keyof typeof resources];
      const key = id || (resource && result?.[resource[2] + "Id"]);
      const before =
        undoSpec?.kind === "row-restore"
          ? undoSpec.row
          : (item?.payload ?? snapshot);
      recordVersions(
        before,
        result,
        resource && key ? resource[2] + ":" + key : [section, id, action].filter(Boolean).join(":"),
      );
    }
    const actionReceipt = receipt(
        name,
        undoSpec,
        (undoSpec?.kind === "config-restore" && undoSpec.snapshotId) ||
          (snapshot && snapshot.snapshotId) ||
          written[0]?.snapshotId ||
          (undoSpec?.kind === "custom" && typeof undoSpec.snapshotId === "string"
            ? undoSpec.snapshotId
            : undefined),
        versions,
        auditMeta,
      );
    let extraFields: Record<string, unknown> = {};
    for (const hook of receiptHooks) {
      const patch = hook(actionReceipt);
      if (patch && typeof patch === "object") extraFields = { ...extraFields, ...patch };
    }
    return { ...result, ...extraFields, receipt: actionReceipt };
    async function execute(): Promise<any> {
      if (rest.length && !(section==="gateway" && id==="accounts" && action==="login" && rest.length===1 && (rest[0]==="cancel" || rest[0]==="complete")) && !(section === "memory" && id === "whoami") && !(section === "memory" && id === "distill" && action === "items" && sub && rest.length === 1 && rest[0] === "resolve") && !(section === "threads" && action === "worktree" && sub === "merge" && rest.length === 1 && rest[0] === "abort") && !(section === "projects" && action === "harness-verify" && (sub === "commands" || sub === "logs") && rest.length === 1) && !(section === "bots" && action === "experts" && sub === "proposals" && rest.length === 2 && (rest[1] === "approve" || rest[1] === "reject"))) throw httpError(404, "Not found");
      const request: DomainRequest = {
        morningConfirmed:current().morningConfirmed,discardConfirmed:current().discardConfirmed,consumedGavel:current().consumedGavel,
        get auditMeta() {
          return auditMeta;
        },
        setAuditMeta(meta) {
          auditMeta = meta;
        },
        onReceipt(fn) {
          receiptHooks.push(fn);
        },
        section,
        id,
        action,
        sub,
        rest,
        url,
        method,
        data,
        headers,
        res,
        signal,
        auth,
        setUndo(spec) {
          undoSpec = spec;
        },
        versions: recordVersions,
        get undoSpec() {
          return section === "terminals" ? undefined : undoSpec;
        },
        recoverModule,
        recordConfigHash,
        createdProject() {
          createdProject = true;
        },
        cursor: { epoch: bus.epoch, seq: bus.seq },
        dispatch,
        current,
      };
      if (section === "audit" && action === "undo" && method === "POST") {
        const customUndo = await handleCustomAuditUndo(ctx, id);
        if (customUndo.matched) return customUndo.result;
      }
      if (section === "capabilities" && id === "catalog" && !action && !sub && !rest.length && method === "GET") {
        return readCapabilityCatalog(ctx, P.CapabilityCatalogQuery.parse(parseCatalogQuery(url)));
      }
      const response = await host.dispatchRoute({ path: "/api/" + section, method, body: request });
      if (!preserveOperationFailure && response instanceof OperationFailure) throw response.error;
      if (
        response &&
        typeof response === "object" &&
        "statusCode" in response &&
        response.statusCode === 503 &&
        "body" in response
      ) {
        const fault = response.body as { moduleId: string; reason: string };
        throw Object.assign(httpError(503, "Module degraded"), fault);
      }
      return response;
    }
  }
  ctx.executeFrozenGavel = async (frozen, { ticketId, confirmCaller, confirmHeaders, expectedCategory }) => {
    const { forwardedHeaders, directRoute } = buildFrozenGavelReplayContext(frozen, { confirmCaller, confirmHeaders, fallbackCall: calls.getStore() });
    const run = async () => {
      const options: RouterCallContext["options"] = {
        caller: frozen.originalTokenId, authCaller: frozen.originalCaller, preConsumedGavelTicket: true,
        gavelTicketId: ticketId, expectedGavelArgsDigest: frozen.argsDigest, expectedGavelCapabilityId: frozen.capabilityId,
        expectedGavelCategory: expectedCategory, expectedGavelMethod: frozen.method, expectedGavelUrlPath: frozen.urlPath, idempotencyKey: "gavel-exec:" + ticketId,
      };
      const auth: RouterCallContext["auth"] = {
        caller: frozen.originalCaller as RouterCallContext["auth"]["caller"], tokenId: frozen.originalTokenId, label: frozen.originalTokenId,
      };
      return calls.run({ auth, options, headers: forwardedHeaders, capabilityId: undefined, consumedGavel: false, directRoute }, async () => {
        if (frozen.kind === "capability") {
          if (!frozen.rawInput || typeof frozen.rawInput !== "object" || Array.isArray(frozen.rawInput))
            throw Object.assign(Error("冻结能力参数格式无效"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
          const finishCapWrite = directRoute && frozen.capabilityId !== "fleet_upgrade_execute" ? ctx.switchGuard.beginWrite() : undefined;
          try { return await invoke(frozen.capabilityId, frozen.rawInput as Record<string, unknown>); } finally { finishCapWrite?.(); }
        }
        if (frozen.capabilityId === "gateway_mcp_service_delete") {
          const parsed = z.object({ serviceId: z.string().min(1) }).safeParse(frozen.args);
          if (!parsed.success || frozen.method !== "DELETE" || frozen.urlPath !== `/api/mcp/${encodeURIComponent(parsed.data.serviceId)}`)
            throw Object.assign(Error("确认单冻结命令与 MCP 删除参数不匹配"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
          const { serviceId } = parsed.data;
          const mcpUrl = ctx.control.getMcpHubUrl()?.replace(/\/mcp\/hub\/?$/, "").replace(/\/+$/, "");
          if (!mcpUrl) throw Object.assign(httpError(502, "账号网关 MCP 服务不可达，无法删除网关 MCP 服务"), { code: "GATEWAY_UNAVAILABLE" });
          const storageId = readGatewayStorageId(dir);
          const finishWrite = ctx.switchGuard.beginWrite();
          try {
            const r = await fetch(`${mcpUrl}/api/mcp/services/${encodeURIComponent(serviceId)}`, {
              method: "DELETE", headers: { "x-syn-mcp-confirm": "1", ...(storageId ? { "x-syn-storage-id": storageId } : {}) }, signal: AbortSignal.timeout(15_000),
            }).catch((err) => {
              throw Object.assign(httpError(502, `账号网关不可达，删除 MCP 服务失败: ${err instanceof Error ? err.message : String(err)}`), { code: "GATEWAY_UNAVAILABLE" });
            });
            if (!r.ok) throw httpError(r.status, (await r.text().catch(() => "")) || `删除网关 MCP 服务失败 (${r.status})`);
            ctx.publishGatewayMcp();
            return { ok: true, serviceId, summary: `已删除网关 MCP 服务 ${serviceId}` };
          } finally { finishWrite(); }
        }
        if (!frozen.method || !frozen.urlPath)
          throw Object.assign(Error("冻结 HTTP 命令不完整"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
        const finishWrite = ctx.switchGuard.beginWrite();
        try {
          return await dispatch(new URL(frozen.urlPath, "http://localhost"), frozen.method, structuredClone(frozen.body ?? {}), forwardedHeaders, undefined, false);
        } finally { finishWrite(); }
      });
    };
    return frozen.accountTarget ? atAccountTarget(frozen.accountTarget, run) : run();
  };
  return route;
}
