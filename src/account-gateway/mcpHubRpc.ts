import { redactExactAndInternalTokens, redactSecrets } from "../shared/redaction";
import {
  authorizeToolCall,
  GLOBAL_CONFIG_WRITE_CAPABILITIES,
  resolveEffectiveAllowWrite,
  type SynHubCallerIdentity,
} from "../shared/contracts/synHubAuthz";
import {
  classifyToolForCodeMode,
  type SynHubCodeModeSettings,
} from "../shared/contracts/synHubCodeMode";
import type { PermissionsDomain } from "../shared/contracts/unifiedConfig";
import {
  describeMcpService,
  expandBilingualQueryConceptGroups,
} from "../shared/mcpServiceSummaries";
import type {
  GatewayMcpConnection,
  GatewayMcpProbeAllRequest,
  GatewayMcpProbeAllResponse,
} from "../shared/protocol";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import type { WorkerBlockedTool, WorkerCatalogTool } from "./codemodeWorker";
import type { CodeModeWorkerClient } from "./codemodeWorkerClient";
import { maskAccountSecrets, type McpVault } from "./mcpVault";
import { McpAuthRequiredError } from "./mcpHttpGuard";
import { StdioMcpGuard, initFrame } from "./mcpStdioGuard";
import { HubHttpGuard, type Entry } from "./mcpHubCatalog";
import {
  applyExternalToolMetaFailClosed,
  authzDeniedRpcError,
  buildToolAuthzContext,
  captureTurnEntryBinding,
  extractAnnotations,
  extractToolMutating,
  filterAuthorizedListedTools,
  getEndedTurnWriteError,
  getHostPermissionsPolicy,
  isServiceToolMetaWarm,
  lookupCachedToolMeta,
  recordServiceToolMeta,
  resolveServiceAllowWriteInputs,
  resolveSynLocalToolMeta,
  turnEndedDeniedRpcError,
  type CachedToolMeta,
} from "./mcpHubAuthz";
import { SYN_LOCAL_SERVICE_ID, type SynHubLocalBridge } from "./synHubLocalBridge";
import {
  buildHubCatalogSearchMatches,
  clampPaginationInt,
  matchesServerFilter,
  scoreToolAgainstConceptGroups,
  summarizeInputSchema,
} from "./mcpHubCatalogBridge";
import type { SynHubUsageStore } from "./synHubUsageStore";

export interface McpHubRpcHost {
  readonly entries: Map<string, Entry>;
  readonly vault: McpVault;
  readonly listBudgetMs: number;
  readonly temporaryGuards: Map<Entry, NonNullable<Entry["guard"]>>;
  readonly listing: Map<string, Promise<Row[]>>;
  readonly usageStore: SynHubUsageStore;
  readonly localBridge: SynHubLocalBridge;
  readonly codeModeClient: CodeModeWorkerClient;
  isClosed(): boolean;
  isProbing(): boolean;
  setProbing(value: boolean): void;
  getListRevision(): number;
  getListCache(): { at: number; key: string; tools: Row[] } | undefined;
  setListCache(cache: { at: number; key: string; tools: Row[] } | undefined): void;
  invalidate(): void;
  buildGuard(e: Entry): void;
  needsAuth(e: Entry): boolean;
  connections(): GatewayMcpConnection[];
  getCodeModeLimits(): SynHubCodeModeSettings;
  getPermissionsPolicy?(): PermissionsDomain;
  getServiceAllowWriteOverride?(serviceId: string): boolean | undefined;
  hasActiveTurnIdentity?(threadId: string, expectedTurnId?: string): boolean;
  resolveLiveCaller?(caller: SynHubCallerIdentity): SynHubCallerIdentity;
  ensureServiceReadyForCall(serviceId: string): Promise<void>;
}

const textToolResult = (id: unknown, text: string, isError = false): Row => ({
  jsonrpc: "2.0",
  id,
  result: { ...(isError ? { isError: true } : {}), content: [{ type: "text", text }] },
});

export function servicePrefixForName(entries: ReadonlyMap<string, Entry>, name: string) {
  if (name.startsWith(SYN_LOCAL_SERVICE_ID + "__")) return SYN_LOCAL_SERVICE_ID;
  let prefix: string | undefined;
  for (const id of entries.keys())
    if (name.startsWith(id + "__") && (prefix === undefined || id.length > prefix.length)) prefix = id;
  return prefix;
}

export function cachedToolsSnapshotFromList(
  entries: ReadonlyMap<string, Entry>,
  tools: Row[],
): Array<{ name: string; serverId?: string; description?: string }> {
  const snapshot: Array<{ name: string; serverId?: string; description?: string }> = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    const serverId = servicePrefixForName(entries, tool.name);
    const description =
      typeof tool.description === "string" && tool.description
        ? tool.description
        : undefined;
    snapshot.push({
      name: tool.name,
      ...(serverId ? { serverId } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  }
  return snapshot;
}

async function listServiceTools(
  guard: NonNullable<Entry["guard"]>,
  id: string,
  frame: Row,
  listBudgetMs: number,
): Promise<Row[]> {
  const deadline = Date.now() + listBudgetMs;
  const tools: Row[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error("timeout");
    let timer: NodeJS.Timeout | undefined;
    const work = guard.request({
      jsonrpc: "2.0",
      id: frame.id ?? 0,
      method: "tools/list",
      params: { cursor },
    });
    // The budget may abandon an in-flight request; swallow its late outcome.
    void work.catch(() => undefined);
    const r = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("timeout")), remaining);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!Array.isArray(r.result?.tools)) throw Error("list failed");
    tools.push(
      ...r.result.tools.map((t: Row) => ({
        ...t,
        name: id + "__" + t.name,
      })),
    );
    cursor = typeof r.result.nextCursor === "string" ? r.result.nextCursor : undefined;
    if (cursor && seen.has(cursor)) throw Error("list failed");
    if (cursor) {
      if (seen.size >= 1000) throw Error("list failed");
      seen.add(cursor);
    } else break;
  }
  return tools;
}

