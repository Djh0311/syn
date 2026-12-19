import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KernelSnapshot, ProjectRecord, TranscriptItem } from "../../../shared/protocol";

type SnapshotThread = KernelSnapshot["threads"][number];
import type { DraftBotChat, DraftChat, NodeView } from "../../store/nodeConnectionStore";
import type { SelectedRoom } from "../../store/roomsClient";
import { useNodeRoomSummaries, useRoomDetail } from "../../store/roomsStore";
import type { FloatingThreadInfo } from "./FloatingActionCard";
import { collectSubagentChildren, resolveSubagentRootThread } from "./SubagentPanel";

export interface ResolvedRightProject {
  nodeId: string;
  projectId: string;
  node: NodeView;
  project: ProjectRecord;
  /** Non-null when an active thread in this exact project is currently selected. */
  activeThread?: SnapshotThread;
  /** True when bound to a discussion room with targetProjectId. */
  fromRoom?: boolean;
}

export interface SelectableProjectOption {
  nodeId: string;
  projectId: string;
  nodeLabel: string;
  nodeOsKind?: string;
  nodeOnline: boolean;
  project: ProjectRecord;
}

export interface RightProjectContextState {
  bound: ResolvedRightProject | null;
  active: ResolvedRightProject | null;
  isManual: boolean;
  selectableProjects: SelectableProjectOption[];
  selectManualProject: (nodeId: string, projectId: string) => void;
  clearManualProject: () => void;
}

function findNonSystemProject(node: NodeView | undefined, projectId: string | null | undefined): ProjectRecord | null {
  if (!node || !projectId) return null;
  const project = node.snapshot?.projects.find((p) => p.projectId === projectId);
  if (!project || project.isSystem) return null;
  return project;
}

