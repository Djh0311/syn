import type {
  CreateProjectRequest,
  GatewayQuotasResponse,
  PublicTokenRecord,
  ReconcileGatewayRenewalsRequest,
  ResolveDistillItemRequest,
  SnoozeAlertRequest,
  UploadAttachmentRequest,
} from "../../shared/protocol";
import { saveProjectFile, type FileTransfer } from "./fileTransfer";
import type { FileSaveApi } from "../../shared/contracts/desktopBridge";
import type { ProjectFileMutateRequest } from "../../shared/contracts/projectFiles";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import {
  applyWorkbenchEvent,
  clearNodeSubmissionCaches,
  dropNodeThreadCache,
  dropSelectedState,
  handleNodeSnapshot,
  initChatSessionStoreSubscriptions,
  invalidateNodeAuth,
  releaseFrontendIdleMemory,
  selectThread,
} from "./chatSessionStore";
import { registerDraftSelectThread } from "./draftModelStore";
import {
  cancelNodeWaits,
  handleGavelRequired,
  registerGavelEventDispatcher,
  verifyOpenTickets,
} from "./gavelActionStore";
import {
  client,
  getState,
  registerConnectionCallbacks,
  setState,
  useWorkbench,
  type DocRef,
  type WorkbenchState,
} from "./nodeConnectionStore";
import { invalidateGatewayModules, invalidateModule, useResourceMeta } from "./resourceStore";
import { mergeThreadRecord } from "./projection";

registerGavelEventDispatcher((nodeId, event) => applyWorkbenchEvent(nodeId, event));
registerDraftSelectThread((nodeId, threadId) => selectThread(nodeId, threadId));
registerConnectionCallbacks({
  onGavelRequired: handleGavelRequired,
  onCancelNodeWaits: cancelNodeWaits,
  onVerifyOpenTickets: verifyOpenTickets,
  onSnapshot: handleNodeSnapshot,
  onEvent: applyWorkbenchEvent,
  onInvalidateNodeAuth: invalidateNodeAuth,
  onDropNodeThreadCache: dropNodeThreadCache,
  onClearNodeSubmissionCaches: clearNodeSubmissionCaches,
  onDropSelectedState: dropSelectedState,
  onSelectThread: selectThread,
});
initChatSessionStoreSubscriptions(useWorkbench.subscribe);

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("syn:release-idle-memory", releaseFrontendIdleMemory);
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const visibility = () => {
      clearTimeout(hiddenTimer);
      if (document.visibilityState === "hidden") hiddenTimer = setTimeout(releaseFrontendIdleMemory, 600000);
    };
    document.addEventListener("visibilitychange", visibility);
    visibility();
  }
}

export * from "./nodeConnectionStore";
export * from "./gavelActionStore";
export * from "./draftModelStore";
export * from "./chatSessionStore";
export * from "./cachedReadHook";

export const recoverModule = (nodeId: string, moduleId: string) => client(nodeId).recoverModule(moduleId);
export const listAudit = (nodeId: string) => client(nodeId).listAudit();
export const undoAudit = (nodeId: string, id: string) => client(nodeId).undoAudit(id);
export const listTrash = (nodeId: string) => client(nodeId).listTrashItems();
export const restoreTrashItem = (nodeId: string, id: string) => client(nodeId).restoreTrashItem(id);
export const listRedlines = (nodeId: string) => client(nodeId).listRedlines();
export const listTokens = (nodeId: string) => client(nodeId).listTokens();
export const issueToken = (nodeId: string, body: Pick<PublicTokenRecord, "caller" | "label">) =>
  client(nodeId).issueToken(body);
export const revokeToken = (nodeId: string, tokenId: string) => client(nodeId).revokeToken({ tokenId });

export async function createProject(id: string, req: CreateProjectRequest) {
  const project = await client(id).createProject(req);
  applyWorkbenchEvent(id, { type: "project-updated", project });
  return project;
}
export const activeThreadsForProject = (nodeId: string, projectId: string) =>
  client(nodeId).activeThreadsForProject(projectId);
export const deleteProject = (nodeId: string, projectId: string) => client(nodeId).deleteProject(projectId);
export async function updateProject(nodeId: string, ...args: Parameters<RemoteKernelClient["updateProject"]>) {
  const project = await client(nodeId).updateProject(...args);
  applyWorkbenchEvent(nodeId, { type: "project-updated", project });
}