async function listEntries(host: McpHubRpcHost, targets: Entry[], frame: Row): Promise<Row[]> {
  const revision = host.getListRevision();
  const lists = await Promise.all(
    targets.map(async (e) => {
      const guard = e.guard;
      if (!guard) return [];
      const wasConnected = guard.running && !host.needsAuth(e);
      try {
        const tools = await listServiceTools(guard, e.info.id, frame, host.listBudgetMs);
        if (host.entries.get(e.info.id) !== e || e.guard !== guard) return [];
        e.info.toolCount = tools.length;
        e.info.detail = "已连接";
        e.lastError = undefined;
        e.lastCheckedAt = new Date().toISOString();
        recordServiceToolMeta(host, e.info.id, tools, revision);
        return tools;
      } catch (error) {
        if (host.entries.get(e.info.id) !== e || e.guard !== guard) return [];
        const needsAuth = error instanceof McpAuthRequiredError;
        if (needsAuth && wasConnected && e.lastError !== "authorization required") host.invalidate();
        e.info.toolCount = null;
        const errMsg = error instanceof Error ? host.vault.redact(redactSecrets(error.message), e.info.id).slice(0, 180) : "";
        e.info.detail =
          error instanceof Error && error.message === "timeout"
            ? "工具清单超时"
            : needsAuth ? "需要授权" : (errMsg || "工具清单暂不可用");
        e.lastError = e.info.detail;
        e.lastCheckedAt = new Date().toISOString();
        return [];
      }
    }),
  );
  return lists.flat();
}

function cachedList(host: McpHubRpcHost, ids: string[], frame: Row): Promise<Row[]> {
  const key = ids.join(","), revision = host.getListRevision();
  const cached = host.getListCache();
  if (cached && cached.key === key && Date.now() - cached.at < 30000)
    return Promise.resolve(cached.tools);
  const active = host.listing.get(key);
  if (active) return active;
  const targets = ids.map(id => host.entries.get(id))
    .filter((e): e is Entry => !!e?.guard && e.info.enabled);
  const task = listEntries(host, targets, frame).then(tools => {
    if (revision === host.getListRevision()) host.setListCache({ at: Date.now(), key, tools });
    return tools;
  }).finally(() => host.listing.delete(key));
  host.listing.set(key, task);
  return task;
}

function hubTools(host: McpHubRpcHost) {
  const connStatus = new Map(host.connections().map((c) => [c.id, c.status]));
  const summaryParts = [...host.entries.values()]
    .filter((e) => e.info.enabled)
    .map((e) => {
      const state = host.needsAuth(e) || connStatus.get(e.info.id) === "needs_auth"
        ? "需授权"
        : e.guard?.running ? "已连接" : e.lastError ? "异常" : "已授权待连";
      return `${e.info.name ?? e.info.id}(${state}${typeof e.info.toolCount === "number" ? "/" + e.info.toolCount + "工具" : ""})`;
    });
  const localCount = host.localBridge.getCachedToolCount();
  if (localCount !== null && localCount > 0) {
    summaryParts.push(`syn-local(本机/${localCount}工具)`);
  }
  const summary = summaryParts.join("、");
  return [
    {
      name: "find_tools",
      description: `按中英文关键词或服务筛选外部 MCP 与 syn-local 本机工具（支持分页摘要，已授权待连服务调用时自动连接）。可用服务: ${summary || "无"}`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "可选中英文关键词（如 '设计稿'、'配音'、'数据库'、'issue'）" },
          server: { type: "string", description: "可选服务名或服务 ID（如 'figma'、'linear'、'syn-local'）" },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "分页条数（默认 20）" },
          offset: { type: "integer", minimum: 0, description: "分页起始偏移（默认 0）" },
          includeSchema: { type: "boolean", description: "是否附带完整 inputSchema（默认 false 以节省上下文）" },
          codeModeOnly: { type: "boolean", description: "仅返回可进入 execute_code 批量编排的工具" },
        },
      },
    },
    {
      name: "call_tool",
      description: "单步调用 find_tools 找到的外部 MCP 工具或 syn-local 本机无状态工具",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "完整工具名（格式 <serviceId>__<toolName>）" },
          arguments: { type: "object", description: "工具输入参数对象" },
        },
        required: ["name"],
      },
    },
    {
      name: "execute_code",
      description:
        "在隔离 @opencode/codemode 沙箱中执行受限 JavaScript 短代码，一次编排多步只读查询、并行 Promise.all、循环过滤与跨服务聚合（含 syn-local 本机能力）。" +
        '脚本内通过 `await tools.<service>.<tool>(args)`（服务 ID 含 `-` 时写 `await tools["syn-local"].kb_search({ query: "..." })`）调用工具，或 `await search("关键词")` 查看精确调用路径与 TypeScript 签名；顶层直接 `return` 结构化结果。无 fs/fetch/外部模块权限；写入或高危工具请改用单步 call_tool。',
      inputSchema: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description: "受限 JavaScript 短代码（顶层支持 await 与 return）",
          },
          servers: {
            type: "array",
            items: { type: "string" },
            description: "可选：仅装载指定服务 ID 列表以加快执行（留空默认装载全部就绪服务与 syn-local）",
          },
        },
        required: ["code"],
      },
    },
  ];
}

