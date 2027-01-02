import { findLocalToolboxSync, resolveToolboxId } from "../toolboxTarget";
import { resolveAndValidateToolAction } from "../toolboxActionRunner";
import { forwardToolboxCapabilityToNode, resolveToolboxRemoteNode } from "../toolboxRemoteForward";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { z } from "zod";
import { publicField } from "../../infra/gateway/publicField";
import { guardAccount } from "../../infra/gateway/redlineGate";
import { inferCapabilityMutating, resolveCapabilityModuleId } from "../../shared/capabilitySummaries";
import {
  applyDesktopPair,
  detectDesktopFileLocks,
  readDesktopUpgradeState,
  rollbackDesktopPair,
} from "../../shared/desktopUpgrade";
import * as P from "../../shared/protocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import { applyVersion, MAX_PROBE_TIMEOUT_MS, MIN_PROBE_TIMEOUT_MS, rollbackVersion } from "../../shared/selfUpgrade";
import { capabilityTools as workbench, type CapabilityToolContext } from "../capabilityCatalog";
import { resolveTrustedInboundSource } from "../agent/userOriginPolicy";
import type { CapabilityDefinition, InvocationContext } from "../capabilityRegistry";
import { defaultDataDir } from "../config";
import { httpError } from "../db";
import { accountCutoverSummary, atAccountTarget, type OperationalGavelMatch } from "../gavelGate";
import { worktreeFingerprint, worktreeStatus } from "../gitWorktree";
import { resolveMainBundleFile } from "../nodeRuntime";
import type { KernelContext } from "./context";
import { OperationFailure } from "./domain";
import { formatThreadGavelSummary } from "./gavelSummaries";
import { fixedCapabilityGavelCategory, isReadOnlyOpsCapabilityCall } from "./routerGavel";

export type KernelEntryIdentity = {
  entryPath?: string;
  entrySha256?: string;
  launcher: "desktop" | "service" | "cli" | "unknown";
};

export function computeKernelEntryIdentity(): KernelEntryIdentity {
  const rawLauncher = process.env.SYN_V2_LAUNCHED_BY;
  const launcher =
    rawLauncher === "desktop" || rawLauncher === "service" || rawLauncher === "cli" ? rawLauncher : "unknown";
  const candidates = [
    typeof process.argv[1] === "string" && /\.cjs$/i.test(process.argv[1]) ? process.argv[1] : "",
    resolveMainBundleFile("kernel.cjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const resolved = path.resolve(candidate);
      const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      let entryPath = resolved;
      try {
        entryPath = fs.realpathSync(resolved);
      } catch {
        /* keep resolved path */
      }
      return {
        entryPath,
        entrySha256: createHash("sha256").update(fs.readFileSync(entryPath)).digest("hex"),
        launcher,
      };
    } catch {
      /* optional bundle identity */
    }
  }
  return { launcher };
}

export function parseCatalogQuery(url: URL): Record<string, unknown> {
  const sp = url.searchParams;
  const input: Record<string, unknown> = {};
  const parseBool = (raw: string | null) =>
    raw === null ? undefined : raw === "1" || raw === "true" ? true : raw === "0" || raw === "false" ? false : raw;
  const parseIntParam = (raw: string | null) => {
    if (raw === null || raw.trim() === "") return undefined;
    const trimmed = raw.trim();
    return /^-?\d+$/.test(trimmed) ? Number(trimmed) : raw;
  };
  const includeRemoteNodes = parseBool(sp.get("includeRemoteNodes"));
  input.includeRemoteNodes = includeRemoteNodes !== undefined ? includeRemoteNodes : true;
  const skipExternalMcp = parseBool(sp.get("skipExternalMcp"));
  if (skipExternalMcp !== undefined) input.skipExternalMcp = skipExternalMcp;
  const kind = sp.get("kind");
  if (kind) input.kind = kind;
  const machineParam = sp.get("machine");
  if (machineParam) input.machine = machineParam;
  const machineId = sp.get("machineId");
  if (machineId) input.machineId = machineId;
  const projectId = sp.get("projectId");
  if (projectId) input.projectId = projectId;
  const callable = parseBool(sp.get("callable"));
  if (callable !== undefined) input.callable = callable;
  const source = sp.get("source");
  if (source) input.source = source;
  const mutating = parseBool(sp.get("mutating"));
  if (mutating !== undefined) input.mutating = mutating;
  const query = sp.get("query");
  if (query) input.query = query;
  const limit = parseIntParam(sp.get("limit"));
  if (limit !== undefined) input.limit = limit;
  const offset = parseIntParam(sp.get("offset"));
  if (offset !== undefined) input.offset = offset;
  return input;
}

