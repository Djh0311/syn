import { create } from "zustand";
import type { MorningCompanionDecision, MorningDecisionReceipt } from "../../shared/protocol";

export interface MorningReturnContext {
  seq: number;
  reportNodeId: string;
  reportDate: string;
  targetKind: "answer_question" | "discuss_draft" | "inspect_artifact" | "open_kb";
  decisionId?: string;
  overviewDecisionId?: string;
  title: string;
  projectName: string;
  projectCardPath?: string | null;
  targetNodeId?: string;
  targetProjectId?: string;
  targetThreadId?: string;
  targetItemId?: string;
  subsequentChangesSummary?: string;
  disagreementSummary?: string;
  artifactRelPath?: string;
  artifactVersion?: string;
  artifactComparisonNote?: string;
}

export interface MorningViewSessionSnapshot {
  scrollTop: number;
  projectScrollTop?: number;
  intelScrollTop?: number;
  selectedProjectId: string;
  selectedContextKey: string | null;
  inlineDecisionId: string;
  draftsByKey: Record<string, string>;
}

interface MorningSessionState {
  sessionsByReportKey: Record<string, MorningViewSessionSnapshot>;
  receiptOverridesByReportKey: Record<string, Record<string, MorningDecisionReceipt>>;
  activeMemoryTab: "morning" | "mem" | "kb";
  returnContext: MorningReturnContext | null;
  nextReturnSeq: number;
  returnToMorningSeq: number;
  updateSession: (reportKey: string, patch: Partial<MorningViewSessionSnapshot>) => void;
  setDraft: (reportKey: string, draftKey: string, value: string) => void;
  setReceiptOverride: (reportKey: string, decisionId: string, receipt: MorningDecisionReceipt) => void;
  pruneStaleReceiptOverrides: (reportKey: string, serverReceipts: Record<string, MorningDecisionReceipt>) => void;
  setActiveMemoryTab: (tab: "morning" | "mem" | "kb") => void;
  setReturnContext: (ctx: Omit<MorningReturnContext, "seq"> | null) => void;
  triggerReturnToMorning: () => MorningReturnContext | null;
  clearReturnContext: () => void;
}

const DEFAULT_SNAPSHOT: MorningViewSessionSnapshot = {
  scrollTop: 0,
  projectScrollTop: 0,
  intelScrollTop: 0,
  selectedProjectId: "",
  selectedContextKey: null,
  inlineDecisionId: "",
  draftsByKey: {},
};

export const useMorningSessionStore = create<MorningSessionState>((set, get) => ({
  sessionsByReportKey: {},
  receiptOverridesByReportKey: {},
  activeMemoryTab: "morning",
  returnContext: null,
  nextReturnSeq: 1,
  returnToMorningSeq: 0,
  updateSession: (reportKey, patch) =>
    set((state) => {
      const current = state.sessionsByReportKey[reportKey] ?? DEFAULT_SNAPSHOT;
      return {
        sessionsByReportKey: {
          ...state.sessionsByReportKey,
          [reportKey]: { ...current, ...patch },
        },
      };
    }),
  setDraft: (reportKey, draftKey, value) =>
    set((state) => {
      const current = state.sessionsByReportKey[reportKey] ?? DEFAULT_SNAPSHOT;
      const nextDrafts = { ...current.draftsByKey };
      if (value) nextDrafts[draftKey] = value;
      else delete nextDrafts[draftKey];
      return {
        sessionsByReportKey: {
          ...state.sessionsByReportKey,
          [reportKey]: { ...current, draftsByKey: nextDrafts },
        },
      };
    }),
  setReceiptOverride: (reportKey, decisionId, receipt) =>
    set((state) => ({
      receiptOverridesByReportKey: {
        ...state.receiptOverridesByReportKey,
        [reportKey]: {
          ...(state.receiptOverridesByReportKey[reportKey] ?? {}),
          [decisionId]: receipt,
        },
      },
    })),
  pruneStaleReceiptOverrides: (reportKey, serverReceipts) =>
    set((state) => {
      const current = state.receiptOverridesByReportKey[reportKey];
      if (!current) return state;
      let changed = false;
      const next: Record<string, MorningDecisionReceipt> = {};
      for (const [id, local] of Object.entries(current)) {
        const server = serverReceipts[id];
        if (server && receiptTimestampMs(server) >= receiptTimestampMs(local)) {
          changed = true;
          continue;
        }
        next[id] = local;
      }
      if (!changed) return state;
      return {
        receiptOverridesByReportKey: {
          ...state.receiptOverridesByReportKey,
          [reportKey]: next,
        },
      };
    }),
  setActiveMemoryTab: (tab) => set({ activeMemoryTab: tab }),
  setReturnContext: (ctx) =>
    set((state) =>
      ctx
        ? { returnContext: { ...ctx, seq: state.nextReturnSeq }, nextReturnSeq: state.nextReturnSeq + 1 }
        : { returnContext: null },
    ),
  triggerReturnToMorning: () => {
    const active = get().returnContext;
    set((state) => ({
      returnToMorningSeq: state.returnToMorningSeq + 1,
      returnContext: null,
    }));
    return active;
  },
  clearReturnContext: () => set({ returnContext: null }),
}));