async function findToolsReply(host: McpHubRpcHost, frame: Row, caller?: SynHubCallerIdentity): Promise<Row> {
  const effectiveCaller: SynHubCallerIdentity = caller ?? { role: "main" };
  const permissions = getHostPermissionsPolicy(host);
  const args = isRow(frame.params?.arguments) ? frame.params.arguments : {};
  const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
  const serverNeedle = typeof args.server === "string" ? args.server.trim().toLowerCase() : "";
  const limit = clampPaginationInt(args.limit, 20, 1, 100);
  const offset = clampPaginationInt(args.offset, 0, 0, 100_000);
  const includeSchema = args.includeSchema === true;
  const codeModeOnly = args.codeModeOnly === true;

  const conns = host.connections();
  const connById = new Map(conns.map((c) => [c.id, c]));

  const ids = [...host.entries.values()]
    .filter((e) => {
      if (!e.info.enabled) return false;
      const summary = describeMcpService(e.info.id) ?? describeMcpService(e.info.name) ?? e.info.description;
      return matchesServerFilter(serverNeedle, { id: e.info.id, name: e.info.name, summary });
    })
    .map((e) => e.info.id);

  const synLocalMeta = host.localBridge.getServiceMetadata();
  const includeSynLocal = matchesServerFilter(serverNeedle, {
    id: synLocalMeta.id,
    name: synLocalMeta.name,
    summary: synLocalMeta.description,
  });

  const shouldQueryCatalog = includeSynLocal && !codeModeOnly;
  const [externalTools, localTools, catalogResult] = await Promise.all([
    cachedList(host, ids, frame),
    includeSynLocal ? host.localBridge.listTools() : Promise.resolve([]),
    shouldQueryCatalog
      ? host.localBridge.fetchCatalog({ includeRemoteNodes: true })
      : Promise.resolve(null),
  ]);

  const allRawTools = [...externalTools, ...localTools];
  const conceptGroups = expandBilingualQueryConceptGroups(rawQuery);

  interface RankedToolEntry {
    tool: Row;
    serverId: string;
    bareName: string;
    score: number;
    readOnly: boolean;
    codeModeTier: string;
    codeModeAdmitted: boolean;
    allowed: boolean;
    denyReason?: string;
  }

  const matched: RankedToolEntry[] = [];

  for (const t of allRawTools) {
    const fullName = String(t.name ?? "");
    const sid = servicePrefixForName(host.entries, fullName);
    if (!sid) continue;
    const bareName = fullName.slice(sid.length + 2);
    const conn = connById.get(sid);
    const annotations = extractAnnotations(t);
    const mutating = extractToolMutating(t);
    const authzCtx = buildToolAuthzContext(host, effectiveCaller, sid, { annotations, mutating }, permissions);
    const singleStepAuth = authorizeToolCall(authzCtx, sid, bareName, "find_tools");
    if (
      !singleStepAuth.allowed &&
      (singleStepAuth.code === "GROUP_PERMISSION_DENIED" ||
        (sid === SYN_LOCAL_SERVICE_ID &&
          GLOBAL_CONFIG_WRITE_CAPABILITIES.has(bareName.toLowerCase()) &&
          singleStepAuth.code === "GLOBAL_CONFIG_ROLE_DENIED"))
    ) {
      continue;
    }
    const codeModeAuth = authorizeToolCall(authzCtx, sid, bareName, "execute_code");
    const allowWriteResolved = resolveEffectiveAllowWrite(authzCtx);
    const verdict = classifyToolForCodeMode({
      serviceId: sid,
      bareToolName: bareName,
      annotations,
      serviceAllowWrite: allowWriteResolved.codeModeAllowWrite,
      mutating,
    });
    if (codeModeOnly && !codeModeAuth.allowed) continue;

    const serviceName = sid === SYN_LOCAL_SERVICE_ID ? synLocalMeta.name : (conn?.name ?? sid);
    const zhSummary =
      describeMcpService(sid) ??
      describeMcpService(serviceName) ??
      (sid === SYN_LOCAL_SERVICE_ID ? synLocalMeta.description : "");
    const serviceDesc =
      sid === SYN_LOCAL_SERVICE_ID
        ? synLocalMeta.description
        : [zhSummary, conn?.description ?? ""].filter(Boolean).join(" ");
    const paramNames =
      isRow(t.inputSchema) && isRow(t.inputSchema.properties)
        ? Object.keys(t.inputSchema.properties).join(" ")
        : "";

    const score = scoreToolAgainstConceptGroups(conceptGroups, {
      bareNameLower: bareName.toLowerCase(),
      fullNameLower: serverNeedle ? bareName.toLowerCase() : fullName.toLowerCase(),
      serviceIdLower: serverNeedle ? "" : sid.toLowerCase(),
      serviceNameLower: serverNeedle ? "" : serviceName.toLowerCase(),
      serviceSummaryLower: serverNeedle ? "" : serviceDesc.toLowerCase(),
      toolDescLower: String(t.description ?? "").toLowerCase(),
      paramNamesLower: paramNames.toLowerCase(),
    });
    if (score <= 0) continue;

    matched.push({
      tool: t,
      serverId: sid,
      bareName,
      score,
      readOnly: singleStepAuth.isReadOnly,
      codeModeTier: codeModeAuth.admittedByException ? "write_service_allowed" : verdict.tier,
      codeModeAdmitted: codeModeAuth.allowed,
      allowed: singleStepAuth.allowed,
      ...(singleStepAuth.allowed ? {} : { denyReason: singleStepAuth.reason }),
    });
  }

  const catalogMatches =
    catalogResult?.ok && catalogResult.items.length > 0
      ? buildHubCatalogSearchMatches({
          items: catalogResult.items,
          conceptGroups,
          callerRole: effectiveCaller.role,
          includeSchema,
          summarizeInputSchema,
          authorizeToolboxEntry: (invokeCap, entry) => {
            const authzCtx = buildToolAuthzContext(
              host,
              effectiveCaller,
              SYN_LOCAL_SERVICE_ID,
              { annotations: { readOnlyHint: !entry.mutating }, mutating: entry.mutating },
              permissions,
            );
            const decision = authorizeToolCall(authzCtx, SYN_LOCAL_SERVICE_ID, invokeCap, "find_tools");
            return {
              allowed: decision.allowed,
              code: decision.code,
              reason: decision.reason,
              isReadOnly: decision.isReadOnly,
            };
          },
        })
      : [];

  interface CombinedCardEntry {
    score: number;
    sortLen: number;
    sortName: string;
    serverId: string;
    card: Row;
  }

  const combined: CombinedCardEntry[] = matched.map((entry) => {
    const rawDesc = typeof entry.tool.description === "string" ? entry.tool.description.trim() : "";
    const compactDesc = rawDesc.length > 180 ? rawDesc.slice(0, 179) + "…" : rawDesc;
    const card: Row = {
      name: String(entry.tool.name),
      serverId: entry.serverId,
      description: compactDesc,
      readOnly: entry.readOnly,
      codeModeTier: entry.codeModeTier,
      codeModeAdmitted: entry.codeModeAdmitted,
      allowed: entry.allowed,
      callerRole: effectiveCaller.role,
      ...(entry.denyReason ? { denyReason: entry.denyReason } : {}),
    };
    return {
      score: entry.score,
      sortLen: entry.bareName.length,
      sortName: String(entry.tool.name),
      serverId: entry.serverId,
      card,
      _toolSchema: entry.tool.inputSchema,
    } as CombinedCardEntry & { _toolSchema?: unknown };
  });

  for (const item of catalogMatches) {
    combined.push({
      score: item.score,
      sortLen: item.sortName.length,
      sortName: item.sortName,
      serverId: item.serverId,
      card: item.card,
    });
  }

  if (conceptGroups.length > 0) {
    combined.sort(
      (a, b) =>
        b.score - a.score ||
        a.sortLen - b.sortLen ||
        a.sortName.localeCompare(b.sortName),
    );
  }

  const total = combined.length;
  const sliced = combined.slice(offset, offset + limit);
  const attachCompactParams = !includeSchema && (Boolean(rawQuery) || Boolean(serverNeedle)) && total <= 10;

  const pageTools = sliced.map((entry) => {
    const rawSchema = (entry as CombinedCardEntry & { _toolSchema?: unknown })._toolSchema;
    if (rawSchema !== undefined) {
      if (includeSchema && isRow(rawSchema)) {
        entry.card.inputSchema = rawSchema;
      } else if (attachCompactParams) {
        const paramSummary = summarizeInputSchema(rawSchema);
        if (paramSummary) entry.card.parameters = paramSummary;
      }
    }
    return entry.card;
  });

  if (rawQuery || serverNeedle) {
    host.usageStore.recordFindTouch(new Set(sliced.map((item) => item.serverId)));
  }

  // Build refreshed connections list after cachedList may have updated status/toolCount
  const freshConns = host.connections();
  const servers: Row[] = freshConns
    .filter((c) => ids.includes(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      toolCount: c.toolCount ?? null,
      allowWrite: Boolean(c.allowWrite),
      ...(describeMcpService(c.id) ?? describeMcpService(c.name) ?? c.description
        ? { summary: describeMcpService(c.id) ?? describeMcpService(c.name) ?? c.description }
        : {}),
    }));

  if (includeSynLocal && (localTools.length > 0 || catalogMatches.length > 0)) {
    servers.push({
      id: synLocalMeta.id,
      name: synLocalMeta.name,
      status: "connected",
      toolCount: localTools.length + catalogMatches.length,
      allowWrite: resolveEffectiveAllowWrite(
        resolveServiceAllowWriteInputs(host, SYN_LOCAL_SERVICE_ID, permissions),
      ).displayAllowWrite,
      summary: synLocalMeta.description,
    });
  }

  const catalogWarnings: string[] = [];
  if (catalogResult && !catalogResult.ok && catalogResult.error) {
    catalogWarnings.push(`本机统一工具目录暂不可用（${catalogResult.error}），已仅返回外部 MCP 与静态能力结果。`);
  }
  if (catalogResult?.warnings?.length) {
    catalogWarnings.push(...catalogResult.warnings);
  }
  const catalogIncomplete = Boolean(catalogResult && (!catalogResult.ok || catalogResult.incomplete));

  const hasMore = offset + pageTools.length < total;
  return textToolResult(frame.id, JSON.stringify({
    tools: pageTools,
    servers,
    total,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + pageTools.length : null,
    ...(catalogIncomplete ? { catalogIncomplete: true } : {}),
    ...(catalogWarnings.length > 0 ? { catalogWarnings } : {}),
  }));
}