export function useRightProjectContext(params: {
  view: string;
  nodes: Record<string, NodeView>;
  selected?: { nodeId: string; threadId: string };
  node?: NodeView;
  thread?: SnapshotThread;
  draftChat?: DraftChat;
  draftBotChat?: DraftBotChat;
  selectedRoom?: SelectedRoom | null;
  selectedSchedule?: { nodeId: string; scheduleId: string };
}): RightProjectContextState {
  const { view, nodes, selected, node, thread, draftChat, draftBotChat, selectedRoom, selectedSchedule } = params;

  const roomDetail = useRoomDetail(selectedRoom?.nodeId ?? "", selectedRoom?.roomId ?? "");
  const roomSummariesByNode = useNodeRoomSummaries();

  const roomTargetProjectId = useMemo(() => {
    if (!selectedRoom) return null;
    if (roomDetail?.room.targetProjectId) return roomDetail.room.targetProjectId;
    const summary = roomSummariesByNode[selectedRoom.nodeId]?.items.find(
      (item) => item.roomId === selectedRoom.roomId,
    );
    return summary?.targetProjectId ?? null;
  }, [selectedRoom, roomDetail, roomSummariesByNode]);

  const contextSignature = useMemo(() => {
    if (view === "bots" && selectedRoom) return `room:${selectedRoom.nodeId}:${selectedRoom.roomId}`;
    if (view === "chat" && draftChat) return `draft:${draftChat.nodeId}:${draftChat.projectId}`;
    if ((view === "chat" || view === "bots") && draftBotChat) return `draftBot:${draftBotChat.nodeId}:${draftBotChat.botId}`;
    if (view === "schedules" && selectedSchedule) {
      return `schedule:${selectedSchedule.nodeId}:${selectedSchedule.scheduleId}`;
    }
    if (selected) return `thread:${selected.nodeId}:${selected.threadId}`;
    return `view:${view}`;
  }, [view, selectedRoom, draftChat, draftBotChat, selectedSchedule, selected]);

  const bound = useMemo<ResolvedRightProject | null>(() => {
    if (view === "bots" && selectedRoom) {
      const roomNode = nodes[selectedRoom.nodeId];
      const project = findNonSystemProject(roomNode, roomTargetProjectId);
      if (roomNode && project) {
        return {
          nodeId: selectedRoom.nodeId,
          projectId: project.projectId,
          node: roomNode,
          project,
          fromRoom: true,
        };
      }
      return null;
    }

    if (view === "chat" && draftChat) {
      const draftNode = nodes[draftChat.nodeId];
      const project = findNonSystemProject(draftNode, draftChat.projectId);
      if (draftNode && project) {
        return { nodeId: draftChat.nodeId, projectId: project.projectId, node: draftNode, project };
      }
      return null;
    }

    if ((view === "chat" || view === "bots") && draftBotChat) {
      const botNode = nodes[draftBotChat.nodeId];
      const bot = botNode?.snapshot?.bots.find((b) => b.botId === draftBotChat.botId);
      const project = findNonSystemProject(botNode, bot?.projectId);
      if (botNode && project) {
        return { nodeId: draftBotChat.nodeId, projectId: project.projectId, node: botNode, project };
      }
      return null;
    }

    if (view === "schedules" && selectedSchedule) {
      const schedNode = nodes[selectedSchedule.nodeId];
      const job = schedNode?.snapshot?.schedules.find((j) => j.scheduleId === selectedSchedule.scheduleId);
      const project = findNonSystemProject(schedNode, job?.projectId);
      if (schedNode && project) {
        const activeThread =
          selected?.nodeId === selectedSchedule.nodeId && thread?.projectId === project.projectId ? thread : undefined;
        return {
          nodeId: selectedSchedule.nodeId,
          projectId: project.projectId,
          node: schedNode,
          project,
          activeThread,
        };
      }
      return null;
    }

    if (selected && node && thread) {
      const project = findNonSystemProject(node, thread.projectId);
      if (project) {
        return {
          nodeId: node.config.nodeId,
          projectId: project.projectId,
          node,
          project,
          activeThread: thread,
        };
      }
    }

    return null;
  }, [view, nodes, selected, node, thread, draftChat, draftBotChat, selectedRoom, roomTargetProjectId, selectedSchedule]);

  const [manualChoice, setManualChoice] = useState<{
    nodeId: string;
    projectId: string;
    contextSignature: string;
  } | null>(null);

  const prevSignatureRef = useRef(contextSignature);
  useEffect(() => {
    if (bound) {
      if (manualChoice) setManualChoice(null);
    } else if (prevSignatureRef.current !== contextSignature && manualChoice) {
      setManualChoice(null);
    }
    prevSignatureRef.current = contextSignature;
  }, [bound, contextSignature, manualChoice]);

  const manualResolved = useMemo<ResolvedRightProject | null>(() => {
    if (bound || !manualChoice || manualChoice.contextSignature !== contextSignature) return null;
    const targetNode = nodes[manualChoice.nodeId];
    const project = findNonSystemProject(targetNode, manualChoice.projectId);
    if (!targetNode || !project) return null;
    return {
      nodeId: manualChoice.nodeId,
      projectId: project.projectId,
      node: targetNode,
      project,
    };
  }, [bound, manualChoice, contextSignature, nodes]);

  const selectableProjects = useMemo<SelectableProjectOption[]>(() => {
    const activeList: SelectableProjectOption[] = [];
    const archivedList: SelectableProjectOption[] = [];
    for (const n of Object.values(nodes)) {
      const snap = n.snapshot;
      if (!snap) continue;
      for (const p of snap.projects) {
        if (p.isSystem) continue;
        const opt: SelectableProjectOption = {
          nodeId: n.config.nodeId,
          projectId: p.projectId,
          nodeLabel: n.config.label,
          nodeOsKind: snap.machine?.osKind,
          nodeOnline: n.status === "online",
          project: p,
        };
        if (p.archived) archivedList.push(opt);
        else activeList.push(opt);
      }
    }
    return [...activeList, ...archivedList];
  }, [nodes]);

  const selectManualProject = useCallback(
    (nodeId: string, projectId: string) => {
      setManualChoice({ nodeId, projectId, contextSignature });
    },
    [contextSignature],
  );

  const clearManualProject = useCallback(() => {
    setManualChoice(null);
  }, []);

  const active = bound ?? manualResolved;

  return {
    bound,
    active,
    isManual: Boolean(!bound && manualResolved),
    selectableProjects,
    selectManualProject,
    clearManualProject,
  };
}