export function receiptTimestampMs(r?: MorningDecisionReceipt): number {
  if (!r) return 0;
  const parsed = Date.parse(r.revokedAt ?? r.amendedAt ?? r.decidedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function mergeDecisionReceipts(
  serverReceipts: Record<string, MorningDecisionReceipt>,
  localOverrides: Record<string, MorningDecisionReceipt>,
): Record<string, MorningDecisionReceipt> {
  const merged: Record<string, MorningDecisionReceipt> = { ...serverReceipts };
  for (const [id, local] of Object.entries(localOverrides)) {
    const server = serverReceipts[id];
    if (!server || receiptTimestampMs(local) > receiptTimestampMs(server)) {
      merged[id] = local;
    }
  }
  return merged;
}

export function getMorningSessionSnapshot(reportKey: string): MorningViewSessionSnapshot {
  return useMorningSessionStore.getState().sessionsByReportKey[reportKey] ?? DEFAULT_SNAPSHOT;
}

export function buildMorningProjectDiscussDraft(
  reportDate: string,
  decision: MorningCompanionDecision,
): string {
  const { locator } = decision;
  const lines: string[] = [
    `【围绕 ${reportDate} 晨报事项继续讨论 · ${locator.projectName}】`,
    `问题：${decision.title}`,
    `背景：${decision.summary}`,
  ];
  if (locator.quoteExcerpt) lines.push(`原问摘录：${locator.quoteExcerpt}`);
  if (locator.subsequentChangesSummary) lines.push(`后续变化：${locator.subsequentChangesSummary}`);
  if (locator.disagreementSummary) lines.push(`当前分歧：${locator.disagreementSummary}`);
  if (decision.recommendation) lines.push(`晨报建议：${decision.recommendation}`);
  const pointers = [
    locator.threadId ? `原对话 threadId=${locator.threadId}${locator.itemId ? ` (itemId=${locator.itemId})` : ""}` : "",
    locator.projectCardPath ? `项目卡=${locator.projectCardPath}` : "",
    locator.artifactRelPath
      ? `成品=${locator.artifactRelPath}${locator.artifactVersion ? `@${locator.artifactVersion}` : ""}`
      : "",
  ].filter(Boolean);
  if (pointers.length > 0) lines.push(`原件位置：${pointers.join("；")}`);
  lines.push("", "我想先确认：");
  return lines.join("\n");
}

export function buildFallbackMorningReceipt(
  params: Omit<MorningDecisionReceipt, "status" | "decidedAt"> & { kind?: string },
): MorningDecisionReceipt {
  const { kind, ...rest } = params;
  const status: MorningDecisionReceipt["status"] =
    kind === "authorize_once"
      ? "authorized_once"
      : kind === "accept_artifact"
        ? "artifact_accepted"
        : kind === "reject_artifact"
          ? "artifact_rejected"
          : kind === "revoke"
            ? "revoked"
            : "decided";
  return { ...rest, status, decidedAt: new Date().toISOString() };
}

export function buildReturnContextFromDecision(
  reportNodeId: string,
  reportDate: string,
  targetKind: MorningReturnContext["targetKind"],
  decision: MorningCompanionDecision,
  overrides?: { targetNodeId?: string; targetProjectId?: string },
): Omit<MorningReturnContext, "seq"> {
  const { locator } = decision;
  return {
    reportNodeId,
    reportDate,
    targetKind,
    decisionId: decision.decisionId,
    overviewDecisionId: decision.overviewDecisionId,
    title: decision.title,
    projectName: locator.projectName,
    projectCardPath: locator.projectCardPath,
    targetNodeId: overrides?.targetNodeId ?? locator.nodeId ?? reportNodeId,
    targetProjectId: overrides?.targetProjectId ?? locator.projectId,
    targetThreadId: locator.threadId,
    targetItemId: locator.itemId,
    subsequentChangesSummary: locator.subsequentChangesSummary,
    disagreementSummary: locator.disagreementSummary,
    artifactRelPath: locator.artifactRelPath,
    artifactVersion: locator.artifactVersion,
    artifactComparisonNote: locator.artifactComparisonNote,
  };
}