async function ensureExternalToolMeta(
  host: McpHubRpcHost,
  serviceId: string,
  fullToolName: string,
  frame: Row,
): Promise<CachedToolMeta | null> {
  const existing = lookupCachedToolMeta(host, fullToolName, serviceId);
  if (existing) return existing;
  if (!isServiceToolMetaWarm(host, serviceId)) {
    const entry = host.entries.get(serviceId);
    if (entry?.guard && entry.info.enabled && !entry.legacyNoTarget) {
      await listEntries(host, [entry], frame);
    }
  }
  return lookupCachedToolMeta(host, fullToolName, serviceId);
}

// Business results may contain presigned URLs, cursors and original artifacts.
// Only replace registered credentials, before encoding the transport JSON.
function maskHubResult(host: McpHubRpcHost, value: unknown): unknown {
  if (typeof value === "string") return maskAccountSecrets(host.vault.redact(redactExactAndInternalTokens(value)));
  if (Array.isArray(value)) return value.map((item) => maskHubResult(host, item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskHubResult(host, item)]));
}

function encodeHubResult(host: McpHubRpcHost, value: unknown): string {
  const safe = maskHubResult(host, value);
  return typeof safe === "string" ? safe : JSON.stringify(safe ?? null);
}

async function callToolReply(host: McpHubRpcHost, frame: Row, caller?: SynHubCallerIdentity): Promise<Row> {
  const effectiveCaller: SynHubCallerIdentity = caller ?? { role: "main" };
  const turnBinding = captureTurnEntryBinding(host, effectiveCaller);
  const args = isRow(frame.params?.arguments) ? frame.params.arguments : {};
  const name = args.name;
  if (typeof name !== "string" || !name) {
    return { jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "Invalid params" } };
  }
  const toolArgs = isRow(args.arguments) ? args.arguments : {};

  if (name.startsWith(SYN_LOCAL_SERVICE_ID + "__")) {
    const bareId = name.slice(SYN_LOCAL_SERVICE_ID.length + 2);
    const rawLocalMeta = await resolveSynLocalToolMeta(host, name, effectiveCaller.role, "syn_local", getHostPermissionsPolicy(host));
    const liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(effectiveCaller) : effectiveCaller;
    const livePermissions = getHostPermissionsPolicy(host);
    const localMeta = applyExternalToolMetaFailClosed(host, SYN_LOCAL_SERVICE_ID, rawLocalMeta, liveCaller.role, "syn_local", livePermissions);
    const decision = authorizeToolCall(
      buildToolAuthzContext(host, liveCaller, SYN_LOCAL_SERVICE_ID, localMeta, livePermissions),
      SYN_LOCAL_SERVICE_ID, bareId, "syn_local",
    );
    if (!decision.allowed) {
      host.usageStore.recordBlockedCall(SYN_LOCAL_SERVICE_ID);
      return textToolResult(frame.id, decision.reason ?? `工具 ${name} 已被权限策略拦截。`, true);
    }
    const turnEndedErr = getEndedTurnWriteError(host, turnBinding, decision.isReadOnly, name);
    if (turnEndedErr) {
      host.usageStore.recordBlockedCall(SYN_LOCAL_SERVICE_ID);
      return textToolResult(frame.id, turnEndedErr, true);
    }
    host.usageStore.recordSingleToolCall(SYN_LOCAL_SERVICE_ID, { isReadOnly: decision.isReadOnly });
    const outcome = await host.localBridge.invokeTool(bareId, toolArgs, liveCaller);
    if (outcome.ok) {
      return textToolResult(frame.id, encodeHubResult(host, outcome.value));
    }
    if (outcome.ticket || outcome.code || outcome.status === 428) {
      return textToolResult(
        frame.id,
        encodeHubResult(host, {
          error: host.vault.redact(redactSecrets(outcome.error)).slice(0, 240),
          ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.targetNode ? { targetNode: outcome.targetNode } : {}),
          ...(outcome.ticket ? { ticket: outcome.ticket } : {}),
        }),
        true,
      );
    }
    return textToolResult(frame.id, host.vault.redact(redactSecrets(outcome.error)).slice(0, 240), true);
  }

  let dispatchCaller = effectiveCaller;
  const sid = servicePrefixForName(host.entries, name);
  if (sid) {
    const bareName = name.slice(sid.length + 2);
    await host.ensureServiceReadyForCall?.(sid);
    const rawToolMeta = await ensureExternalToolMeta(host, sid, name, frame);
    const liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(effectiveCaller) : effectiveCaller;
    dispatchCaller = liveCaller;
    const livePermissions = getHostPermissionsPolicy(host);
    const toolMeta = applyExternalToolMetaFailClosed(host, sid, rawToolMeta, liveCaller.role, "call_tool", livePermissions);
    const decision = authorizeToolCall(
      buildToolAuthzContext(host, liveCaller, sid, toolMeta, livePermissions),
      sid, bareName, "call_tool",
    );
    if (!decision.allowed) {
      host.usageStore.recordBlockedCall(sid);
      return textToolResult(frame.id, decision.reason ?? `工具 ${name} 已被权限策略拦截。`, true);
    }
    const turnEndedErr = getEndedTurnWriteError(host, turnBinding, decision.isReadOnly, name);
    if (turnEndedErr) {
      host.usageStore.recordBlockedCall(sid);
      return textToolResult(frame.id, turnEndedErr, true);
    }
    host.usageStore.recordSingleToolCall(sid, { isReadOnly: decision.isReadOnly });
  }

  try {
    const reply = await executeMcpRpc(host, {
      jsonrpc: "2.0", id: 0, method: "tools/call", params: { name, arguments: toolArgs },
    }, dispatchCaller, { skipAuthz: Boolean(sid) });
    if (reply.error) {
      const text = reply.error.data?.kind === "MCP_AUTH_REQUIRED"
        ? "此服务尚未登录，请在 Syn 的 MCP 连接中授权或更新凭据后重试。"
        : typeof reply.error.message === "string"
          ? host.vault.redact(reply.error.message).split(/[\r\n]/, 1)[0].slice(0, 240)
          : "工具调用失败";
      return textToolResult(frame.id, text, true);
    }
    return { jsonrpc: "2.0", id: frame.id, result: reply.result };
  } catch (err) {
    const errMsg = err instanceof Error ? redactSecrets(err.message).split(/[\r\n]/, 1)[0].slice(0, 240) : "工具调用失败";
    return textToolResult(frame.id, errMsg || "工具调用失败", true);
  }
}

