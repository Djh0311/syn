import { useEffect } from "react";
import { create } from "zustand";
import type {
  HarnessTaskPacketDetail,
  HarnessTaskPacketSummary,
  ProjectHarnessPlanResolution,
  PromoteProjectIdeaResponse,
} from "../../shared/contracts/projectHarnessPlan";
import type {
  ProjectHarnessVerifyState,
  ProjectVerifyLogResponse,
  RunProjectVerifyResponse,
} from "../../shared/contracts/projectHarnessVerify";
import type { SendMessageResponse, ThreadRecord } from "../../shared/protocol";
import { client, connections, errorLabel, getState as getWorkbenchState, useWorkbench } from "./nodeConnectionStore";

export type ProjectPipelineView = "idea" | "active" | "done";
export type HarnessSliceStatus = "idle" | "loading" | "ready" | "offline" | "error";

export interface PacketDetailEntry {
  status: "loading" | "ready" | "error";
  detail?: HarnessTaskPacketDetail;
  error?: string;
}

export interface VerifyLogEntry {
  status: "loading" | "ready" | "error";
  log?: ProjectVerifyLogResponse;
  error?: string;
}

export interface ProjectHarnessEntry {
  key: string;
  nodeId: string;
  projectId: string;
  connectionGeneration?: number;
  planStatus: HarnessSliceStatus;
  plan: ProjectHarnessPlanResolution | null;
  planError: string | null;
  verifyStatus: HarnessSliceStatus;
  verify: ProjectHarnessVerifyState | null;
  verifyError: string | null;
  activeThreadsStatus: HarnessSliceStatus;
  activeThreads: ThreadRecord[];
  activeThreadsError: string | null;
  packetsStatus: "idle" | "loading" | "ready" | "error";
  packets: HarnessTaskPacketSummary[];
  packetsError: string | null;
  packetDetails: Record<string, PacketDetailEntry>;
  logsByRunId: Record<string, VerifyLogEntry>;
  promotingIdeaIds: Record<string, boolean>;
  runningCommandIds: Record<string, boolean>;
  aligningDocs: boolean;
  lastSyncedAt: number | null;
}

export interface ProjectPanelViewState {
  pipelineView: ProjectPipelineView;
  foldedGroups: Record<string, boolean>;
  showAllDone: boolean;
  waitingExpanded: boolean;
  verifyExpanded: boolean;
  packetsExpanded: boolean;
  expandedPacketRelPath: string | null;
  expandedLogRunId: string | null;
}

export const DEFAULT_PROJECT_PANEL_VIEW: ProjectPanelViewState = {
  pipelineView: "active",
  foldedGroups: {},
  showAllDone: false,
  waitingExpanded: false,
  verifyExpanded: false,
  packetsExpanded: false,
  expandedPacketRelPath: null,
  expandedLogRunId: null,
};

export type AlignProjectHarnessDocsResult = SendMessageResponse;

export function projectHarnessKey(nodeId: string, projectId: string): string {
  return `${nodeId}:${projectId}`;
}

function createEmptyEntry(nodeId: string, projectId: string): ProjectHarnessEntry {
  return {
    key: projectHarnessKey(nodeId, projectId),
    nodeId,
    projectId,
    planStatus: "idle",
    plan: null,
    planError: null,
    verifyStatus: "idle",
    verify: null,
    verifyError: null,
    activeThreadsStatus: "idle",
    activeThreads: [],
    activeThreadsError: null,
    packetsStatus: "idle",
    packets: [],
    packetsError: null,
    packetDetails: {},
    logsByRunId: {},
    promotingIdeaIds: {},
    runningCommandIds: {},
    aligningDocs: false,
    lastSyncedAt: null,
  };
}

interface ProjectHarnessStoreState {
  entries: Record<string, ProjectHarnessEntry>;
  viewByProject: Record<string, ProjectPanelViewState>;
}

export const useProjectHarnessStore = create<ProjectHarnessStoreState>(() => ({
  entries: {},
  viewByProject: {},
}));