export interface RouterCallContext {
  auth: NonNullable<ReturnType<KernelContext["config"]["authStore"]["authenticate"]>>;
  options: InvocationContext;
  headers?: http.IncomingHttpHeaders;
  capabilityId?: string;
  originInput?: Record<string, unknown>;
  directRoute?: boolean;
  cutoverConfirmed?: boolean;
  morningConfirmed?: boolean;
  discardConfirmed?: boolean;
  consumedGavel?: boolean;
  issued?: string;
}

export interface RouterCapabilityRegistrationDeps {
  ctx: KernelContext;
  dir: string;
  local: RemoteKernelClient;
  register: <S extends z.ZodType, R>(definition: CapabilityDefinition<S, R>) => void;
  resolveGavelDecision: (id: string, input: Record<string, unknown>) => Promise<OperationalGavelMatch | undefined>;
  current: () => RouterCallContext;
  runWithCall: <T>(call: RouterCallContext, fn: () => Promise<T>) => Promise<T>;
  dispatch: (
    url: URL,
    method: string,
    data: unknown,
    headers: http.IncomingHttpHeaders,
    res?: http.ServerResponse,
    preserveOperationFailure?: boolean,
    signal?: AbortSignal,
  ) => Promise<any>;
  receipt: (
    capabilityId: string,
    undoSpec?: undefined,
    snapshotId?: undefined,
    versions?: { beforeVersion: string; afterVersion: string; target: string },
  ) => Record<string, unknown>;
}