export const uploadAttachment = (
  id: string,
  projectId: string,
  req: UploadAttachmentRequest,
  threadId?: string,
) => client(id).uploadAttachment(projectId, req, threadId);
export const loadProjectFiles = (
  id: string,
  projectId: string,
  dir = "",
  signal?: AbortSignal,
  threadId?: string,
) => client(id).listProjectFiles(projectId, dir, signal, threadId);
export const searchProjectFiles = (
  id: string,
  projectId: string,
  query: string,
  limit?: number,
  signal?: AbortSignal,
  threadId?: string,
) => client(id).searchProjectFiles(projectId, query, limit, signal, threadId);
export const loadProjectGitStatus = (
  id: string,
  projectId: string,
  signal?: AbortSignal,
  threadId?: string,
) => client(id).getProjectGitStatus(projectId, signal, threadId);
export const mutateProjectFile = (
  id: string,
  projectId: string,
  req: ProjectFileMutateRequest,
  signal?: AbortSignal,
) => client(id).mutateProjectFile(projectId, req, signal);
export async function switchThreadAccount(
  id: string,
  threadId: string,
  account: string,
  signal?: AbortSignal,
) {
  const res = await client(id).switchThreadAccount(threadId, { account }, signal);
  const prev = getState().nodes[id]?.snapshot?.threads.find((t) => t.threadId === threadId);
  const thread = mergeThreadRecord(prev, res.thread);
  applyWorkbenchEvent(id, { type: "thread-updated", thread });
  return { ...res, thread };
}
export const saveFileToDesktop = (id: string, target: FileSaveApi, transfer: FileTransfer) =>
  saveProjectFile(client(id), target, transfer);
export const loadFilePreview = (
  id: string,
  projectId: string,
  path: string,
  signal?: AbortSignal,
  threadId?: string,
) => client(id).getFilePreview(projectId, path, signal, threadId);
export const loadFileDiff = async (
  id: string,
  projectId: string,
  path: string,
  signal?: AbortSignal,
  threadId?: string,
) => client(id).getFileDiff(projectId, path, signal, threadId);
import { createFileObjectUrl } from "./fileObjectUrl";
export async function loadFileRawBlobUrl(...args: Parameters<typeof loadFileRawBlob>) {
  return createFileObjectUrl(await loadFileRawBlob(...args));
}
export async function loadFileRawBlob(
  id: string,
  projectId: string,
  path: string,
  signal?: AbortSignal,
  threadId?: string,
  fallbackMimeType?: string,
) {
  const file = await client(id).getFileRaw(projectId, path, signal, threadId);
  const contentType =
    (!file.contentType || file.contentType === "application/octet-stream") &&
    fallbackMimeType &&
    /^image\/(?:png|jpe?g|webp|gif)$/i.test(fallbackMimeType)
      ? fallbackMimeType
      : file.contentType;
  return new Blob([file.data], { type: contentType });
}
export function resolveProjectFiles(
  id: string,
  projectId: string,
  body: import("../../shared/fileLinkProtocol").ResolveFilesRequest,
  signal?: AbortSignal,
) {
  return client(id).resolveProjectFiles(projectId, body, signal);
}
export function loadFilePreviewWithMedia(
  id: string,
  projectId: string,
  path: string,
  signal?: AbortSignal,
  threadId?: string,
) {
  return client(id).getFilePreviewWithMedia(projectId, path, signal, threadId);
}
export function resolveNodeMediaUrl(id: string, streamPath: string) {
  const origin = new URL(getState().nodes[id].config.baseUrl).origin;
  const url = new URL(streamPath, origin);
  if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) throw new Error("无效的媒体地址");
  return url.href;
}
export function openFilePreview(target: Omit<NonNullable<WorkbenchState["pendingFilePreview"]>, "seq">) {
  setState((s) => ({ pendingFilePreview: { ...target, seq: (s.pendingFilePreview?.seq ?? 0) + 1 } }));
}
export function requestTranscriptJump(target: Omit<NonNullable<WorkbenchState["pendingTranscriptJump"]>, "seq">) {
  setState((s) => ({ pendingTranscriptJump: { ...target, seq: (s.pendingTranscriptJump?.seq ?? 0) + 1 } }));
}
export function clearPendingTranscriptJump(seq?: number) {
  setState((s) => {
    if (!s.pendingTranscriptJump) return {};
    if (seq !== undefined && s.pendingTranscriptJump.seq !== seq) return {};
    return { pendingTranscriptJump: undefined };
  });
}
export const setPendingDocRef = (ref: DocRef) => setState({ pendingDocRef: ref });
export const clearPendingDocRef = () => setState({ pendingDocRef: null });