const inflightControllers = new Map<string, AbortController>();
const requestSeqByScope = new Map<string, number>();

function nextScopeRequest(scopeKey: string): { seq: number; controller: AbortController } {
  const prev = inflightControllers.get(scopeKey);
  if (prev) prev.abort();
  const controller = new AbortController();
  inflightControllers.set(scopeKey, controller);
  const seq = (requestSeqByScope.get(scopeKey) ?? 0) + 1;
  requestSeqByScope.set(scopeKey, seq);
  return { seq, controller };
}

function isRequestCurrent(
  scopeKey: string,
  seq: number,
  nodeId: string,
  expectedGeneration: number | undefined,
  signal: AbortSignal,
): boolean {
  if (signal.aborted) return false;
  if (requestSeqByScope.get(scopeKey) !== seq) return false;
  const node = getWorkbenchState().nodes[nodeId];
  if (!node || node.status !== "online") return false;
  if (node.connectionGeneration !== expectedGeneration) return false;
  return connections.has(nodeId);
}

function patchEntry(
  nodeId: string,
  projectId: string,
  updater: (prev: ProjectHarnessEntry) => ProjectHarnessEntry,
): void {
  const key = projectHarnessKey(nodeId, projectId);
  useProjectHarnessStore.setState((state) => {
    const prev = state.entries[key] ?? createEmptyEntry(nodeId, projectId);
    const next = updater(prev);
    if (next === prev) return state;
    return { entries: { ...state.entries, [key]: next } };
  });
}

export function setProjectPanelViewState(
  nodeId: string,
  projectId: string,
  patch: Partial<ProjectPanelViewState> | ((prev: ProjectPanelViewState) => ProjectPanelViewState),
): void {
  const key = projectHarnessKey(nodeId, projectId);
  useProjectHarnessStore.setState((state) => {
    const prev = state.viewByProject[key] ?? DEFAULT_PROJECT_PANEL_VIEW;
    const next = typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
    return { viewByProject: { ...state.viewByProject, [key]: next } };
  });
}

export function abortProjectHarnessRequests(nodeId: string, projectId: string): void {
  const prefix = `${projectHarnessKey(nodeId, projectId)}::`;
  for (const [scopeKey, controller] of inflightControllers.entries()) {
    if (scopeKey.startsWith(prefix)) {
      controller.abort();
      inflightControllers.delete(scopeKey);
    }
  }
}

