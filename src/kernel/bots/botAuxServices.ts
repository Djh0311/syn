import type { BotMemoryStoreApi } from "../../shared/contracts/botMemory";
import type { BotRecord, CreateBotRequest, ProjectRecord, SendBotMessageRequest, SendBotMessageResponse, ThreadRecord } from "../../shared/protocol";
import type { IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import type { TranscriptStore } from "../transcriptStore";
import { extractThreadConclusion, recordBotDoneEntry } from "./botMaintenance";
import type { BotMemoryStore } from "./botMemoryStore";
import { BotSideChatService } from "./botSideChat";
import { ExpertSubagentService } from "./expertSubagent";
import { SUBAGENT_WAKEUP_CREATED_BY, SubagentWakeupCoordinator } from "./subagentWakeup";

export interface BotAuxServicesHost {
  root: string;
  db: IndexDb;
  store: TranscriptStore;
  bus: EventBus;
  memoryStore: BotMemoryStore;
  botMemory?: BotMemoryStoreApi;
  recipePath: (botId: string) => string;
  listBots: () => BotRecord[];
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  resolveTargetProject: (bot: BotRecord) => ProjectRecord;
  serialBotState: <T>(botId: string, action: () => Promise<T>) => Promise<T>;
  hasMaintenanceQueue: (botId: string) => boolean;
  isThreadBusy: (threadId: string) => boolean;
  hasPendingApprovals?: (threadId: string) => boolean;
  hasPendingQuestion?: (threadId: string) => boolean;
  hasPendingAutoResume?: (threadId: string) => boolean;
  getLastSettledRunId?: (threadId: string) => string | undefined;
  getParentThreadId?: (threadId: string) => string | null | undefined;
  getTouchedFilesCount?: (threadId: string) => number;
  defaultSubagentEntryId?: () => string | undefined;
  cancelThread?: (threadId: string) => Promise<void>;
  startSideChatTurn?: (opts: { thread: ThreadRecord; text: string; requestId: string }) => Promise<{ runId: string; queued?: boolean }>;
  spawnSubagentForMain?: (opts: {
    projectId: string;
    entryId: string;
    modelId?: string | null;
    title: string;
    task: string;
    requestId: string;
    parentThreadId?: string;
    bindingEpoch?: string | null;
    onThreadCreated?: (thread: ThreadRecord) => void;
  }) => Promise<{ thread: ThreadRecord; runId: string }>;
  ensureMainActiveThread?: (botId: string) => Promise<ThreadRecord | undefined>;
  cancelQueuedWakeup?: (parentThreadId: string, requestId: string) => void;
  deliverUserThreadWakeup?: (opts: {
    threadId: string;
    requestId: string;
    text: string;
    creationSource: "bot";
    createdBy: string;
    canAuthorize: false;
  }) => Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  createExpertBot: (req: CreateBotRequest, parentBotId: string, bindingEpoch?: string | null) => BotRecord;
  readBotRecipe?: (botId: string) => string;
  isRequestInQueue?: (threadId: string, requestId: string) => boolean;
  sendBotMessage: (id: string, req: SendBotMessageRequest) => Promise<SendBotMessageResponse>;
}

export function createBotAuxServices(host: BotAuxServicesHost): {
  wakeupCoordinator: SubagentWakeupCoordinator;
  expertService: ExpertSubagentService;
  sideChatService: BotSideChatService;
} {
  let expertService!: ExpertSubagentService;
  let sideChatService!: BotSideChatService;

  const wakeupCoordinator = new SubagentWakeupCoordinator({
    root: host.root,
    db: host.db,
    store: host.store,
    bus: host.bus,
    findBot: host.findBot,
    findThread: host.findThread,
    getParentThreadId: host.getParentThreadId,
    getLastSettledRunId: host.getLastSettledRunId,
    isThreadWaitingForOwner: (tid) =>
      Boolean(
        host.hasPendingApprovals?.(tid) ||
          host.hasPendingQuestion?.(tid) ||
          host.hasPendingAutoResume?.(tid),
      ),
    hasMaintenanceQueue: host.hasMaintenanceQueue,
    deliverToBot: async ({ botId, expectedThreadId, requestId, text }) => {
      const res = await host.sendBotMessage(botId, {
        text,
        requestId,
        expectedThreadId,
        delivery: "queue",
        creationSource: "bot",
        createdBy: SUBAGENT_WAKEUP_CREATED_BY,
      });
      return { queued: res.queued, discardedOnFailure: res.discardedOnFailure, runId: res.runId };
    },
    deliverToUserThread: host.deliverUserThreadWakeup
      ? async ({ threadId, requestId, text }) => {
          const res = await host.deliverUserThreadWakeup!({
            threadId,
            requestId,
            text,
            creationSource: "bot",
            createdBy: SUBAGENT_WAKEUP_CREATED_BY,
            canAuthorize: false,
          });
          return { queued: res.queued, discardedOnFailure: res.discardedOnFailure, runId: res.runId };
        }
      : undefined,
    serialBotState: host.serialBotState,
    recordBotDone: ({ botId, thread, outcome, parentThreadId, summary, runId, userText, createdBy, startedAt, finishedAt, touchedFiles }) =>
      recordBotDoneEntry({
        db: host.db,
        store: host.store,
        botMemory: host.botMemory ?? host.memoryStore,
        getTouchedFilesCount: host.getTouchedFilesCount,
        botId,
        thread,
        outcome,
        source: "subagent",
        parentThreadId,
        summary,
        runId,
        userText,
        createdBy,
        startedAt,
        finishedAt,
        touchedFiles,
      }),
    extractConclusion: (thread, outcome) => extractThreadConclusion(host.store, thread, outcome),
    resolveExpertDelegationTarget: (thread, runId, requestId) => expertService.consumeDelegationTarget(thread, runId, requestId),
    isRequestStillQueued: host.isRequestInQueue,
    cancelQueuedWakeup: host.cancelQueuedWakeup,
  });

  expertService = new ExpertSubagentService({
    root: host.root,
    db: host.db,
    bus: host.bus,
    listBots: host.listBots,
    findBot: host.findBot,
    findThread: host.findThread,
    createExpertBot: host.createExpertBot,
    readBotRecipe: host.readBotRecipe,
    sendBotMessage: async (botId, req) => {
      const res = await host.sendBotMessage(botId, req);
      return { thread: res.thread, runId: res.runId, queued: res.queued, discardedOnFailure: res.discardedOnFailure };
    },
  });

  const readOnlyMemory = host.botMemory ?? host.memoryStore;
  sideChatService = new BotSideChatService({
    db: host.db,
    store: host.store,
    bus: host.bus,
    readBotMemory: (botId) => readOnlyMemory.readMemory(botId),
    recipePath: host.recipePath,
    listBots: host.listBots,
    findBot: host.findBot,
    findThread: host.findThread,
    resolveTargetProject: host.resolveTargetProject,
    isThreadBusy: host.isThreadBusy,
    hasPendingApprovals: host.hasPendingApprovals,
    hasPendingQuestion: host.hasPendingQuestion,
    hasPendingAutoResume: host.hasPendingAutoResume,
    getParentThreadId: host.getParentThreadId,
    defaultSubagentEntryId: host.defaultSubagentEntryId,
    cancelThread: host.cancelThread,
    startSideChatTurn:
      host.startSideChatTurn ??
      (async ({ thread, text, requestId }) => {
        if (!host.deliverUserThreadWakeup) {
          throw new Error("侧边对话执行器未配置");
        }
        const res = await host.deliverUserThreadWakeup({
          threadId: thread.threadId,
          requestId,
          text,
          creationSource: "bot",
          createdBy: "sidechat",
          canAuthorize: false,
        });
        return { runId: res.runId, queued: res.queued };
      }),
    spawnSubagentForMain: host.spawnSubagentForMain,
    delegateToExpert: (opts) => expertService.delegateTask(opts),
    ensureMainActiveThread: host.ensureMainActiveThread,
    isRequestInQueue: host.isRequestInQueue,
    deliverChangeToMainBot: async ({ botId, text, requestId }) => {
      const res = await host.sendBotMessage(botId, {
        text,
        requestId,
        delivery: "queue",
        creationSource: "bot",
        createdBy: "relay:sidechat_handoff",
      });
      return { thread: res.thread, runId: res.runId, queued: res.queued, discardedOnFailure: res.discardedOnFailure };
    },
  });

  return { wakeupCoordinator, expertService, sideChatService };
}