export const createTerminal = (nodeId: string, ...args: Parameters<RemoteKernelClient["createTerminal"]>) =>
  client(nodeId).createTerminal(...args);
export const readTerminalOutput = (nodeId: string, ...args: Parameters<RemoteKernelClient["readTerminalOutput"]>) =>
  client(nodeId).readTerminalOutput(...args);
export const sendTerminalInput = (nodeId: string, ...args: Parameters<RemoteKernelClient["sendTerminalInput"]>) =>
  client(nodeId).sendTerminalInput(...args);
export const resizeTerminal = (nodeId: string, ...args: Parameters<RemoteKernelClient["resizeTerminal"]>) =>
  client(nodeId).resizeTerminal(...args);
export async function deleteTerminal(nodeId: string, id: string) {
  const result = await client(nodeId).deleteTerminal(id);
  applyWorkbenchEvent(nodeId, { type: "terminal-deleted", terminalId: id });
  return result;
}

export const createSchedule = (nodeId: string, ...args: Parameters<RemoteKernelClient["createSchedule"]>) =>
  client(nodeId).createSchedule(...args);
export const updateSchedule = (nodeId: string, ...args: Parameters<RemoteKernelClient["updateSchedule"]>) =>
  client(nodeId).updateSchedule(...args);
export const runSchedule = (nodeId: string, ...args: Parameters<RemoteKernelClient["runSchedule"]>) =>
  client(nodeId).runSchedule(...args);
export const deleteSchedule = (nodeId: string, ...args: Parameters<RemoteKernelClient["deleteSchedule"]>) =>
  client(nodeId).deleteSchedule(...args);

export const discoverTools = (nodeId: string, signal?: AbortSignal) => client(nodeId).discoverTools(signal);
export const listNodeDirs = (nodeId: string, dirPath?: string, signal?: AbortSignal) =>
  client(nodeId).listDirs(dirPath, signal);
export const createNodeDir = (nodeId: string, parentPath: string, name: string, signal?: AbortSignal) =>
  client(nodeId).createDir(parentPath, name, signal);
export const createTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["createTool"]>) =>
  client(nodeId).createTool(...args);
export const updateTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["updateTool"]>) =>
  client(nodeId).updateTool(...args);
export const deleteTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["deleteTool"]>) =>
  client(nodeId).deleteTool(...args);
export const startTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["startTool"]>) =>
  client(nodeId).startTool(...args);
export const stopTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["stopTool"]>) =>
  client(nodeId).stopTool(...args);
export const runTool = (nodeId: string, ...args: Parameters<RemoteKernelClient["runTool"]>) =>
  client(nodeId).runTool(...args);
export const readToolLogs = (nodeId: string, ...args: Parameters<RemoteKernelClient["readToolLogs"]>) =>
  client(nodeId).readToolLogs(...args);

export async function createBot(nodeId: string, ...args: Parameters<RemoteKernelClient["createBot"]>) {
  const created = await client(nodeId).createBot(...args);
  applyWorkbenchEvent(nodeId, { type: "bot-updated", bot: created });
  return created;
}
export const updateBot = (nodeId: string, ...args: Parameters<RemoteKernelClient["updateBot"]>) =>
  client(nodeId).updateBot(...args);
export const deleteBot = (nodeId: string, ...args: Parameters<RemoteKernelClient["deleteBot"]>) =>
  client(nodeId).deleteBot(...args);
export const getBotRecipe = (nodeId: string, ...args: Parameters<RemoteKernelClient["getBotRecipe"]>) =>
  client(nodeId).getBotRecipe(...args);
export const saveBotRecipe = (nodeId: string, ...args: Parameters<RemoteKernelClient["saveBotRecipe"]>) =>
  client(nodeId).saveBotRecipe(...args);
export const sendBotMessage = (nodeId: string, ...args: Parameters<RemoteKernelClient["sendBotMessage"]>) =>
  client(nodeId).sendBotMessage(...args);
export const resetBot = (nodeId: string, ...args: Parameters<RemoteKernelClient["resetBot"]>) =>
  client(nodeId).resetBot(...args);
export const resolveNotification = (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["resolveNotification"]>
) => client(nodeId).resolveNotification(...args);