function unwrapMcpCallResultForCodeMode(
  host: McpHubRpcHost,
  serviceId: string,
  reply: Row,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (reply.error) {
    const errText =
      reply.error.data?.kind === "MCP_AUTH_REQUIRED"
        ? `服务 ${serviceId} 尚未登录或网页授权已过期，请先完成授权后重试。`
        : typeof reply.error.message === "string"
          ? host.vault.redact(redactSecrets(reply.error.message), serviceId).slice(0, 240)
          : "工具调用失败";
    return { ok: false, error: errText };
  }

  const res = reply.result;
  if (!isRow(res)) {
    return { ok: true, value: res ?? null };
  }

  if (res.isError === true) {
    const firstText =
      Array.isArray(res.content) && isRow(res.content[0]) && typeof res.content[0].text === "string"
        ? res.content[0].text
        : JSON.stringify(res);
    return {
      ok: false,
      error: host.vault.redact(redactSecrets(firstText), serviceId).slice(0, 240) || "工具返回错误",
    };
  }

  if (res.structuredContent !== undefined) {
    return { ok: true, value: res.structuredContent };
  }

  if (Array.isArray(res.content)) {
    if (res.content.length === 1 && isRow(res.content[0]) && res.content[0].type === "text" && typeof res.content[0].text === "string") {
      const rawText = res.content[0].text;
      try {
        return { ok: true, value: JSON.parse(rawText) };
      } catch {
        return { ok: true, value: rawText };
      }
    }
    const allText = res.content.every((c: unknown) => isRow(c) && c.type === "text" && typeof c.text === "string");
    if (allText) {
      return { ok: true, value: res.content.map((c: Row) => String(c.text)).join("\n") };
    }
  }

  return { ok: true, value: res };
}