export function deriveRightDockThreadMeta(params: {
  isChatView: boolean;
  draftChat?: DraftChat;
  draftBotChat?: DraftBotChat;
  selectedSchedule?: { nodeId: string; scheduleId: string };
  nodes: Record<string, NodeView>;
  node?: NodeView;
  pageNodeId?: string;
  thread?: SnapshotThread;
  activeItems: readonly TranscriptItem[];
}): {
  activeThreadInfo: FloatingThreadInfo;
  subagentCount: number;
  subagentRunning: boolean;
  subagentError: boolean;
} {
  const { isChatView, draftChat, draftBotChat, selectedSchedule, nodes, node, pageNodeId, thread, activeItems } = params;
  const allNodesList = Object.values(nodes);
  const onlineNodeCount = allNodesList.filter((n) => n.status === "online").length;
  const hasConcreteThread = Boolean(isChatView && !draftChat && !draftBotChat && !selectedSchedule && node && thread);

  const activeThreadInfo: FloatingThreadInfo =
    hasConcreteThread && node && thread
      ? {
          touchedFiles: node.snapshot?.touchedFilesByThread?.[thread.threadId]?.length ?? 0,
          worktreeActive: thread.worktree?.status === "active",
          modelLabel:
            thread.modelId?.split("/").filter(Boolean).at(-1) ??
            node.snapshot?.entries.find((e) => e.id === thread.entryId)?.label ??
            thread.entryId,
          messageTurns: activeItems.filter((item) => item.type === "user").length,
          projectName: node.snapshot?.projects.find((p) => p.projectId === thread.projectId)?.name,
          nodeLabel: node.config.label,
          onlineNodeCount,
          totalNodeCount: allNodesList.length,
          nodeId: node.config.nodeId,
          threadId: thread.threadId,
          entryId: thread.entryId,
          threadStatus: thread.status,
          currentAccount: thread.lastRouteAttribution?.alias ?? thread.lastRouteAttribution?.account ?? null,
          isDraft: false,
          modelId: thread.modelId ?? undefined,
          contextUsage: thread.contextUsage,
          runtime: node.snapshot?.threadRuntimeByThread?.[thread.threadId],
          nodeStatus: node.status,
          nodeLastReconnectedAt: node.lastReconnectedAt,
          entries: node.snapshot?.entries,
          usageUsed: thread.usageUsed,
          usageSize: thread.usageSize,
          updatedAt: thread.updatedAt,
          running: thread.status === "running" || thread.status === "waiting_approval",
          canActOnContext:
            node.status === "online" &&
            !thread.archived &&
            thread.status !== "running" &&
            thread.status !== "waiting_approval",
          items: activeItems,
        }
      : {
          onlineNodeCount,
          totalNodeCount: allNodesList.length,
          nodeLabel: (node ?? (pageNodeId ? nodes[pageNodeId] : undefined))?.config.label,
          isDraft: true,
        };

  const activeSubagentRoot =
    hasConcreteThread && node && thread
      ? resolveSubagentRootThread(thread, node.snapshot?.threads, node.snapshot?.projects)
      : undefined;
  const activeSubagentChildren = collectSubagentChildren(
    activeSubagentRoot,
    node?.snapshot?.threads,
    node?.snapshot?.projects,
  );

  return {
    activeThreadInfo,
    subagentCount: activeSubagentChildren.length,
    subagentRunning: activeSubagentChildren.some((c) => c.status === "running" || c.status === "waiting_approval"),
    subagentError: activeSubagentChildren.some((c) => c.status === "error" || c.status === "load_error"),
  };
}