export const loadUsageSummary = (nodeId: string, ...args: Parameters<RemoteKernelClient["usage"]>) =>
  client(nodeId).usage(...args);
export const loadUsageRequestPage = (nodeId: string, ...args: Parameters<RemoteKernelClient["usageRequestPage"]>) =>
  client(nodeId).usageRequestPage(...args);
export const loadGatewayStatus = (nodeId: string, ...args: Parameters<RemoteKernelClient["gatewayStatus"]>) =>
  client(nodeId).gatewayStatus(...args);
export const setClaudeMode = async (nodeId: string, ...args: Parameters<RemoteKernelClient["setClaudeMode"]>) => {
  const res = await client(nodeId).setClaudeMode(...args);
  invalidateGatewayModules(nodeId);
  invalidateModule("upgrades", nodeId);
  return res;
};
const inflightQuotas = new Map<string, Promise<GatewayQuotasResponse>>();

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export function loadGatewayQuotas(nodeId: string, signal?: AbortSignal): Promise<GatewayQuotasResponse> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  const tick = useResourceMeta.getState().invalidations[`${nodeId}::quotas`] ?? 0;
  const generation = getState().nodes[nodeId]?.connectionGeneration;
  const key = `${nodeId}#${generation}#${getState().gatewayRevision}#${tick}`;
  let pending = inflightQuotas.get(key);
  if (!pending) {
    try {
      pending = client(nodeId).gatewayQuotas().then(quota => {
        const node = getState().nodes[nodeId];
        if (node?.connectionGeneration !== generation) throw new DOMException("节点连接已切换", "AbortError");
        const machine = node?.snapshot?.machine;
        return quota.machine?.machineId || !machine ? quota : { ...quota, machine };
      }).finally(() => {
        if (inflightQuotas.get(key) === pending) inflightQuotas.delete(key);
      });
    } catch (err) {
      return Promise.reject(err);
    }
    inflightQuotas.set(key, pending);
  }
  return raceWithAbort(pending, signal);
}
export const loadGatewayRouting = (nodeId: string, ...args: Parameters<RemoteKernelClient["gatewayRouting"]>) =>
  client(nodeId).gatewayRouting(...args);
export const setRoutingStrategy = async (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["setRoutingStrategy"]>
) => {
  const res = await client(nodeId).setRoutingStrategy(...args);
  invalidateGatewayModules(nodeId);
  return res;
};
export const setRoutingFirst = async (nodeId: string, ...args: Parameters<RemoteKernelClient["setAccountFirst"]>) => {
  const res = await client(nodeId).setAccountFirst(...args);
  invalidateGatewayModules(nodeId);
  return res;
};
export const setRoutingOrder = async (nodeId: string, ...args: Parameters<RemoteKernelClient["setAccountOrder"]>) => {
  const res = await client(nodeId).setAccountOrder(...args);
  invalidateGatewayModules(nodeId);
  return res;
};
export const updateGatewayModels = async (nodeId: string, ...args: Parameters<RemoteKernelClient["updateModels"]>) => {
  const res = await client(nodeId).updateModels(...args);
  invalidateGatewayModules(nodeId);
  return res;
};
export const resetGatewayAccountQuota = async (
  id: string,
  body: { agent: string; email: string; cardIndex?: number; cardId?: string },
) => {
  const res = await client(id).gatewayAccountResetQuota(body);
  invalidateGatewayModules(id);
  applyWorkbenchEvent(id, { type: "gateway-updated", at: new Date().toISOString() });
  return res;
};

export const loadGatewayUpgrades = (nodeId: string, ...args: Parameters<RemoteKernelClient["gatewayUpgrades"]>) =>
  client(nodeId).gatewayUpgrades(...args);
export const checkGatewayUpgrades = (nodeId: string, ...args: Parameters<RemoteKernelClient["checkUpgrades"]>) =>
  client(nodeId).checkUpgrades(...args);