async function executeCodeReply(host: McpHubRpcHost, frame: Row, caller?: SynHubCallerIdentity): Promise<Row> {
  const effectiveCaller: SynHubCallerIdentity = caller ?? { role: "main" };
  const turnBinding = captureTurnEntryBinding(host, effectiveCaller);
  const permissions = getHostPermissionsPolicy(host);
  const args = isRow(frame.params?.arguments) ? frame.params.arguments : {};
  const code = typeof args.code === "string" ? args.code : "";
  if (!code.trim()) {
    return {
      jsonrpc: "2.0",
      id: frame.id,
      error: { code: -32602, message: "Invalid params: `code` must be a non-empty string" },
    };
  }

  const serverFilter = Array.isArray(args.servers)
    ? new Set(
        (args.servers as unknown[])
          .filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s: string) => s.trim().toLowerCase()),
      )
    : null;

  const ids = [...host.entries.values()]
    .filter(
      (e) =>
        e.info.enabled &&
        (!serverFilter ||
          serverFilter.has(e.info.id.toLowerCase()) ||
          (e.info.name ? serverFilter.has(e.info.name.toLowerCase()) : false)),
    )
    .map((e) => e.info.id);

  const includeSynLocal = !serverFilter || serverFilter.has(SYN_LOCAL_SERVICE_ID);

  const [externalTools, localTools] = await Promise.all([
    cachedList(host, ids, frame),
    includeSynLocal ? host.localBridge.listTools() : Promise.resolve([]),
  ]);

  const synLocalMeta = host.localBridge.getServiceMetadata();
  const admittedCatalog: WorkerCatalogTool[] = [];
  const blockedCatalog: WorkerBlockedTool[] = [];
  const toolMetaMap = new Map<string, { annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | null; mutating?: boolean }>();

  for (const t of [...externalTools, ...localTools]) {
    const fullToolName = String(t.name ?? "");
    const serviceId = servicePrefixForName(host.entries, fullToolName);
    if (!serviceId) continue;
    const bareToolName = fullToolName.slice(serviceId.length + 2);
    const entry = host.entries.get(serviceId);
    const allowWriteResolved = resolveEffectiveAllowWrite(
      resolveServiceAllowWriteInputs(host, serviceId, permissions),
    );
    const annotations = extractAnnotations(t);
    const mutating = extractToolMutating(t);
    toolMetaMap.set(fullToolName, { annotations, mutating });

    const decision = authorizeToolCall(
      buildToolAuthzContext(host, effectiveCaller, serviceId, { annotations, mutating }, permissions),
      serviceId,
      bareToolName,
      "execute_code",
    );

    if (decision.allowed) {
      admittedCatalog.push({
        fullToolName,
        serviceId,
        serviceName: serviceId === SYN_LOCAL_SERVICE_ID ? synLocalMeta.name : entry?.info.name,
        serviceDescription:
          serviceId === SYN_LOCAL_SERVICE_ID ? synLocalMeta.description : entry?.info.description,
        serviceAllowWrite:
          serviceId === SYN_LOCAL_SERVICE_ID ? false : allowWriteResolved.codeModeAllowWrite,
        ...(decision.admittedByException ? { admittedByException: true } : {}),
        ...(mutating !== undefined ? { mutating } : {}),
        bareToolName,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: isRow(t.inputSchema) ? t.inputSchema : { type: "object", properties: {} },
        ...(isRow(t.outputSchema) ? { outputSchema: t.outputSchema } : {}),
        annotations,
      });
    } else {
      blockedCatalog.push({
        fullToolName,
        serviceId,
        bareToolName,
        annotations,
        serviceAllowWrite: allowWriteResolved.codeModeAllowWrite,
        ...(mutating !== undefined ? { mutating } : {}),
        ...(decision.code ? { denyCode: decision.code } : {}),
        ...(decision.reason ? { denyReason: decision.reason } : {}),
      });
    }
  }

  const limits = host.getCodeModeLimits();
  const hostBlockedCallKeys = new Set<string>();

  const outcome = await host.codeModeClient.execute({
    code,
    limits,
    catalog: admittedCatalog,
    blockedCatalog,
    onToolCall: async (call) => {
      // C-06: For external services, ensure connection readiness FIRST so zero wait window exists
      // between live authorization re-check and the final outbound dispatch.
      if (call.serviceId !== SYN_LOCAL_SERVICE_ID) {
        await host.ensureServiceReadyForCall?.(call.serviceId);
      }

      const liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(effectiveCaller) : effectiveCaller;
      const livePermissions = getHostPermissionsPolicy(host);
      const liveMeta =
        toolMetaMap.get(call.fullToolName) ??
        (call.serviceId === SYN_LOCAL_SERVICE_ID
          ? await resolveSynLocalToolMeta(
              host,
              call.fullToolName,
              liveCaller.role,
              "execute_code",
              livePermissions,
            )
          : applyExternalToolMetaFailClosed(
              host,
              call.serviceId,
              lookupCachedToolMeta(host, call.fullToolName, call.serviceId),
              liveCaller.role,
              "execute_code",
              livePermissions,
            ));

      const decision = authorizeToolCall(
        buildToolAuthzContext(host, liveCaller, call.serviceId, liveMeta, livePermissions),
        call.serviceId,
        call.bareToolName,
        "execute_code",
      );
      if (!decision.allowed) {
        hostBlockedCallKeys.add(call.callKey);
        host.usageStore.recordBlockedCall(call.serviceId);
        return {
          ok: false,
          error: decision.reason ?? `工具 ${call.fullToolName} 未获准进入 Code Mode，请改用单步 call_tool。`,
        };
      }

      const turnEndedErr = getEndedTurnWriteError(host, turnBinding, decision.isReadOnly, call.fullToolName);
      if (turnEndedErr) {
        hostBlockedCallKeys.add(call.callKey);
        host.usageStore.recordBlockedCall(call.serviceId);
        return { ok: false, error: turnEndedErr };
      }

      const callArgs = isRow(call.input) ? call.input : {};
      if (call.serviceId === SYN_LOCAL_SERVICE_ID) {
        return host.localBridge.invokeTool(call.bareToolName, callArgs, liveCaller);
      }

      const reply = await executeMcpRpc(
        host,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "tools/call",
          params: {
            name: call.fullToolName,
            arguments: callArgs,
          },
        },
        liveCaller,
        { skipAuthz: true },
      );
      return unwrapMcpCallResultForCodeMode(host, call.serviceId, reply);
    },
  });

  if (!outcome.ok) {
    // Fail-open circuit breaker: worker crashed, OOM'd, or could not start -> degrade gracefully without crashing Hub
    return textToolResult(frame.id, encodeHubResult(host, {
      ok: false, degraded: true, fallback: "find_tools_and_call_tool",
      reason: outcome.reason, message: outcome.message,
    }), true);
  }

  const report = outcome.report;
  // Exclude failed/rejected calls and any call blocked on host-side gate so blocked writes never increment writeCalls
  const workerExecuted = report.executedCalls.filter(
    (ev) =>
      ev.ok !== false &&
      ev.status === "success" &&
      !(ev.callKey && hostBlockedCallKeys.has(ev.callKey)),
  );
  host.usageStore.recordCodeModeOutcome({ executedCalls: workerExecuted, blockedCalls: report.blockedCalls });
  return textToolResult(frame.id, encodeHubResult(host, report), !report.ok);
}