export async function refreshProjectHarness(
  nodeId: string,
  projectId: string,
  opts: { silent?: boolean } = {},
): Promise<void> {
  const key = projectHarnessKey(nodeId, projectId);
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;

  if (!node || node.status !== "online" || !connections.has(nodeId)) {
    abortProjectHarnessRequests(nodeId, projectId);
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      connectionGeneration: generation,
      planStatus: "offline",
      plan: null,
      planError: null,
      verifyStatus: "offline",
      verify: null,
      verifyError: null,
      activeThreadsStatus: "offline",
      activeThreads: [],
      activeThreadsError: null,
    }));
    return;
  }

  const planScope = `${key}::plan`;
  const verifyScope = `${key}::verify`;
  const threadsScope = `${key}::activeThreads`;
  const planReq = nextScopeRequest(planScope);
  const verifyReq = nextScopeRequest(verifyScope);
  const threadsReq = nextScopeRequest(threadsScope);

  if (!opts.silent) {
    patchEntry(nodeId, projectId, (prev) => {
      const genChanged = prev.connectionGeneration !== undefined && prev.connectionGeneration !== generation;
      return {
        ...prev,
        connectionGeneration: generation,
        planStatus: prev.plan && !genChanged ? prev.planStatus : "loading",
        plan: genChanged ? null : prev.plan,
        planError: null,
        verifyStatus: prev.verify && !genChanged ? prev.verifyStatus : "loading",
        verify: genChanged ? null : prev.verify,
        verifyError: null,
        activeThreadsStatus: prev.activeThreadsStatus === "ready" && !genChanged ? "ready" : "loading",
        activeThreadsError: null,
        ...(genChanged
          ? { activeThreads: [], packets: [], packetsStatus: "idle" as const, packetDetails: {}, logsByRunId: {} }
          : {}),
      };
    });
  }

  const remote = client(nodeId);

  const planPromise = remote
    .getProjectHarnessPlan(projectId, planReq.controller.signal)
    .then((plan) => {
      if (!isRequestCurrent(planScope, planReq.seq, nodeId, generation, planReq.controller.signal)) return;
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        planStatus: "ready",
        plan,
        planError: null,
        lastSyncedAt: Date.now(),
      }));
    })
    .catch((err) => {
      if (!isRequestCurrent(planScope, planReq.seq, nodeId, generation, planReq.controller.signal)) return;
      const msg = errorLabel(err);
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        planStatus: "error",
        planError: msg,
      }));
    });

  const verifyPromise = remote
    .getProjectHarnessVerify(projectId, verifyReq.controller.signal)
    .then((verify) => {
      if (!isRequestCurrent(verifyScope, verifyReq.seq, nodeId, generation, verifyReq.controller.signal)) return;
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        verifyStatus: "ready",
        verify,
        verifyError: null,
      }));
    })
    .catch((err) => {
      if (!isRequestCurrent(verifyScope, verifyReq.seq, nodeId, generation, verifyReq.controller.signal)) return;
      const msg = errorLabel(err);
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        verifyStatus: "error",
        verifyError: msg,
      }));
    });

  const threadsPromise = remote
    .getProjectActiveThreads(projectId, threadsReq.controller.signal)
    .then((activeThreads) => {
      if (!isRequestCurrent(threadsScope, threadsReq.seq, nodeId, generation, threadsReq.controller.signal)) return;
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        activeThreadsStatus: "ready",
        activeThreads,
        activeThreadsError: null,
      }));
    })
    .catch((err) => {
      if (!isRequestCurrent(threadsScope, threadsReq.seq, nodeId, generation, threadsReq.controller.signal)) return;
      const msg = errorLabel(err);
      console.warn("[projectHarnessStore] active-threads fetch failed:", err);
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        activeThreadsStatus: "error",
        activeThreadsError: msg,
      }));
    });

  await Promise.allSettled([planPromise, verifyPromise, threadsPromise]);
}

export async function promoteProjectIdea(
  nodeId: string,
  projectId: string,
  ideaItemId: string,
  rawLine?: string,
): Promise<PromoteProjectIdeaResponse> {
  const key = projectHarnessKey(nodeId, projectId);
  const existing = useProjectHarnessStore.getState().entries[key];
  if (existing?.promotingIdeaIds[ideaItemId]) {
    throw new Error("正在转为待办，请稍候");
  }
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;
  if (!node || node.status !== "online" || !connections.has(nodeId)) {
    throw new Error("来源机器离线，无法转为待办");
  }

  patchEntry(nodeId, projectId, (prev) => ({
    ...prev,
    promotingIdeaIds: { ...prev.promotingIdeaIds, [ideaItemId]: true },
  }));

  try {
    const res = await client(nodeId).promoteProjectIdea(projectId, {
      ideaItemId,
      ...(rawLine ? { rawLine } : {}),
    });
    const liveNode = getWorkbenchState().nodes[nodeId];
    if (liveNode?.status === "online" && liveNode.connectionGeneration === generation) {
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        planStatus: "ready",
        plan: res.plan,
        planError: null,
        lastSyncedAt: Date.now(),
      }));
    }
    return res;
  } finally {
    patchEntry(nodeId, projectId, (prev) => {
      const nextMap = { ...prev.promotingIdeaIds };
      delete nextMap[ideaItemId];
      return { ...prev, promotingIdeaIds: nextMap };
    });
  }
}