export const stageVerifyUpgrade = async (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["stageVerifyUpgrade"]>
) => {
  const res = await client(nodeId).stageVerifyUpgrade(...args);
  invalidateModule("upgrades", nodeId);
  return res;
};
export const rollbackUpgrade = async (nodeId: string, ...args: Parameters<RemoteKernelClient["rollbackUpgrade"]>) => {
  const res = await client(nodeId).rollbackUpgrade(...args);
  invalidateModule("upgrades", nodeId);
  return res;
};
export const loadDesktopUpgradeStatus = (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["desktopUpgradeStatus"]>
) => client(nodeId).desktopUpgradeStatus(...args);
export const applyDesktopUpgrade = async (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["applyDesktopUpgrade"]>
) => {
  const res = await client(nodeId).applyDesktopUpgrade(...args);
  invalidateModule("upgrades", nodeId);
  return res;
};
export const invokeCapability = (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["invokeCapability"]>
) => client(nodeId).invokeCapability(...args);
export const rollbackDesktopUpgrade = async (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["rollbackDesktopUpgrade"]>
) => {
  const res = await client(nodeId).rollbackDesktopUpgrade(...args);
  invalidateModule("upgrades", nodeId);
  return res;
};
export async function openClaudeLoginTerminal(
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["claudeLoginTerminal"]>
) {
  const terminal = await client(nodeId).claudeLoginTerminal(...args);
  invalidateGatewayModules(nodeId);
  invalidateModule("upgrades", nodeId);
  applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal });
  setState((s) => ({
    pendingTerminalId: {
      nodeId,
      terminalId: terminal.terminalId,
      projectId: terminal.projectId,
      seq: (s.pendingTerminalId?.seq ?? 0) + 1,
    },
  }));
  return terminal;
}
export async function openClaudeTerminalResume(
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["claudeTerminalResume"]>
) {
  const terminal = await client(nodeId).claudeTerminalResume(...args);
  applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal });
  setState((s) => ({
    pendingTerminalId: {
      nodeId,
      terminalId: terminal.terminalId,
      projectId: terminal.projectId,
      seq: (s.pendingTerminalId?.seq ?? 0) + 1,
    },
  }));
  return terminal;
}

export const loadMemoryState = (nodeId: string, ...args: Parameters<RemoteKernelClient["getMemoryState"]>) =>
  client(nodeId).getMemoryState(...args);
export const getThreadContextState = (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["getThreadContextState"]>
) => client(nodeId).getThreadContextState(...args);
export const setThreadContextEnabled = (
  nodeId: string,
  threadId: string,
  payload: boolean | Parameters<RemoteKernelClient["setThreadContextEnabled"]>[1],
) => {
  const body = typeof payload === "boolean" ? { enabled: payload, whoamiEnabled: payload } : payload;
  return client(nodeId).setThreadContextEnabled(threadId, body);
};
export const getHistoryDetail = (nodeId: string, ...args: Parameters<RemoteKernelClient["getHistoryDetail"]>) =>
  client(nodeId).getHistoryDetail(...args);
export const revertMemoryChange = (nodeId: string, ...args: Parameters<RemoteKernelClient["revertChange"]>) =>
  client(nodeId).revertChange(...args);
export const distillThread = (nodeId: string, ...args: Parameters<RemoteKernelClient["distillThread"]>) =>
  client(nodeId).distillThread(...args);
export const listKbShelves = (nodeId: string, ...args: Parameters<RemoteKernelClient["listShelves"]>) =>
  client(nodeId).listShelves(...args);
export const searchKb = (nodeId: string, ...args: Parameters<RemoteKernelClient["searchKb"]>) =>
  client(nodeId).searchKb(...args);
export const readKbDoc = (nodeId: string, ...args: Parameters<RemoteKernelClient["readDoc"]>) =>
  client(nodeId).readDoc(...args);

export const getWorkflows = (nodeId: string, ...args: Parameters<RemoteKernelClient["getWorkflows"]>) =>
  client(nodeId).getWorkflows(...args);
export const createWorkflow = (nodeId: string, ...args: Parameters<RemoteKernelClient["createWorkflow"]>) =>
  client(nodeId).createWorkflow(...args);
export const updateWorkflow = (nodeId: string, ...args: Parameters<RemoteKernelClient["updateWorkflow"]>) =>
  client(nodeId).updateWorkflow(...args);
export const deleteWorkflow = (nodeId: string, ...args: Parameters<RemoteKernelClient["deleteWorkflow"]>) =>
  client(nodeId).deleteWorkflow(...args);

export const getRenewals = (nodeId: string, ...args: Parameters<RemoteKernelClient["getRenewals"]>) =>
  client(nodeId).getRenewals(...args);
export const createRenewal = (nodeId: string, ...args: Parameters<RemoteKernelClient["createRenewal"]>) =>
  client(nodeId).createRenewal(...args);
export const updateRenewal = (nodeId: string, ...args: Parameters<RemoteKernelClient["updateRenewal"]>) =>
  client(nodeId).updateRenewal(...args);