export async function probeAllMcpServices(
  host: McpHubRpcHost,
  { includeStdio = false }: GatewayMcpProbeAllRequest = {},
): Promise<GatewayMcpProbeAllResponse> {
  if (host.isProbing()) fail("检测正在进行", 409);
  host.setProbing(true);
  let checkedCount = 0, failedCount = 0;
  const entries = [...host.entries.values()];
  const probe = async (entry: Entry) => {
    const original = entry.guard;
    if (host.isClosed() || !entry.info.enabled || host.entries.get(entry.info.id) !== entry) return;
    checkedCount++;
    if (original?.running) {
      entry.lastError = undefined;
      entry.lastCheckedAt = new Date().toISOString();
      return;
    }
    const copy: Entry = { ...entry, guard: undefined };
    host.buildGuard(copy);
    const guard = copy.guard;
    if (guard) host.temporaryGuards.set(entry, guard);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!guard) throw Error("服务缺少连接配置");
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("检测超时（10 秒）")), 10000);
      });
      const reply = await Promise.race([guard.request({ jsonrpc: "2.0", id: 0, method: "tools/list" }), deadline]);
      if (!Array.isArray(reply.result?.tools)) throw Error("工具清单暂不可用");
      if (entry.guard !== original) return;
      entry.info.toolCount = reply.result.tools.length;
      entry.lastError = undefined;
    } catch (err) {
      failedCount++;
      if (entry.guard !== original) return;
      const timedOut = err instanceof Error && err.message === "检测超时（10 秒）";
      const errMsg = err instanceof Error ? host.vault.redact(redactSecrets(err.message), entry.info.id).slice(0, 180) : "";
      entry.lastError = !guard ? "服务缺少连接配置" : timedOut ? "检测超时（10 秒）" :
        err instanceof McpAuthRequiredError ? "需要授权" : (errMsg || "工具清单暂不可用");
      if (!timedOut) entry.info.toolCount = null;
    } finally {
      clearTimeout(timer);
      host.temporaryGuards.delete(entry);
      if (guard instanceof StdioMcpGuard) await guard.closeAndWait();
      else if (guard) {
        if (!host.isClosed() && host.entries.get(entry.info.id) === entry && entry.guard === original &&
            original instanceof HubHttpGuard && !original.running && !original.inFlight &&
            (guard.needsAuth || (guard.running && !entry.lastError))) {
          original.close();
          entry.guard = guard;
        } else guard.close();
      }
    }
    entry.lastCheckedAt = new Date().toISOString();
  };
  try {
    const remote = entries.filter(e => e.kind === "http" || e.kind === "sse").values();
    const worker = async () => { for (const e of remote) await probe(e); };
    await Promise.all([worker(), worker(), worker()]);
    if (includeStdio) for (const e of entries) if (e.kind === "stdio") await probe(e);
    host.invalidate();
    return { checkedCount, failedCount, skippedCount: entries.length - checkedCount, connections: host.connections() };
  } finally { host.setProbing(false); }
}

export async function probeMcpService(host: McpHubRpcHost, id: string): Promise<GatewayMcpConnection> {
  const e = host.entries.get(id);
  if (!e) fail("Unknown service", 404);
  const guard = e.guard;
  if (!guard) fail("Service unavailable", 404);
  try {
    const r = await guard.request({
      jsonrpc: "2.0",
      id: 0,
      method: "tools/list",
    });
    if (!Array.isArray(r.result?.tools)) throw Error("Tools unavailable");
    if (host.entries.get(id) !== e || e.guard !== guard) fail("Service changed while probing", 409);
    e.info.toolCount = r.result.tools.length;
    e.lastError = undefined;
    e.info.detail = "已连接";
  } catch (error) {
    if (host.entries.get(id) !== e || e.guard !== guard) fail("Service changed while probing", 409);
    e.info.toolCount = null;
    const errMsg = error instanceof Error ? host.vault.redact(redactSecrets(error.message), id).slice(0, 180) : "";
    e.info.detail =
      error instanceof McpAuthRequiredError
        ? "需要授权"
        : (errMsg || "工具清单暂不可用");
    e.lastError = e.info.detail;
  }
  e.lastCheckedAt = new Date().toISOString();
  host.invalidate();
  return host.connections().find((c) => c.id === id)!;
}

