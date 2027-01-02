import { z } from "zod";
import * as M3 from "../protocol";
import {
  AcpEntryDescriptor,
  KernelHealth,
  KernelSnapshot,
  type RevokeTokenRequest,
} from "../protocol";
import {
  OfficialAccountRemoveInput,
  OfficialAccountRemoveResult,
} from "../contracts/officialAccounts";
import {
  OfficialTerminalLoginCallbackRequest,
  OfficialTerminalLoginCallbackResponse,
  OfficialTerminalLoginSessionView,
  OfficialTerminalLoginStartRequest,
  OfficialTerminalLoginStartResponse,
} from "../contracts/officialTerminalLogin";
import { doctorOrigin, okResponse, RemoteHttpError, RemoteKernelTransportBase } from "./transport";

export class RemoteKernelGatewayOpsClient extends RemoteKernelTransportBase {
  invokeCapabilityWithReceipt(...args: Parameters<RemoteKernelGatewayOpsClient["invokeCapability"]>) {
    return this.invokeCapability(...args);
  }
  getGavelExecution(id: string) {
    return this.request("/api/gavel/" + encodeURIComponent(id) + "/execution", M3.GavelConfirmResponse, {
      signal: AbortSignal.timeout(5000), cache: "no-store",
    });
  }
  getGavelTicket(id: string) { return this.request("/api/gavel/" + encodeURIComponent(id), M3.GavelTicket, { signal: AbortSignal.timeout(5000) }); }
  recoverModule(id: string) { return this.request("/api/modules/" + encodeURIComponent(id) + "/recover", M3.ModuleState, { method: "POST" }); }
  listModules() { return this.request("/api/modules", M3.ModuleState.array()); }
  listJobs() { return this.request("/api/jobs", M3.BackgroundJob.array()); }
  retryJob(id: string) { return this.request("/api/jobs/" + encodeURIComponent(id) + "/retry", M3.BackgroundJob, { method: "POST" }); }
  cancelJob(id: string) { return this.request("/api/jobs/" + encodeURIComponent(id) + "/cancel", M3.BackgroundJob, { method: "POST" }); }
  clearJobs(statuses?: Array<"dead" | "completed" | "cancelled">) { return this.request("/api/jobs/clear", z.object({ removed: z.number().int().nonnegative() }), { method: "POST", body: JSON.stringify({ statuses }) }); }
  getSettings() { return this.request("/api/settings", z.record(z.string(), z.json())); }
  updateSettings(patch: Record<string, unknown>) { return this.request("/api/settings", z.record(z.string(), z.json()), { method: "PATCH", body: JSON.stringify(patch) }); }
  getUnifiedConfig(query?: { includeRevisions?: boolean; includeGlobalRules?: boolean; machineId?: string }) {
    const sp = new URLSearchParams();
    if (query?.includeRevisions !== undefined) sp.set("includeRevisions", String(query.includeRevisions));
    if (query?.includeGlobalRules !== undefined) sp.set("includeGlobalRules", String(query.includeGlobalRules));
    if (query?.machineId) sp.set("machineId", query.machineId);
    const qs = sp.toString();
    return this.request(`/api/settings/unified-config${qs ? `?${qs}` : ""}`, z.record(z.string(), z.unknown()));
  }
  commitUnifiedConfig(input: Record<string, unknown>) {
    return this.request("/api/settings/unified-config/commit", z.record(z.string(), z.unknown()), {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
  rollbackUnifiedConfig(input: Record<string, unknown>) {
    return this.request("/api/settings/unified-config/rollback", z.record(z.string(), z.unknown()), {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
  updateUnifiedConfigLocal(patch: Record<string, unknown>, machineId?: string) {
    const qs = machineId ? `?machineId=${encodeURIComponent(machineId)}` : "";
    return this.request(`/api/settings/unified-config/local${qs}`, z.record(z.string(), z.unknown()), {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }
  distributeGlobalRules(input?: { dryRun?: boolean; homeDir?: string; agyHomesDir?: string }) {
    return this.request("/api/settings/unified-config/distribute-global-rules", z.record(z.string(), z.unknown()), {
      method: "POST",
      body: JSON.stringify({
        dryRun: input?.dryRun ?? true,
        ...(input?.homeDir ? { homeDir: input.homeDir } : {}),
        ...(input?.agyHomesDir ? { agyHomesDir: input.agyHomesDir } : {}),
      }),
    });
  }
  syncSharedFacts(input?: { factIds?: string[]; dryRun?: boolean }) {
    return this.request("/api/settings/unified-config/sync-shared-facts", z.record(z.string(), z.unknown()), {
      method: "POST",
      body: JSON.stringify({
        dryRun: input?.dryRun ?? true,
        ...(input?.factIds?.length ? { factIds: input.factIds } : {}),
      }),
    });
  }
  listMcpConnectionRecords(signal?: AbortSignal) { return this.request("/api/mcp/connections", M3.McpConnectionListItem.array(), { signal }); }
  startMcpOAuth(
    serviceId: string,
    signalOrOptions?: AbortSignal | M3.GatewayMcpOAuthStartRequest,
    signal?: AbortSignal,
  ) {
    const reqSignal = signalOrOptions instanceof AbortSignal ? signalOrOptions : signal;
    const body =
      signalOrOptions && !(signalOrOptions instanceof AbortSignal)
        ? M3.GatewayMcpOAuthStartRequest.parse(signalOrOptions)
        : undefined;
    return this.request(
      "/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/oauth-start",
      M3.GatewayMcpOAuthStartResponse,
      {
        method: "POST",
        signal: reqSignal,
        ...(body && Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
      },
    );
  }
  completeMcpOAuth(body: M3.GatewayMcpOAuthCompleteRequest, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/oauth-complete", M3.GatewayMcpOAuthCompleteResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayMcpOAuthCompleteRequest.parse(body)),
    });
  }
  getMcpOAuthStatus(serviceId: string, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/oauth-status", M3.GatewayMcpOAuthStatusResponse, { method: "GET", signal });
  }
  logoutMcpService(serviceId: string, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/logout", M3.GatewayMcpOAuthStatusResponse, { method: "POST", signal });
  }
  probeMcpService(serviceId: string, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/probe", M3.GatewayMcpConnection, { method: "POST", signal });
  }
  reconnectMcpService(serviceId: string, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/reconnect", M3.GatewayMcpConnection, { method: "POST", signal });
  }
  updateMcpService(serviceId: string, patch: M3.GatewayMcpUpdateRequest, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId), M3.GatewayMcpConnection, { method: "PATCH", signal, body: JSON.stringify(M3.GatewayMcpUpdateRequest.parse(patch)) });
  }
  alignGatewayMcpRemote(serviceId: string, signal?: AbortSignal) {
    return this.request("/api/mcp/gateway/" + M3.GatewayMcpServiceId.parse(serviceId) + "/align-remote", M3.GatewayMcpConnection, { method: "POST", signal });
  }
  getMcpHubUrl(signal?: AbortSignal) {
    return this.request("/api/mcp/gateway", M3.GatewayMcpHubResponse, { signal });
  }
  getPluginStatuses(signal?: AbortSignal) {
    return this.request("/api/gateway/plugins/status", M3.GatewayPluginsStatusResponse, { signal });
  }
  collectPluginUsage(sources?: string[], signal?: AbortSignal, accountId?: string) {
    return this.request("/api/gateway/plugins/collect", M3.GatewayPluginUsageCollectResponse, { method: "POST", body: JSON.stringify(M3.GatewayPluginCollectRequest.parse({ sources, accountId })), signal });
  }
  async listMcpConnections() {
    return (await this.listMcpConnectionRecords()).map(row =>
      "locked" in row && row.locked && !("transport" in row)
        ? { ...row, transport: { type: "stdio" as const, command: "" } } : row);
  }
  createMcpConnection(input: z.input<typeof M3.CreateMcpConnectionRequest>) { return this.request("/api/mcp/connections", M3.ManagedMcpConnection, { method: "POST", body: JSON.stringify(input) }); }
  updateMcpConnection(id: string, patch: Partial<z.input<typeof M3.CreateMcpConnectionRequest>>) { return this.request("/api/mcp/connections/" + encodeURIComponent(id), M3.ManagedMcpConnection, { method: "PATCH", body: JSON.stringify(patch) }); }
  deleteMcpConnection(id: string) { return this.request("/api/mcp/connections/" + encodeURIComponent(id), okResponse, { method: "DELETE" }); }
  probeMcpConnection(input: Partial<z.input<typeof M3.CreateMcpConnectionRequest>> & { id?: string }) { return this.request("/api/mcp/connections/probe", M3.ProbeMcpResult, { method: "POST", body: JSON.stringify(input) }); }
  replayNotificationDeliveries(input: z.input<typeof M3.ReplayNotificationsRequest> = {}) {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) if (value !== undefined) for (const item of Array.isArray(value) ? value : [value]) q.append(key, String(item));
    return this.request("/api/notifications/deliveries?" + q, M3.NotificationReplay);
  }
  ackNotificationDeliveries(consumerId: string, cursor: number) { return this.request("/api/notifications/deliveries/ack", z.object({ consumerId: z.string(), ackedCursor: z.int(), latestCursor: z.int() }), { method: "POST", body: JSON.stringify({ consumerId, cursor }) }); }
  dispatchNotification(input: z.input<typeof M3.DispatchNotificationRequest>) { return this.request("/api/notifications/deliveries/dispatch", M3.NotificationDelivery, { method: "POST", body: JSON.stringify(input) }); }

  private peerBuildFingerprint: string | null = null;
  private peerEpoch: string | null = null;
  private toolActionCapabilitySupport?: Map<string, boolean>;

  invalidateCapabilityCache(): void {
    this.toolActionCapabilitySupport?.clear();
  }

  protected observePeerIdentity(info: {
    epoch?: string | null;
    version?: string | null;
    activeVersion?: string | null;
    entrySha256?: string | null;
    pid?: number | null;
    machineId?: string | null;
  }): boolean {
    const epoch = info.epoch?.trim() || null;
    const version = info.version?.trim() || "";
    const activeVersion = info.activeVersion?.trim() || "";
    const entrySha256 = info.entrySha256?.trim() || "";
    const pid = info.pid != null ? String(info.pid) : "";
    const machineId = info.machineId?.trim() || "";
    const hasSignal = Boolean(epoch || version || activeVersion || entrySha256 || pid || machineId);
    let changed = false;
    if (epoch && this.peerEpoch !== null && this.peerEpoch !== epoch) {
      changed = true;
    }
    if (epoch) this.peerEpoch = epoch;
    if (hasSignal) {
      const fingerprint = JSON.stringify([version, activeVersion, entrySha256, pid, epoch ?? "", machineId]);
      if (this.peerBuildFingerprint !== null && this.peerBuildFingerprint !== fingerprint) {
        changed = true;
      }
      this.peerBuildFingerprint = fingerprint;
    }
    if (changed) this.invalidateCapabilityCache();
    return changed;
  }

  protected shouldInvalidateCapabilityCacheOnError(error: unknown): boolean {
    if (error instanceof RemoteHttpError) {
      return error.status === 404 || error.status === 409 || error.code === "REMOTE_TOOL_ARGS_UNSUPPORTED";
    }
    // Network/transport resets may indicate the peer restarted or changed version at the same address.
    return true;
  }

  private recordCapabilityDescriptors(caps: readonly M3.CapabilityDescriptor[]): void {
    if (!this.toolActionCapabilitySupport) this.toolActionCapabilitySupport = new Map();
    for (const capId of ["run_tool", "start_tool"] as const) {
      const props = caps.find((c) => c.id === capId)?.inputSchema.properties;
      const supported = Boolean(
        props &&
          typeof props === "object" &&
          Object.hasOwn(props, "action") &&
          Object.hasOwn(props, "args"),
      );
      this.toolActionCapabilitySupport.set(capId, supported);
    }
  }

  private async probePeerBuildFingerprint(signal?: AbortSignal): Promise<{ known: boolean; changed: boolean }> {
    const looseHealthSchema = z.object({
      version: z.string().optional(),
      activeVersion: z.string().nullish(),
      entrySha256: z.string().optional(),
      pid: z.number().optional(),
      epoch: z.string().optional(),
      machine: z.object({ machineId: z.string().optional() }).passthrough().optional(),
    }).passthrough();
    try {
      const info = await this.request("/api/health", looseHealthSchema, {
        signal: signal ?? AbortSignal.timeout(3000),
      });
      const hasIdentity = Boolean(
        info.epoch?.trim() ||
          info.version?.trim() ||
          info.activeVersion?.trim() ||
          info.entrySha256?.trim() ||
          info.pid != null ||
          info.machine?.machineId?.trim(),
      );
      if (!hasIdentity) {
        this.invalidateCapabilityCache();
        return { known: false, changed: true };
      }
      const changed = this.observePeerIdentity({
        epoch: info.epoch,
        version: info.version,
        activeVersion: info.activeVersion,
        entrySha256: info.entrySha256,
        pid: info.pid,
        machineId: info.machine?.machineId,
      });
      return { known: true, changed };
    } catch (err) {
      if (signal?.aborted) throw err;
      // Peer health unavailable or incompatible; invalidate cache so we always probe /api/capabilities fresh.
      this.invalidateCapabilityCache();
      return { known: false, changed: true };
    }
  }

  override async openSocket(epoch: string, seq: number, signal: AbortSignal) {
    if (this.peerEpoch !== null && this.peerEpoch !== epoch) {
      this.invalidateCapabilityCache();
    }
    this.peerEpoch = epoch;
    return super.openSocket(epoch, seq, signal);
  }

  async listCapabilities(signal?: AbortSignal) {
    const caps = await this.request("/api/capabilities", M3.CapabilityDescriptor.array(), { signal });
    this.recordCapabilityDescriptors(caps);
    return caps;
  }
  listCapabilityCatalog(query: M3.CapabilityCatalogQuery = {}, signal?: AbortSignal): Promise<M3.CapabilityCatalogResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(M3.CapabilityCatalogQuery.parse(query))) {
      if (value !== undefined) params.set(key, String(value));
    }
    const qs = params.toString();
    return this.request(`/api/capabilities/catalog${qs ? `?${qs}` : ""}`, M3.CapabilityCatalogResponse, { signal });
  }

  protected unwrapNestedToolActionCall(
    capabilityOrCommandId: string,
    input: Record<string, unknown>,
  ): { capabilityId: "run_tool" | "start_tool"; body: M3.RunToolRequest } | undefined {
    let active = capabilityOrCommandId;
    let inner: Record<string, unknown> = input;
    for (let depth = 0; depth < 8 && (active === "invoke_capability" || active === "invoke_command"); depth++) {
      const nextId = active === "invoke_capability" ? inner.id : inner.commandId;
      if (typeof nextId !== "string") return undefined;
      active = nextId;
      inner = (inner.input && typeof inner.input === "object" && !Array.isArray(inner.input) ? inner.input : {}) as Record<string, unknown>;
    }
    const normalized = active === "toolbox.run" ? "run_tool" : active === "toolbox.start" ? "start_tool" : active;
    if (normalized !== "run_tool" && normalized !== "start_tool") return undefined;
    const hasArgs = inner.action !== undefined || Boolean(inner.args && typeof inner.args === "object" && Object.keys(inner.args).length);
    if (!hasArgs) return undefined;
    return {
      capabilityId: normalized,
      body: M3.RunToolRequest.parse({ action: inner.action, args: inner.args }),
    };
  }

  protected async assertToolActionArgsSupported(
    capabilityId: "run_tool" | "start_tool",
    body: M3.RunToolRequest | undefined,
    signal?: AbortSignal,
  ) {
    if (!body || (body.action === undefined && (!body.args || Object.keys(body.args).length === 0))) return;
    if (!this.toolActionCapabilitySupport) this.toolActionCapabilitySupport = new Map();
    // Always verify peer version/build identity before trusting a cached capability flag so
    // an in-place upgrade or downgrade at the same address never reuses stale support state.
    await this.probePeerBuildFingerprint(signal);
    let supported = this.toolActionCapabilitySupport.get(capabilityId);
    if (supported === undefined) {
      const caps = await this.listCapabilities(signal ?? AbortSignal.timeout(5000));
      this.recordCapabilityDescriptors(caps);
      supported = this.toolActionCapabilitySupport.get(capabilityId) ?? false;
    }
    if (!supported) {
      throw Object.assign(
        new Error("目标节点版本过旧，不支持受限参数模板，已拒绝丢参执行默认动作"),
        { code: "REMOTE_TOOL_ARGS_UNSUPPORTED", status: 409, statusCode: 409 },
      );
    }
  }

  async invokeCapability(id: string, input: Record<string, unknown> = {}, options: {
    idempotencyKey?: string; gavelTicketId?: string; manusOriginProof?: string; manusTargetOrigin?: string; manusTargetNode?: string; manusConnection?: string;
  } = {}) {
    const nested = this.unwrapNestedToolActionCall(id, input);
    if (nested) {
      await this.assertToolActionArgsSupported(nested.capabilityId, nested.body);
    }
    const { manusOriginProof, manusTargetOrigin, manusTargetNode, manusConnection, ...body } = options;
    const headers: Record<string, string> = {};
    if (manusOriginProof) headers["x-syn-manus-origin"] = manusOriginProof;
    if (manusTargetOrigin) headers["x-syn-manus-target"] = manusTargetOrigin;
    if (manusTargetNode) headers["x-syn-manus-node"] = manusTargetNode;
    if (manusConnection) headers["x-syn-manus-connection"] = manusConnection;
    try {
      return await this.request("/api/capabilities/" + encodeURIComponent(id) + "/invoke", z.object({ result: z.unknown(), idempotentReplay: z.boolean(), receipt: M3.ActionReceipt.optional() }), { method: "POST", headers, body: JSON.stringify({ input, ...body }) });
    } catch (error) {
      if (this.shouldInvalidateCapabilityCacheOnError(error)) {
        this.invalidateCapabilityCache();
      }
      throw error;
    }
  }
  listGavelTickets() { return this.request(`/api/gavel`, M3.GavelTicket.array()); }
  confirmGavelTicket(id: string, options?: { autoExecute?: boolean; sync?: boolean }, opts?: { desktopUiAuthorized?: boolean }) {
    return this.request(`/api/gavel/${encodeURIComponent(id)}/confirm`, M3.GavelConfirmResponse, {
      method: "POST",
      ...(opts?.desktopUiAuthorized ? { headers: { "x-syn-desktop-ui": "1" } } : {}),
      ...(options ? { body: JSON.stringify(options) } : {}),
    });
  }
  rejectGavelTicket(id: string, reason?: string) { return this.request(`/api/gavel/${encodeURIComponent(id)}/reject`, M3.GavelTicket, { method: "POST", body: JSON.stringify({ reason }) }); }
  listRedlines() { return this.request(`/api/redlines`, M3.RedlineRuleDescriptor.array()); }
  listAudit() { return this.request(`/api/audit`, M3.AuditRecord.array()); }
  undoAudit(id: string) { return this.request(`/api/audit/${encodeURIComponent(id)}/undo`, M3.AuditRecord.extend({ written: z.boolean().optional() }), { method: "POST" }); }
  async listTrash() { return (await this.listTrashItems()).map(item => ({ ...item, kind: item.kind === "mcp" ? "generic" as const : item.kind })); }
  listTrashItems() { return this.request(`/api/trash`, M3.KernelTrashItem.array()); }
  restoreTrashItem(id: string) { return this.request(`/api/trash/${encodeURIComponent(id)}/restore`, M3.KernelTrashItem, { method: "POST" }); }
  purgeExpiredTrash() { return this.request(`/api/trash/purge-expired`, z.object({ count: z.number() }), { method: "POST" }); }
  listTokens() { return this.request(`/api/tokens`, M3.PublicTokenRecord.array()); }
  issueToken(body: Pick<M3.PublicTokenRecord, "caller" | "label">) { return this.request(`/api/tokens/issue`, M3.IssuedTokenResponse, { method: "POST", body: JSON.stringify(body) }); }
  revokeToken(body: RevokeTokenRequest = { revokeCurrent: true }, signal?: AbortSignal) {
    return this.request("/api/tokens/revoke", z.object({ ok: z.boolean(), revoked: z.boolean().optional(), rotated: z.boolean().optional() }), {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }

  opsDevices() {
    return this.request("/api/ops/devices", M3.OpsDevices);
  }
  opsDeviceDetail(id: string) {
    return this.request("/api/ops/devices/" + encodeURIComponent(id), M3.FleetDeviceDetail);
  }
  opsScanRun(args: z.input<typeof M3.OpsScanRequest> = {}) {
    return this.request("/api/ops/scan", M3.OpsScanResult, { method: "POST", body: JSON.stringify(args) });
  }
  opsKbSummaryWrite() {
    return this.request("/api/ops/kb-summary", M3.KbScanSummaryPayload, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }
  opsCertsCheck() {
    return this.request("/api/ops/certs", M3.CertDomainSyncResult);
  }
  opsCertsSync() {
    return this.request("/api/ops/certs/sync", M3.CertDomainSyncResult, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }
  opsMonitors() {
    return this.request("/api/ops/monitors", M3.MonitoringSummary);
  }
  opsAlerts() {
    return this.request("/api/ops/alerts", M3.OpsAlerts);
  }
  opsAlertsDispatch() {
    return this.request("/api/ops/alerts/dispatch", M3.FeishuDispatchReport, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }
  opsConfigGet() {
    return this.request("/api/ops/config", M3.OpsConfig);
  }
  opsConfigUpdate(args: z.input<typeof M3.OpsConfigUpdate>) {
    return this.request("/api/ops/config", M3.OpsConfig, { method: "PUT", body: JSON.stringify(args) });
  }
  opsRemoteMachinesList() {
    return this.request("/api/ops/remote-machines", M3.OpsRemoteMachineListResponse);
  }
  opsRemoteMachineUpsert(args: z.input<typeof M3.OpsRemoteMachineInputSchema>) {
    const payload = M3.OpsRemoteMachineInputSchema.parse(args);
    return this.request("/api/ops/remote-machines", M3.OpsRemoteMachineUpsertResponse, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }
  opsRemoteMachineDelete(id: string) {
    const parsed = M3.OpsRemoteMachineDeleteRequest.parse({ id });
    return this.request("/api/ops/remote-machines/" + encodeURIComponent(parsed.id), M3.OpsRemoteMachineDeleteResponse, {
      method: "DELETE",
    });
  }
  opsSchedules() {
    return this.request("/api/ops/schedules", M3.UnifiedScheduleEntry.array());
  }
  opsBackupCard() {
    return this.request("/api/ops/backup-card", M3.BackupCardSummary);
  }
  opsDevState(refresh = false) {
    return this.request("/api/ops/dev-state" + (refresh ? "?refresh=1" : ""), M3.DevStateSummary);
  }
  opsDevStateClean(args: z.input<typeof M3.OpsDevStateCleanRequest>) {
    return this.request("/api/ops/dev-state/clean", M3.OpsDevStateCleanResult, {
      method: "POST",
      body: JSON.stringify(M3.OpsDevStateCleanRequest.parse(args)),
    });
  }
  opsServiceLogs(args: z.input<typeof M3.OpsLogQuery>) {
    return this.request(
      "/api/ops/logs" +
        "?" +
        new URLSearchParams(
          Object.entries(args)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)]),
        ),
      M3.ServiceLogTailResult,
    );
  }
  opsBackupRun(input: M3.OpsBackupRunRequest = {}, signal?: AbortSignal): Promise<M3.OpsBackupRunResponse> {
    return this.request("/api/ops/backup-run", M3.OpsBackupRunResponse, {
      method: "POST",
      body: JSON.stringify(M3.OpsBackupRunRequest.parse(input)),
      signal,
    });
  }
  opsServiceAction(input: M3.OpsServiceActionRequest, signal?: AbortSignal): Promise<M3.OpsServiceActionResponse> {
    return this.request("/api/ops/service-action", M3.OpsServiceActionResponse, {
      method: "POST",
      body: JSON.stringify(M3.OpsServiceActionRequest.parse(input)),
      signal,
    });
  }
  opsComputeStatus(refresh = false, signal?: AbortSignal): Promise<M3.OpsComputeStatusResponse> {
    return this.request(`/api/ops/compute-status${refresh ? "?refresh=1" : ""}`, M3.OpsComputeStatusResponse, { signal });
  }
  g4Call(input: M3.G4CallRequest, signal?: AbortSignal): Promise<M3.G4CallResponse> {
    return this.request("/api/ops/g4-call", M3.G4CallResponse, {
      method: "POST",
      body: JSON.stringify(M3.G4CallRequest.parse(input)),
      signal,
    });
  }
  cloudComputeTasks(query: z.input<typeof M3.CloudComputeTasksQuery> = {}, signal?: AbortSignal): Promise<M3.CloudComputeTasksResponse> {
    const parsed = M3.CloudComputeTasksQuery.parse(query);
    const params = new URLSearchParams(
      Object.entries(parsed)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, String(value)]),
    );
    return this.request("/api/ops/cloud-tasks" + (params.size ? "?" + params.toString() : ""), M3.CloudComputeTasksResponse, { signal });
  }
  cloudTaskDispatch(input: z.input<typeof M3.CloudTaskDispatchRequest>, signal?: AbortSignal): Promise<M3.CloudTaskDispatchResponse> {
    return this.request("/api/ops/cloud-tasks/dispatch", M3.CloudTaskDispatchResponse, { method: "POST", body: JSON.stringify(M3.CloudTaskDispatchRequest.parse(input)), signal });
  }
  cloudTaskFinish(input: z.input<typeof M3.CloudTaskFinishRequest>, signal?: AbortSignal): Promise<M3.CloudTaskFinishResponse> {
    return this.request("/api/ops/cloud-tasks/finish", M3.CloudTaskFinishResponse, { method: "POST", body: JSON.stringify(M3.CloudTaskFinishRequest.parse(input)), signal });
  }
  intelRadarQuery(input: M3.IntelRadarQueryRequest, signal?: AbortSignal): Promise<M3.IntelRadarQueryResponse> {
    return this.request("/api/ops/intel-radar", M3.IntelRadarQueryResponse, {
      method: "POST",
      body: JSON.stringify(M3.IntelRadarQueryRequest.parse(input)),
      signal,
    });
  }
  async doctor(signal?: AbortSignal) {
    doctorOrigin(this.origin);
    return this.request("/api/doctor", M3.DoctorReport, { signal: signal ?? AbortSignal.timeout(8000) });
  }
  gatewayVaultStatus(signal?: AbortSignal) { return this.request(M3.gatewayControlCapabilities.gateway_vault_status.route, M3.GatewayVaultStatus, { signal }); }
  gatewayAccountsMigrate(body: z.input<typeof M3.GatewayMigrationRequest>, signal?: AbortSignal) {
    return this.request(M3.gatewayControlCapabilities.gateway_accounts_migrate.route, M3.GatewayMigrationResponse, { method: "POST", body: JSON.stringify(M3.GatewayMigrationRequest.parse(body)), signal });
  }
  gatewayAccountsMigrateVerify(body: z.input<typeof M3.GatewayNativeIdentity>, signal?: AbortSignal) {
    const spec = M3.gatewayControlCapabilities.gateway_accounts_migrate_verify;
    return this.request(spec.route, spec.output, { method: "POST", body: JSON.stringify(spec.input.parse(body)), signal });
  }
  gatewayAccountsMigrateRollback(body: z.input<typeof M3.GatewayMigrationRollbackRequest>, signal?: AbortSignal) {
    return this.request(M3.gatewayControlCapabilities.gateway_accounts_migrate_rollback.route, M3.GatewayMigrationRollbackResponse, { method: "POST", body: JSON.stringify(M3.GatewayMigrationRollbackRequest.parse(body)), signal });
  }
  gatewaySyncExport(signal?: AbortSignal) { return this.request(M3.gatewayControlCapabilities.gateway_sync_export.route, M3.GatewaySyncBundle, { signal }); }
  gatewaySyncApply(bundle: M3.GatewaySyncBundle, signal?: AbortSignal) {
    const spec = M3.gatewayControlCapabilities.gateway_sync_apply;
    return this.request(spec.route, spec.output, { method: "POST", body: JSON.stringify(spec.input.parse({ bundle })), signal });
  }
  gatewayLeasesList(signal?: AbortSignal) { return this.request(M3.gatewayControlCapabilities.gateway_leases_list.route, M3.GatewayLeasesResponse, { signal }); }
  gatewayStatus(signal?: AbortSignal) { return this.request("/api/gateway/status", M3.GatewayStatusResponse, { signal }); }
  setClaudeMode(body: M3.SetClaudeModeRequest, signal?: AbortSignal) { return this.request("/api/gateway/claude/mode", M3.ClaudeStatus, { signal, method: "POST", body: JSON.stringify(M3.SetClaudeModeRequest.parse(body)) }); }
  claudeLoginTerminal(body: M3.ClaudeLoginTerminalRequest, signal?: AbortSignal) { return this.request("/api/gateway/claude/login-terminal", M3.TerminalDescriptor, { signal, method: "POST", body: JSON.stringify(M3.ClaudeLoginTerminalRequest.parse(body)) }); }
  claudeTerminalResume(body: M3.ClaudeTerminalResumeRequest, signal?: AbortSignal) { return this.request("/api/gateway/claude/terminal-resume", M3.TerminalDescriptor, { signal, method: "POST", body: JSON.stringify(M3.ClaudeTerminalResumeRequest.parse(body)) }); }
  gatewayAccountAlias(body: z.infer<typeof M3.GatewayAccountInputs.alias>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/alias", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.alias.parse(body)),
    });
  }
  gatewayAccountPreferred(body: z.infer<typeof M3.GatewayAccountInputs.preferred>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/preferred", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.preferred.parse(body)),
    });
  }
  gatewayAccountLock(body: z.infer<typeof M3.GatewayAccountInputs.lock>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/lock", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.lock.parse(body)),
    });
  }
  gatewayAccountPool(body: z.infer<typeof M3.GatewayAccountInputs.pool>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/pool", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.pool.parse(body)),
    });
  }
  gatewayAccountResetQuota(body: z.infer<typeof M3.GatewayAccountInputs["reset-quota"]>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/reset-quota", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs["reset-quota"].parse(body)),
    });
  }
  gatewayAccountDelete(body: z.infer<typeof M3.GatewayAccountInputs.delete>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/delete", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.delete.parse(body)),
    });
  }
  gatewayAccountLogin(body: z.infer<typeof M3.GatewayAccountInputs.login>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/login", M3.GatewayLoginSession, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.login.parse(body)),
    });
  }
  gatewayAccountImport(body: z.infer<typeof M3.GatewayAccountInputs.import>, signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/import", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.import.parse(body)),
    });
  }
  gatewayQuotaRefresh(body: z.infer<typeof M3.GatewayAccountInputs.refresh>, signal?: AbortSignal) {
    return this.request("/api/gateway/quotas/refresh", M3.GatewayQuotaRefreshResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.GatewayAccountInputs.refresh.parse(body)),
    });
  }
  gatewayAccounts(signal?: AbortSignal) {
    return this.request("/api/gateway/accounts", M3.GatewayAccountsResponse, { signal });
  }
  gatewayAccountsDiscover(signal?: AbortSignal) {
    return this.request("/api/gateway/accounts/discover", M3.GatewayCliDiscoveryResponse, { signal });
  }
  gatewayLiveFeed(signal?: AbortSignal) {
    return this.request("/api/gateway/live-feed", M3.GatewayLiveFeed, { signal });
  }
  reportLennyCooldown(body: M3.ReportLennyCooldownRequest, signal?: AbortSignal) {
    return this.request("/api/gateway/routing/lenny/cooldown", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.ReportLennyCooldownRequestSchema.parse(body)),
    });
  }
  clearLennyCooldown(body: M3.ClearLennyCooldownRequest, signal?: AbortSignal) {
    return this.request("/api/gateway/routing/lenny/uncooldown", M3.GatewayChangeResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(M3.ClearLennyCooldownRequestSchema.parse(body)),
    });
  }
  cancelAutoResume(threadId: string) {
    return this.request(
      "/api/threads/" + encodeURIComponent(threadId) + "/auto-resume/cancel",
      M3.GatewayChangeResponse,
      { method: "POST", body: "{}" },
    );
  }
  gatewayLoginStatus(sessionId: string, cancel = false) {
    return this.request(
      "/api/gateway/accounts/login/" + z.uuid().parse(sessionId) + (cancel ? "/cancel" : ""),
      M3.GatewayLoginSession,
      { method: cancel ? "POST" : "GET", ...(cancel ? { body: "{}" } : {}) },
    );
  }
  gatewayLoginComplete(sessionId: string, body: M3.GatewayLoginCompleteRequest, signal?: AbortSignal) {
    return this.request(
      "/api/gateway/accounts/login/" + z.uuid().parse(sessionId) + "/complete",
      M3.GatewayLoginSession,
      {
        method: "POST",
        signal,
        body: JSON.stringify(M3.GatewayLoginCompleteRequest.parse(body)),
      },
    );
  }
  async removeOfficialAccount(body: OfficialAccountRemoveInput, signal?: AbortSignal): Promise<OfficialAccountRemoveResult> {
    const res = await this.request(
      "/api/capabilities/official_account_remove/invoke",
      z.object({ result: OfficialAccountRemoveResult }),
      {
        method: "POST",
        signal,
        body: JSON.stringify({ input: OfficialAccountRemoveInput.parse(body) }),
      },
    );
    return res.result;
  }
  startOfficialTerminalLogin(body: OfficialTerminalLoginStartRequest, signal?: AbortSignal) {
    return this.request("/api/gateway/official-login/start", OfficialTerminalLoginStartResponse, {
      method: "POST",
      signal,
      body: JSON.stringify(OfficialTerminalLoginStartRequest.parse(body)),
    });
  }
  getOfficialTerminalLogin(sessionId: string, signal?: AbortSignal) {
    return this.request(
      "/api/gateway/official-login/" + encodeURIComponent(sessionId),
      OfficialTerminalLoginSessionView,
      { method: "GET", signal },
    );
  }
  submitOfficialTerminalLoginCallback(
    sessionId: string,
    body: OfficialTerminalLoginCallbackRequest,
    signal?: AbortSignal,
  ) {
    return this.request(
      "/api/gateway/official-login/" + encodeURIComponent(sessionId) + "/callback",
      OfficialTerminalLoginCallbackResponse,
      {
        method: "POST",
        signal,
        body: JSON.stringify(OfficialTerminalLoginCallbackRequest.parse(body)),
      },
    );
  }
  cancelOfficialTerminalLogin(sessionId: string, signal?: AbortSignal) {
    return this.request(
      "/api/gateway/official-login/" + encodeURIComponent(sessionId) + "/cancel",
      OfficialTerminalLoginSessionView,
      { method: "POST", signal, body: "{}" },
    );
  }
  gatewayQuotas(signal?: AbortSignal) { return this.request("/api/gateway/quotas", M3.GatewayQuotasResponse, { signal }); }
  gatewayRouting(signal?: AbortSignal) { return this.request("/api/gateway/routing", M3.GatewayRoutingResponse, { signal }); }
  gatewayRealtimeState(
    queryOrSignal?: M3.GatewayRealtimeStateQuery | AbortSignal,
    signalArg?: AbortSignal,
  ): Promise<M3.GatewayRealtimeStateResponse> {
    const isSignal =
      queryOrSignal !== undefined &&
      typeof queryOrSignal === "object" &&
      queryOrSignal !== null &&
      "aborted" in queryOrSignal;
    const query = isSignal ? undefined : (queryOrSignal as M3.GatewayRealtimeStateQuery | undefined);
    const signal = isSignal ? (queryOrSignal as AbortSignal) : signalArg;
    const params = new URLSearchParams();
    if (query?.detail) params.set("detail", query.detail);
    if (query?.includePermissions !== undefined) {
      const inc =
        query.includePermissions === true ||
        query.includePermissions === "true" ||
        query.includePermissions === "1";
      params.set("includePermissions", inc ? "true" : "false");
    }
    if (query?.entryId?.trim()) params.set("entryId", query.entryId.trim());
    if (query?.source?.trim()) params.set("source", query.source.trim());
    const qs = params.toString();
    return this.request(`/api/gateway/realtime-state${qs ? `?${qs}` : ""}`, M3.GatewayRealtimeStateResponse, { signal });
  }
  setRoutingStrategy(body: M3.SetRoutingStrategyRequest, signal?: AbortSignal) { return this.request("/api/gateway/routing/strategy", M3.GatewayRoutingResponse, { signal, method: "POST", body: JSON.stringify(M3.SetRoutingStrategyRequest.parse(body)) }); }
  setAccountFirst(body: M3.SetAccountOrderRequest, signal?: AbortSignal) { return this.request("/api/gateway/routing/first", M3.GatewayRoutingResponse, { signal, method: "POST", body: JSON.stringify(M3.SetAccountOrderRequest.parse(body)) }); }
  setAccountOrder(body: M3.SetAccountOrderRequest, signal?: AbortSignal) { return this.request("/api/gateway/routing/order", M3.GatewayRoutingResponse, { signal, method: "POST", body: JSON.stringify(M3.SetAccountOrderRequest.parse(body)) }); }
  updateModels(body: M3.UpdateModelsRequest, signal?: AbortSignal) { return this.request("/api/gateway/models", M3.GatewayRoutingResponse, { signal, method: "POST", body: JSON.stringify(M3.UpdateModelsRequest.parse(body)) }); }
  gatewayUpgrades(signal?: AbortSignal) { return this.request("/api/gateway/upgrades", M3.GatewayUpgradesResponse, { signal }); }
  checkUpgrades(signal?: AbortSignal) { return this.request("/api/gateway/upgrades/check", M3.GatewayUpgradesResponse, { signal, method: "POST" }); }
  stageVerifyUpgrade(body: M3.StageVerifyUpgradeRequest, signal?: AbortSignal) { return this.request("/api/gateway/upgrades/stage-verify", M3.GatewayUpgradesResponse, { signal, method: "POST", body: JSON.stringify(M3.StageVerifyUpgradeRequest.parse(body)) }); }
  rollbackUpgrade(body: M3.RollbackUpgradeRequest, signal?: AbortSignal) { return this.request("/api/gateway/upgrades/rollback", M3.GatewayUpgradesResponse, { signal, method: "POST", body: JSON.stringify(M3.RollbackUpgradeRequest.parse(body)) }); }
  desktopUpgradeStatus(installDir?: string, signal?: AbortSignal) {
    const query = installDir ? `?installDir=${encodeURIComponent(installDir)}` : "";
    return this.request(
      `/api/upgrade/desktop/status${query}`,
      z.object({
        state: z.object({
          activeVersion: z.string().nullable(),
          previousVersion: z.string().nullable(),
          installDir: z.string().nullable(),
          lastGoodBackupId: z.string().nullable(),
          recoveryCommand: z.string(),
        }).passthrough(),
        lockReport: z.object({
          locked: z.boolean(),
          strategy: z.enum(["ready", "close_desktop_and_retry"]),
          blockers: z.array(z.object({ kind: z.string(), target: z.string(), pid: z.number().optional(), detail: z.string() })),
        }).nullable(),
      }),
      { signal },
    );
  }
  applyDesktopUpgrade(
    body: { version: string; packageDir: string; installDir: string; exeRelPath?: string; asarRelPath?: string },
    signal?: AbortSignal,
  ) {
    return this.request(
      "/api/upgrade/desktop/apply",
      z.object({ ok: z.literal(true), version: z.string(), previousVersion: z.string().nullable() }).passthrough(),
      { signal, method: "POST", body: JSON.stringify(body) },
    );
  }
  rollbackDesktopUpgrade(body: { installDir?: string; backupId?: string } = {}, signal?: AbortSignal) {
    return this.request(
      "/api/upgrade/desktop/rollback",
      z.object({ ok: z.literal(true), restoredVersion: z.string(), previousVersion: z.string().nullable() }).passthrough(),
      { signal, method: "POST", body: JSON.stringify(body) },
    );
  }
  usageLedger(signal?: AbortSignal) { return this.request("/api/usage/ledger", z.object({ ledger: M3.LedgerReport, renewalComparison: M3.RenewalComparison }), { signal }); }
  usageRequestPage(range: M3.UsageRange, cutoff: string, offset: number, signal?: AbortSignal) {
    const query = new URLSearchParams({ range, cutoff, offset: String(offset) });
    return this.request(`/api/usage/ledger?${query}`, z.object({ rows: z.array(M3.TurnUsageRecord), total: z.int().nonnegative() }), { signal });
  }
  usageAgyMetering(signal?: AbortSignal) { return this.request("/api/usage/agy-metering", M3.AgyMetering, { signal }); }
  usage(range: M3.UsageRange = "7d", signal?: AbortSignal) { return this.request(`/api/usage?range=${M3.UsageRange.parse(range)}`, M3.UsageSummaryResponse, { signal }); }

  async probeAuthorization(signal: AbortSignal): Promise<boolean | null> {
    try { await this.checkAuthorization(signal); return true; } catch (e) {
      if (e instanceof RemoteHttpError) return [401, 403].includes(e.status) ? false : null;
      throw e;
    }
  }
  async checkAuthorization(signal: AbortSignal) {
    await this.request("/api/modules", M3.ModuleState.array(), { signal });
  }

  listNodes(signal?: AbortSignal) {
    return this.request("/api/nodes", M3.KernelNodesResponse, { signal });
  }
  listNodeConfigs(signal?: AbortSignal) {
    return this.request("/api/nodes/configs", M3.MachineNodeConfig.array(), { signal });
  }
  saveNodes(nodes: M3.MachineNodeConfig[], options: { initializeOnly?: boolean; signal?: AbortSignal } = {}) {
    return this.request("/api/nodes", M3.KernelNodesResponse, {
      method: "PUT", body: JSON.stringify(M3.SaveKernelNodesRequest.parse({ nodes })),
      headers: options.initializeOnly ? { "If-None-Match": "*" } : undefined, signal: options.signal,
    });
  }
  deleteNode(nodeId: string, signal?: AbortSignal) {
    return this.request("/api/nodes/" + encodeURIComponent(nodeId), M3.KernelNodesResponse, { method: "DELETE", signal });
  }

  async health(signal?: AbortSignal) {
    const health = await this.request("/api/health", KernelHealth, { signal });
    this.observePeerIdentity({
      epoch: health.epoch,
      version: health.version,
      activeVersion: health.activeVersion,
      entrySha256: health.entrySha256,
      pid: health.pid,
      machineId: health.machine.machineId,
    });
    return health;
  }

  listDirs(dirPath?: string, signal?: AbortSignal) {
    const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
    return this.request(`/api/fs/dirs${qs}`, M3.DirectoryListingResponse, { signal });
  }
  createDir(parentPath: string, name: string, signal?: AbortSignal) {
    return this.request("/api/fs/mkdir", z.object({ path: z.string().min(1), name: z.string().min(1) }), {
      method: "POST", body: JSON.stringify({ parentPath, name }), signal,
    });
  }

  async snapshot(signal?: AbortSignal) {
    const snap = await this.request("/api/snapshot", KernelSnapshot, { signal });
    this.observePeerIdentity({
      epoch: snap.epoch,
      version: snap.version,
      machineId: snap.machine.machineId,
    });
    return snap;
  }

  entries(signal?: AbortSignal) {
    return this.request("/api/entries", z.array(AcpEntryDescriptor), { signal });
  }

  probeEntry(entryId: string, signal?: AbortSignal) {
    return this.request(
      `/api/entries/${encodeURIComponent(entryId)}/probe`,
      AcpEntryDescriptor,
      { method: "POST", signal },
    );
  }
}