export const markRenewalRenewed = (nodeId: string, ...args: Parameters<RemoteKernelClient["markRenewalRenewed"]>) =>
  client(nodeId).markRenewalRenewed(...args);
export const seedRenewals = (nodeId: string, ...args: Parameters<RemoteKernelClient["seedRenewals"]>) =>
  client(nodeId).seedRenewals(...args);
export const deleteRenewal = (nodeId: string, ...args: Parameters<RemoteKernelClient["deleteRenewal"]>) =>
  client(nodeId).deleteRenewal(...args);

export const getMorningReport = (nodeId: string, ...args: Parameters<RemoteKernelClient["getMorningReport"]>) =>
  client(nodeId).getMorningReport(...args);
export const undoMorningChange = (nodeId: string, ...args: Parameters<RemoteKernelClient["undoMorningChange"]>) =>
  client(nodeId).undoMorningChange(...args);
export const decideMorningItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["decideMorningItem"]>) =>
  client(nodeId).decideMorningItem(...args);
export const listDistillMaterials = (
  nodeId: string,
  ...args: Parameters<RemoteKernelClient["listDistillMaterials"]>
) => client(nodeId).listDistillMaterials(...args);
export const getDistillDigest = (nodeId: string, params?: { date?: string; since?: string }, signal?: AbortSignal) =>
  client(nodeId).getDistillDigest(params, signal);
export async function resolveDistillItem(
  nodeId: string,
  itemId: string,
  body: ResolveDistillItemRequest,
  signal?: AbortSignal,
) {
  const res = await client(nodeId).resolveDistillItem(itemId, body, signal);
  setState((s) => ({ memoryVersion: s.memoryVersion + 1, overviewVersion: s.overviewVersion + 1 }));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
  return res;
}
export async function reconcileGatewayRenewals(
  nodeId: string,
  body?: ReconcileGatewayRenewalsRequest,
  signal?: AbortSignal,
) {
  const res = await client(nodeId).reconcileGatewayRenewals(body, signal);
  setState((s) => ({ memoryVersion: s.memoryVersion + 1, overviewVersion: s.overviewVersion + 1 }));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
  return res;
}

export const loadInbox = (nodeId: string, signal?: AbortSignal) => client(nodeId).getInbox(signal);
export const loadAlerts = (nodeId: string, signal?: AbortSignal) => client(nodeId).getAlerts(signal);
export async function ackNodeAlert(nodeId: string, alertId: string, signal?: AbortSignal) {
  const res = await client(nodeId).ackAlert(alertId, signal);
  setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
  return res;
}
export async function snoozeNodeAlert(
  nodeId: string,
  alertId: string,
  duration: SnoozeAlertRequest | "1d" | "7d",
  signal?: AbortSignal,
) {
  const body: SnoozeAlertRequest = typeof duration === "string" ? { duration } : duration;
  const res = await client(nodeId).snoozeAlert(alertId, body, signal);
  setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
  return res;
}

export const loadOverview = (nodeId: string, ...args: Parameters<RemoteKernelClient["getOverview"]>) =>
  client(nodeId).getOverview(...args);
export const refreshOverviewAsync = (nodeId: string) => client(nodeId).refreshOverviewAsync();
export const refreshOverview = (nodeId: string, ...args: Parameters<RemoteKernelClient["refreshOverview"]>) =>
  client(nodeId).refreshOverview(...args);
export const decideOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["decideItem"]>) =>
  client(nodeId).decideItem(...args);
export const dispatchOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["dispatchItem"]>) =>
  client(nodeId).dispatchItem(...args);
export const acceptOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["acceptItem"]>) =>
  client(nodeId).acceptItem(...args);
export const rejectOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["rejectItem"]>) =>
  client(nodeId).rejectItem(...args);
export const deferOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["deferItem"]>) =>
  client(nodeId).deferItem(...args);
export const dismissOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["dismissItem"]>) =>
  client(nodeId).dismissItem(...args);
export const adoptOverviewItem = (nodeId: string, ...args: Parameters<RemoteKernelClient["adoptItem"]>) =>
  client(nodeId).adoptItem(...args);

export {
  clearQuotaStore,
  invalidateNodeQuotas,
  mergeOnlineQuotaSources,
  publishNodeQuota,
  publishNodeQuotaError,
  QUOTA_SOURCE_PRIORITY,
  quotaSourcePriority,
  useQuotaStore,
} from "./quotaStore";