export async function executeMcpRpc(
  host: McpHubRpcHost,
  body: Row,
  caller?: SynHubCallerIdentity,
  options?: { skipAuthz?: boolean },
): Promise<Row> {
  const effectiveCaller: SynHubCallerIdentity = caller ?? { role: "main" };
  const turnBinding = captureTurnEntryBinding(host, effectiveCaller);
  const { serviceId, ...frame } = body;
  if (
    frame.jsonrpc !== "2.0" ||
    typeof frame.method !== "string" ||
    !/^[\w./-]{1,128}$/.test(frame.method)
  )
    fail("Invalid RPC");
  if (frame.id === undefined && !/^notifications\/[\w.-]+$/.test(frame.method))
    fail("Invalid RPC");
  if (!serviceId && frame.method === "tools/list") {
    const targets = [...host.entries.values()].filter((e) => e.guard && e.info.enabled);
    const rawTools = await listEntries(host, targets, frame);
    const tools = filterAuthorizedListedTools(host, rawTools, effectiveCaller, (name) => servicePrefixForName(host.entries, name));
    return { jsonrpc: "2.0", id: frame.id, result: { tools } };
  }
  if (!serviceId && frame.method === "initialize")
    return {
      jsonrpc: "2.0",
      id: frame.id,
      result: {
        protocolVersion: initFrame.params.protocolVersion,
        serverInfo: initFrame.params.clientInfo,
        capabilities: { tools: {} },
      },
    };
  if (
    !serviceId &&
    (frame.method === "ping" || frame.method.startsWith("notifications/"))
  )
    return frame.id === undefined
      ? {}
      : { jsonrpc: "2.0", id: frame.id, result: {} };
  const name = frame.params?.name;
  const prefix =
    !serviceId && frame.method === "tools/call" && typeof name === "string"
      ? servicePrefixForName(host.entries, name)
      : undefined;
  const resolvedServiceId = serviceId ?? prefix;
  if (resolvedServiceId === SYN_LOCAL_SERVICE_ID && frame.method === "tools/call" && typeof name === "string") {
    const bareName = name.startsWith(SYN_LOCAL_SERVICE_ID + "__")
      ? name.slice(SYN_LOCAL_SERVICE_ID.length + 2)
      : name;
    let liveCaller = effectiveCaller;
    if (!options?.skipAuthz) {
      const fullLocalName = `${SYN_LOCAL_SERVICE_ID}__${bareName}`;
      const rawLocalMeta = await resolveSynLocalToolMeta(host, fullLocalName, effectiveCaller.role, "syn_local", getHostPermissionsPolicy(host));
      liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(effectiveCaller) : effectiveCaller;
      const livePermissions = getHostPermissionsPolicy(host);
      const localMeta = applyExternalToolMetaFailClosed(host, SYN_LOCAL_SERVICE_ID, rawLocalMeta, liveCaller.role, "syn_local", livePermissions);
      const decision = authorizeToolCall(
        buildToolAuthzContext(host, liveCaller, SYN_LOCAL_SERVICE_ID, localMeta, livePermissions),
        SYN_LOCAL_SERVICE_ID, bareName, "syn_local",
      );
      if (!decision.allowed) {
        host.usageStore.recordBlockedCall(SYN_LOCAL_SERVICE_ID);
        return authzDeniedRpcError(frame.id, decision, fullLocalName);
      }
      const turnEndedErr = getEndedTurnWriteError(host, turnBinding, decision.isReadOnly, fullLocalName);
      if (turnEndedErr) {
        host.usageStore.recordBlockedCall(SYN_LOCAL_SERVICE_ID);
        return turnEndedDeniedRpcError(frame.id, turnEndedErr, decision.callerRole);
      }
    }
    const outcome = await host.localBridge.invokeTool(bareName, isRow(frame.params?.arguments) ? frame.params.arguments : {}, liveCaller);
    return outcome.ok
      ? textToolResult(frame.id, encodeHubResult(host, outcome.value))
      : { jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: host.vault.redact(redactSecrets(outcome.error)).slice(0, 240) } };
  }
  const entry = host.entries.get(resolvedServiceId);
  if (!entry) fail("Service unavailable", 404);
  if (entry.legacyNoTarget) fail("请使用原桥接调用此服务", 501);
  const guard = entry.guard;
  if (!guard) fail("Service unavailable", 404);
  if (typeof name === "string") {
    const used = serviceId && name.startsWith(serviceId + "__") ? serviceId : prefix;
    const bareName = used ? name.slice(used.length + 2) : name;
    if (frame.method === "tools/call" && bareName && !options?.skipAuthz) {
      const fullToolName = used ? name : `${entry.info.id}__${bareName}`;
      await host.ensureServiceReadyForCall?.(entry.info.id);
      const rawToolMeta = await ensureExternalToolMeta(host, entry.info.id, fullToolName, frame);
      const liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(effectiveCaller) : effectiveCaller;
      const livePermissions = getHostPermissionsPolicy(host);
      const toolMeta = applyExternalToolMetaFailClosed(host, entry.info.id, rawToolMeta, liveCaller.role, "raw_mcp", livePermissions);
      const decision = authorizeToolCall(
        buildToolAuthzContext(host, liveCaller, entry.info.id, toolMeta, livePermissions),
        entry.info.id, bareName, "raw_mcp",
      );
      if (!decision.allowed) {
        host.usageStore.recordBlockedCall(entry.info.id);
        return authzDeniedRpcError(frame.id, decision, fullToolName);
      }
      const turnEndedErr = getEndedTurnWriteError(host, turnBinding, decision.isReadOnly, fullToolName);
      if (turnEndedErr) {
        host.usageStore.recordBlockedCall(entry.info.id);
        return turnEndedDeniedRpcError(frame.id, turnEndedErr, decision.callerRole);
      }
    }
    if (used) frame.params = { ...frame.params, name: bareName };
  }
  try {
    const reply = await guard.request(frame);
    entry.lastError = undefined;
    entry.lastCheckedAt = new Date().toISOString();
    const filteredResult =
      frame.method === "tools/list" && isRow(reply.result) && Array.isArray(reply.result.tools)
        ? { ...reply.result, tools: filterAuthorizedListedTools(host, reply.result.tools as Row[], effectiveCaller, () => entry.info.id) }
        : reply.result;
    return {
      ...reply,
      ...(filteredResult !== undefined ? { result: maskHubResult(host, filteredResult) } : {}),
      ...(reply.error !== undefined ? { error: maskHubResult(host, reply.error) } : {}),
    };
  } catch (error) {
    entry.lastCheckedAt = new Date().toISOString();
    if (error instanceof McpAuthRequiredError) {
      entry.lastError = "authorization required";
      entry.info.detail = "需要授权";
      host.invalidate();
      return {
        jsonrpc: "2.0",
        id: frame.id,
        error: {
          code: -32001,
          message: "MCP authorization required",
          data: { kind: "MCP_AUTH_REQUIRED", serviceId: entry.info.id },
        },
      };
    }
    const errMsg = error instanceof Error ? host.vault.redact(redactSecrets(error.message), entry.info.id).slice(0, 240) : "";
    entry.lastError = errMsg || "transport failed";
    return {
      jsonrpc: "2.0",
      id: frame.id,
      error: { code: -32000, message: errMsg || "MCP transport unavailable" },
    };
  }
}

export async function executeMcpHubRpc(host: McpHubRpcHost, body: Row, caller?: SynHubCallerIdentity): Promise<Row> {
  const { serviceId, ...frame } = body;
  if (
    frame.jsonrpc !== "2.0" ||
    typeof frame.method !== "string" ||
    !/^[\w./-]{1,128}$/.test(frame.method)
  )
    fail("Invalid RPC");
  if (frame.method === "tools/list" && !serviceId)
    return {
      jsonrpc: "2.0",
      id: frame.id,
      result: { tools: hubTools(host) },
    };
  if (frame.method === "tools/call" && frame.params?.name === "find_tools")
    return findToolsReply(host, frame, caller);
  if (frame.method === "tools/call" && frame.params?.name === "call_tool")
    return callToolReply(host, frame, caller);
  if (frame.method === "tools/call" && frame.params?.name === "execute_code")
    return executeCodeReply(host, frame, caller);
  return executeMcpRpc(host, body, caller);
}