export function registerRouterCapabilities(deps: RouterCapabilityRegistrationDeps): void {
  const { ctx, dir, local, register, resolveGavelDecision, current, runWithCall, dispatch, receipt } = deps;
  const { db, machine, nodeConfigs, nodeStatus } = ctx;

  for (const [id, tool] of workbench) {
    const fixed = fixedCapabilityGavelCategory(id, {});
    const toolMeta = tool as { moduleId?: string; permission?: "normal" | "gavel" | "redline"; mutating?: boolean };
    const mixedOpsCapability = ["ops_service_action", "g4_call", "intel_radar_query", "run_tool", "start_tool"].includes(id);
    const executesTool = id === "run_tool" || id === "start_tool";
    const toolRequest = (input: Record<string, unknown>) => P.RunToolRequest.parse({ action: input.action, args: input.args });
    const isReadOnlyDynamicCall = (input: Record<string, unknown>): boolean => {
      if (!executesTool) return isReadOnlyOpsCapabilityCall(id, input, true);
      if (resolveToolboxRemoteNode(ctx, input)) return false;
      const saved = findLocalToolboxSync(input, db.tools());
      return Boolean(saved?.actionSchema && resolveAndValidateToolAction(saved, toolRequest(input))?.actionSpec.readOnly);
    };
    register({
      id,
      moduleId: toolMeta.moduleId ?? resolveCapabilityModuleId(id),
      title: id,
      description: tool.description ?? id,
      inputSchema: executesTool ? tool.schema : tool.schema.omit({ node: true }),
      mutating: typeof toolMeta.mutating === "boolean" ? toolMeta.mutating : inferCapabilityMutating(id),
      ...(mixedOpsCapability
        ? { isMutating: (input: Record<string, unknown>) => !isReadOnlyDynamicCall(input) }
        : {}),
      permission: fixed ? "gavel" : (toolMeta.permission ?? "normal"),
      gavelCategory: fixed,
      async evaluatePolicy(input, invocation) {
        const threadId = input.threadId;
        // The owning kernel alone resolves tool identity and authorizes its frozen action.
        if (executesTool && resolveToolboxRemoteNode(ctx, input)) return { mutating: true, permission: "normal" };
        if (
          Object.values(P.gatewayAccountCapabilities).some((cap) => cap === id) &&
          !(id === "gateway_quota_refresh" && (input.provider === "claude" || input.provider === "claude-team") && !input.account)
        ) {
          guardAccount(String(input.agent ?? input.provider), String(input.email ?? input.account ?? ""));
        }
        if (["run_tool", "start_tool", "stop_tool", "read_tool_logs"].includes(id)) {
          input.toolId = await resolveToolboxId(input, () => db.tools());
          delete input.name;
        }
        const saved = ["update_tool", "run_tool", "start_tool"].includes(id)
          ? db.tool(z.string().parse(input.toolId))
          : undefined;
        const resolved = { ...saved, ...input };
        const action = saved && executesTool ? resolveAndValidateToolAction(saved, toolRequest(input)) : null;
        // Validate real execution plan (program + ordered argv) even when an action declares readOnly: true.
        const decision = action
          ? await resolveGavelDecision(id, { ...resolved, command: [action.program, ...action.argv].join(" ") })
          : await resolveGavelDecision(id, resolved);
        const reqHeaders = current().headers ?? {};
        const forwardedRole = typeof reqHeaders["x-syn-caller-role"] === "string"
          ? String(reqHeaders["x-syn-caller-role"]).trim().toLowerCase()
          : "";
        const forwardedCaller = typeof reqHeaders["x-syn-forwarded-caller"] === "string"
          ? String(reqHeaders["x-syn-forwarded-caller"]).trim().toLowerCase()
          : "";
        const effectiveCallerStr = String(invocation.authCaller ?? invocation.caller ?? "").toLowerCase();
        const originThread = invocation.originThreadId
          ? db.threads().find((t) => t.threadId === invocation.originThreadId)
          : undefined;
        const isRoomOrigin =
          forwardedRole === "room" ||
          forwardedCaller.includes("room") ||
          effectiveCallerStr.includes("room") ||
          originThread?.originKind === "room";
        if (executesTool && isRoomOrigin && !(action?.actionSpec.readOnly)) {
          throw httpError(403, "只读讨论组无权跨机或本机执行写入类工具箱动作");
        }
        const gavelCategory = action?.actionSpec.permission === "gavel" ? action.actionSpec.gavelCategory
          : decision?.category ?? (executesTool && invocation.gavelTicketId ? "destructive_delete" : undefined);
        let summary: string | undefined =
          id === "undo_morning_change" && gavelCategory
            ? "撤销将修改个人画像或已否决的规矩"
            : action?.actionSpec.permission === "gavel"
              ? `执行工具「${saved?.name ?? input.toolId}」受限动作 ${action.actionName}，需人工落槌确认`
              : decision && decision.summary !== id
                ? decision.summary
                : undefined;
        const accountTarget = id === "gateway_account_delete" ? await ctx.control.resolveAccountTarget() : undefined;
        if (accountTarget) {
          const {agent, email} = P.GatewayAccountInputs.delete.parse(input);
          const subject = ["删除账号", publicField(agent), publicField(email), publicField(machine.displayName)].filter(Boolean).join(" · ");
          summary = subject + "，将同时移出号池并撤销租约 · 目标实例：" + accountTarget;
        }
        let fingerprint: string | undefined;
        if (id === "discard_thread_worktree" && typeof threadId === "string") {
          summary = formatThreadGavelSummary(db, "discard_worktree", threadId);
          const wt = ctx.engine.meta.requireReadable().threads[threadId]?.worktree;
          if (wt) {
            const cwd = db.project(db.thread(threadId).projectId).cwd;
            const st = await worktreeStatus(cwd, wt);
            if (st.hasUnmergedChanges) {
              summary = st.exists
                ? "将丢弃工作副本：" + st.dirtyFiles.length + " 个未提交文件、" + st.aheadCount + " 个未合并提交，无法撤回"
                : "目录已不存在，分支上有 " + st.aheadCount + " 个未合并提交，丢弃后无法撤回";
              fingerprint = await worktreeFingerprint(cwd, wt);
            } else if ("branchMissing" in st && st.branchMissing && !st.exists) {
              summary = "工作副本目录与分支均已不存在，将标记为已丢弃";
            }
          }
        }
        return {
          permission: gavelCategory ? "gavel" : "normal",
          gavelCategory,
          ...(action ? { mutating: !action.actionSpec.readOnly } : {}),
          summary,
          redlineContext: action ? { ...resolved, command: action.program, argv: action.argv } : resolved,
          bind: accountTarget
            ? { poolRemoved: true, target: accountTarget }
            : fingerprint
              ? { fingerprint }
              : saved && executesTool
                ? action ? {
                  toolId: saved.toolId, command: saved.command, cwd: saved.cwd, machineId: machine.machineId,
                  program: action.program, argv: action.argv,
                  actionSchemaDigest: action.schemaDigest, action: action.actionName,
                  normalizedArgs: action.normalizedArgs, readOnly: Boolean(action.actionSpec.readOnly),
                } : { command: saved.command, cwd: saved.cwd, machineId: machine.machineId }
                : decision?.bind,
        };
      },
      handler: (input, invocation) => {
        current().morningConfirmed = id === "undo_morning_change" && invocation.consumedGavel === true;
        current().discardConfirmed = id === "discard_thread_worktree" && invocation.consumedGavel === true;
        current().consumedGavel = invocation.consumedGavel === true;
        const run = () => {
          if (executesTool) {
            if (resolveToolboxRemoteNode(ctx, input)) {
              return forwardToolboxCapabilityToNode(ctx, id as "run_tool" | "start_tool", input, invocation, current().headers);
            }
            const toolId = z.string().parse(input.toolId);
            const body = toolRequest(input);
            return id === "run_tool" ? local.runTool(toolId, body) : local.startTool(toolId, body);
          }
          if (id === "gateway_accounts_list") {
            const provider = typeof input.provider === "string" && input.provider.trim() ? input.provider.trim() : undefined;
            return local.request(
              "/api/gateway/accounts" + (provider ? "?provider=" + encodeURIComponent(provider) : ""),
              P.GatewayAccountsResponse.passthrough(),
            );
          }
          const trusted = resolveTrustedInboundSource({
            caller: current().auth.caller,
            requestedCreatedBy: typeof input.createdBy === "string" ? input.createdBy : undefined,
            viaCapability: true,
          });
          const capSource: CapabilityToolContext["source"] =
            trusted.creationSource === "user" ||
            trusted.creationSource === "mcp" ||
            trusted.creationSource === "bot" ||
            trusted.creationSource === "cli" ||
            trusted.creationSource === "feishu" ||
            trusted.creationSource === "schedule" ||
            trusted.creationSource === "room"
              ? trusted.creationSource
              : "cli";
          const forwardedInput =
            trusted.createdBy !== undefined ? { ...input, createdBy: trusted.createdBy } : input;
          return tool.run(
            {
              client: local,
              source: capSource,
              listNodes: async () => (await nodeStatus(nodeConfigs())).nodes,
            },
            forwardedInput,
          );
        };
        const target = invocation.policyBinding?.target;
        return id === "gateway_account_delete" && typeof target === "string" ? atAccountTarget(target, run) : run();
      },
    });
  }

  if (!workbench.has("ops_dev_state_clean")) {
    register({
      id: "ops_dev_state_clean",
      moduleId: "machines",
      title: "ops_dev_state_clean",
      description: "清理开发态资源或归档历史报告",
      inputSchema: P.OpsDevStateCleanRequest,
      mutating: true,
      permission: "normal",
      async evaluatePolicy(input) {
        const decision = await resolveGavelDecision("ops_dev_state_clean", input as Record<string, unknown>);
        const gavelCategory = decision?.category ?? "destructive_delete";
        return {
          permission: "gavel",
          gavelCategory,
          summary: decision?.summary ?? "清理开发态资源，请确认",
          redlineContext: input,
        };
      },
      handler(input, invocation) {
        if (invocation.consumedGavel !== true) throw httpError(428, "清理开发态资源需要落槌确认");
        current().consumedGavel = true;
        return local.opsDevStateClean(input);
      },
    });
  }

  for (const [id, spec] of Object.entries(P.gatewayControlCapabilities)) {
    const cutover = "gavel" in spec;
    register({
      id,
      moduleId: spec.group === "mcp" ? "settingsMcp" : "gateway",
      title: spec.description,
      description: spec.description,
      inputSchema: spec.input as z.ZodType<Record<string, unknown>>,
      permission: cutover ? "gavel" : "normal",
      gavelCategory: cutover ? "architecture_or_service_switch" : undefined,
      mutating: spec.method !== "GET" && !("readOnly" in spec && spec.readOnly),
      undoKind: id === "gateway_sync_apply" ? "custom" : undefined,
      ephemeral: "ephemeral" in spec && spec.ephemeral,
      async evaluatePolicy(input) {
        if (!cutover) return;
        guardAccount(String(input.provider), String(input.accountId));
        const target = await ctx.control.requireAccountGateway().managedTarget();
        return { bind: { target }, summary: accountCutoverSummary(id, input.provider, spec.description) + " · " + target };
      },
      async handler(input, invocation) {
        const { serviceId, ...body } = input;
        const route = spec.route.replace(":id", () => P.GatewayMcpServiceId.parse(serviceId));
        const store = current();
        const rawHeaders = store.headers ?? {};
        const inheritedHeaders: http.IncomingHttpHeaders = store.directRoute
          ? rawHeaders
          : (() => {
              const next: http.IncomingHttpHeaders = {};
              for (const [k, v] of Object.entries(rawHeaders)) {
                if (k.toLowerCase() === "x-syn-desktop-ui") continue;
                next[k] = v;
              }
              next["x-syn-internal-capability"] = "1";
              return next;
            })();
        const run = () =>
          dispatch(new URL(route, "http://localhost"), spec.method, body, inheritedHeaders, undefined, true);
        const target = invocation.policyBinding?.target;
        if (cutover && (invocation.consumedGavel !== true || typeof target !== "string")) {
          throw httpError(428, "迁移或回退需要落槌确认");
        }
        const result = cutover
          ? await runWithCall({ ...current(), cutoverConfirmed: true, consumedGavel: invocation.consumedGavel === true }, () =>
              atAccountTarget(target as string, run),
            )
          : await run();
        if (result instanceof OperationFailure) return result;
        const parsed = (spec.output as z.ZodType).parse(result);
        return result?.receipt && parsed && typeof parsed === "object" ? { ...parsed, receipt: result.receipt } : parsed;
      },
    });
  }

  const switchInput = z.object({
    version: z.string().optional(),
    sourceDir: z.string().optional(),
    nodeBin: z.string().optional(),
    skipProbe: z.boolean().optional(),
    probeTimeoutMs: z.int().min(MIN_PROBE_TIMEOUT_MS).max(MAX_PROBE_TIMEOUT_MS).optional(),
    updateWindowsBridge: z.boolean().optional(),
    updateServiceFiles: z.boolean().optional(),
  });
  for (const id of ["upgrade_apply", "upgrade_rollback"] as const) {
    register({
      id,
      moduleId: "governance",
      title: id === "upgrade_apply" ? "生效新版本" : "回退版本",
      description: "切换 Syn 的生效版本",
      inputSchema: switchInput,
      permission: "gavel",
      gavelCategory: "architecture_or_service_switch",
      mutating: true,
      async handler(input) {
        if ((input.updateServiceFiles || input.updateWindowsBridge) && dir !== path.resolve(defaultDataDir())) {
          throw httpError(400, "服务文件仅允许默认数据目录修改");
        }
        // router.invoke already holds one write slot for this mutating capability.
        const releaseSwitch = ctx.switchGuard.acquire(1);
        const settings = { ...input, dataDir: dir };
        let result;
        try {
          result =
            id === "upgrade_apply"
              ? await applyVersion({ ...settings, version: z.string().min(1).parse(input.version) })
              : await rollbackVersion({ ...settings, targetVersion: input.version });
        } catch (e) {
          if (e instanceof Error && e.message.startsWith("拒绝切换")) throw httpError(409, e.message);
          throw e;
        } finally {
          releaseSwitch();
        }
        const transition = result.state.history.at(-1)!;
        const versions = {
          beforeVersion: transition.fromVersion ?? "absent",
          afterVersion: transition.version,
          target: "kernel",
        };
        const { reloadHint, ...saved } = result;
        return {
          ...saved,
          ...(reloadHint !== undefined && { reloadHint }),
          receipt: { ...receipt(id, undefined, undefined, versions), ...versions },
        };
      },
    });
  }

  register({
    id: "desktop_upgrade_status",
    moduleId: "governance",
    title: "查询桌面端自升级状态",
    description: "查看 Syn 桌面端成对升级版本、备份与 D2 文件占用状态",
    inputSchema: z.object({
      installDir: z.string().min(1).optional(),
    }),
    permission: "normal",
    mutating: false,
    async handler(input) {
      const state = readDesktopUpgradeState(dir, { installDir: input.installDir });
      const targetDir = input.installDir ?? state.installDir ?? undefined;
      const lockReport = targetDir
        ? detectDesktopFileLocks(targetDir, {
            dataDir: dir,
            exeRelPath: state.exeRelPath ?? undefined,
            asarRelPath: state.asarRelPath ?? undefined,
          })
        : null;
      return { state, lockReport };
    },
  });

  register({
    id: "desktop_upgrade_apply",
    moduleId: "governance",
    title: "执行桌面端成对自升级",
    description: "通过 D2 占用检测与 D3 事务成对替换桌面端可执行文件与 app.asar（不改源码不 push）",
    inputSchema: z.object({
      version: z.string().min(1),
      packageDir: z.string().min(1),
      installDir: z.string().min(1),
      exeRelPath: z.string().min(1).optional(),
      asarRelPath: z.string().min(1).optional(),
    }),
    permission: "gavel",
    gavelCategory: "architecture_or_service_switch",
    mutating: true,
    async handler(input) {
      const result = applyDesktopPair({
        dataDir: dir,
        installDir: input.installDir,
        packageDir: input.packageDir,
        version: input.version,
        exeRelPath: input.exeRelPath,
        asarRelPath: input.asarRelPath,
      });
      const versions = {
        beforeVersion: result.previousVersion ?? "absent",
        afterVersion: result.version,
        target: "desktop",
      };
      return {
        ...result,
        receipt: { ...receipt("desktop_upgrade_apply", undefined, undefined, versions), ...versions },
      };
    },
  });

  register({
    id: "desktop_upgrade_rollback",
    moduleId: "governance",
    title: "回退桌面端上一正常版本",
    description: "通过 D2 占用检测与成对校验回退 Syn 桌面端至上一正常版本",
    inputSchema: z.object({
      installDir: z.string().min(1).optional(),
      backupId: z.string().min(1).optional(),
    }),
    permission: "gavel",
    gavelCategory: "architecture_or_service_switch",
    mutating: true,
    async handler(input) {
      const result = rollbackDesktopPair({
        dataDir: dir,
        installDir: input.installDir,
        backupId: input.backupId,
      });
      const versions = {
        beforeVersion: result.previousVersion ?? "unknown",
        afterVersion: result.restoredVersion,
        target: "desktop",
      };
      return {
        ...result,
        receipt: { ...receipt("desktop_upgrade_rollback", undefined, undefined, versions), ...versions },
      };
    },
  });
}

export function registerGavelOrigin(ctx: KernelContext, current: () => RouterCallContext | undefined) {
  // Both direct routes and CapabilityRegistry mint tickets through this gate.
  ctx.gavel.resolveOrigin = () => {
    const call = current();
    const value = (v: unknown) => typeof v === "string" && v.trim() && v.length <= 160 ? v.trim() : undefined;
    const originThreadId = value(call?.headers?.["x-syn-origin-thread-id"]) ?? value(call?.headers?.["x-syn-thread-id"]);
    return {
      originThreadId, originNodeId: ctx.machine.machineId,
      originProjectId: value(call?.headers?.["x-syn-origin-project-id"]) ?? value(call?.headers?.["x-syn-project-id"])
        ?? (originThreadId ? ctx.db.threads().find(t => t.threadId === originThreadId)?.projectId : undefined),
    };
  };
}