export async function runProjectVerifyCommand(
  nodeId: string,
  projectId: string,
  commandId: string,
): Promise<RunProjectVerifyResponse> {
  const key = projectHarnessKey(nodeId, projectId);
  const existing = useProjectHarnessStore.getState().entries[key];
  if (existing?.runningCommandIds[commandId]) {
    throw new Error("该验收命令正在运行中");
  }
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;
  if (!node || node.status !== "online" || !connections.has(nodeId)) {
    throw new Error("来源机器离线，无法重跑验收");
  }

  patchEntry(nodeId, projectId, (prev) => ({
    ...prev,
    runningCommandIds: { ...prev.runningCommandIds, [commandId]: true },
  }));

  try {
    const runRequestId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `verify-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await client(nodeId).runProjectVerifyCommand(projectId, { commandId, runRequestId });
    const liveNode = getWorkbenchState().nodes[nodeId];
    if (liveNode?.status === "online" && liveNode.connectionGeneration === generation) {
      patchEntry(nodeId, projectId, (prev) => ({
        ...prev,
        connectionGeneration: generation,
        verifyStatus: "ready",
        verify: res.state,
        verifyError: null,
      }));
    }
    return res;
  } finally {
    patchEntry(nodeId, projectId, (prev) => {
      const nextMap = { ...prev.runningCommandIds };
      delete nextMap[commandId];
      return { ...prev, runningCommandIds: nextMap };
    });
  }
}

export async function alignProjectHarnessDocs(
  nodeId: string,
  projectId: string,
  threadId: string,
): Promise<AlignProjectHarnessDocsResult> {
  const key = projectHarnessKey(nodeId, projectId);
  const existing = useProjectHarnessStore.getState().entries[key];
  if (existing?.aligningDocs) {
    throw new Error("正在发起对齐文档回合，请稍候");
  }
  const node = getWorkbenchState().nodes[nodeId];
  if (!node || node.status !== "online" || !connections.has(nodeId)) {
    throw new Error("来源机器离线，无法发起文档对齐");
  }

  patchEntry(nodeId, projectId, (prev) => ({ ...prev, aligningDocs: true }));
  try {
    return await client(nodeId).alignProjectHarnessDocs(projectId, { threadId });
  } finally {
    patchEntry(nodeId, projectId, (prev) => ({ ...prev, aligningDocs: false }));
  }
}

export async function loadProjectVerifyLog(
  nodeId: string,
  projectId: string,
  runId: string,
): Promise<ProjectVerifyLogResponse | null> {
  const key = projectHarnessKey(nodeId, projectId);
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;
  if (!node || node.status !== "online" || !connections.has(nodeId)) return null;

  const scope = `${key}::log:${runId}`;
  const req = nextScopeRequest(scope);
  patchEntry(nodeId, projectId, (prev) => ({
    ...prev,
    logsByRunId: { ...prev.logsByRunId, [runId]: { status: "loading" } },
  }));

  try {
    const log = await client(nodeId).getProjectVerifyLog(projectId, runId, req.controller.signal);
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return null;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      logsByRunId: { ...prev.logsByRunId, [runId]: { status: "ready", log } },
    }));
    return log;
  } catch (err) {
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return null;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      logsByRunId: { ...prev.logsByRunId, [runId]: { status: "error", error: errorLabel(err) } },
    }));
    return null;
  }
}

export async function loadProjectTaskPackets(nodeId: string, projectId: string): Promise<void> {
  const key = projectHarnessKey(nodeId, projectId);
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;
  if (!node || node.status !== "online" || !connections.has(nodeId)) return;

  const scope = `${key}::packets`;
  const req = nextScopeRequest(scope);
  patchEntry(nodeId, projectId, (prev) => ({
    ...prev,
    packetsStatus: "loading",
    packetsError: null,
  }));

  try {
    const packets = await client(nodeId).listProjectHarnessPackets(projectId, req.controller.signal);
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      packetsStatus: "ready",
      packets,
      packetsError: null,
    }));
  } catch (err) {
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      packetsStatus: "error",
      packetsError: errorLabel(err),
    }));
  }
}

export async function loadProjectTaskPacketDetail(
  nodeId: string,
  projectId: string,
  relPath: string,
): Promise<void> {
  const key = projectHarnessKey(nodeId, projectId);
  const node = getWorkbenchState().nodes[nodeId];
  const generation = node?.connectionGeneration;
  if (!node || node.status !== "online" || !connections.has(nodeId)) return;

  const scope = `${key}::packet:${relPath}`;
  const req = nextScopeRequest(scope);
  patchEntry(nodeId, projectId, (prev) => ({
    ...prev,
    packetDetails: { ...prev.packetDetails, [relPath]: { status: "loading" } },
  }));

  try {
    const detail = await client(nodeId).readProjectHarnessPacket(projectId, relPath, req.controller.signal);
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      packetDetails: { ...prev.packetDetails, [relPath]: { status: "ready", detail } },
    }));
  } catch (err) {
    if (!isRequestCurrent(scope, req.seq, nodeId, generation, req.controller.signal)) return;
    patchEntry(nodeId, projectId, (prev) => ({
      ...prev,
      packetDetails: { ...prev.packetDetails, [relPath]: { status: "error", error: errorLabel(err) } },
    }));
  }
}

/**
 * Keeps the active project's harness plan, verification summary, and active threads fresh:
 * - Refetches on project switch, node reconnect, or connectionGeneration change (aborting stale requests).
 * - Silently refreshes when a thread in this project settles or touchedFilesByThread updates.
 */
export function useProjectHarnessSync(
  nodeId: string | undefined,
  projectId: string | undefined,
  active: boolean,
): void {
  const nodeStatus = useWorkbench((s) => (nodeId ? s.nodes[nodeId]?.status : undefined));
  const connectionGeneration = useWorkbench((s) => (nodeId ? s.nodes[nodeId]?.connectionGeneration : undefined));

  useEffect(() => {
    if (!active || !nodeId || !projectId) return;
    void refreshProjectHarness(nodeId, projectId, { silent: false });
    return () => {
      abortProjectHarnessRequests(nodeId, projectId);
    };
  }, [active, nodeId, projectId, nodeStatus, connectionGeneration]);

  useEffect(() => {
    if (!active || !nodeId || !projectId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSilentRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void refreshProjectHarness(nodeId, projectId, { silent: true });
      }, 300);
    };

    const snapshotOfProject = () => {
      const snap = getWorkbenchState().nodes[nodeId]?.snapshot;
      const threadStatuses = new Map<string, string>();
      const touchedRefs = new Map<string, unknown>();
      for (const t of snap?.threads ?? []) {
        if (t.projectId !== projectId || t.originKind === "room") continue;
        const rt = snap?.threadRuntimeByThread?.[t.threadId];
        const bgWait = t.backgroundWaiting === true || rt?.backgroundWaiting === true || rt?.backgroundWait?.waiting === true;
        const bgCount = rt?.backgroundWait?.count ?? 0;
        threadStatuses.set(t.threadId, `${t.status}|${bgWait ? 1 : 0}|${bgCount}`);
        touchedRefs.set(t.threadId, snap?.touchedFilesByThread?.[t.threadId]);
      }
      return { threadStatuses, touchedRefs };
    };

    let prev = snapshotOfProject();
    const unsub = useWorkbench.subscribe(() => {
      const next = snapshotOfProject();
      let changed = prev.threadStatuses.size !== next.threadStatuses.size;
      if (!changed) {
        for (const [tid, status] of next.threadStatuses.entries()) {
          if (prev.threadStatuses.get(tid) !== status) {
            changed = true;
            break;
          }
          if (prev.touchedRefs.get(tid) !== next.touchedRefs.get(tid)) {
            changed = true;
            break;
          }
        }
      }
      prev = next;
      if (changed) scheduleSilentRefresh();
    });

    const onExternalRefresh = () => scheduleSilentRefresh();
    window.addEventListener("syn:harness-refresh", onExternalRefresh);
    window.addEventListener("syn:inbox-sync", onExternalRefresh);

    return () => {
      if (timer) clearTimeout(timer);
      unsub();
      window.removeEventListener("syn:harness-refresh", onExternalRefresh);
      window.removeEventListener("syn:inbox-sync", onExternalRefresh);
    };
  }, [active, nodeId, projectId]);
}
