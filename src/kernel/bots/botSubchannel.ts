import { randomUUID } from "node:crypto";
import {
  ROOM_SEAT_STOPPED_MESSAGE,
  type RoomErrorCategory,
  type RoomLedgerTag,
  type RoomMember,
} from "../../shared/contracts/rooms";
import type {
  AcpEntryDescriptor,
  BotRecord,
  OpeningDocsSelection,
  ProjectRecord,
  SendBotMessageRequest,
  ThreadRecord,
  TranscriptItem,
} from "../../shared/protocol";
import { buildThreadGuardOptions, evaluateThreadSensitivity } from "../agent/sensitiveReferenceGuard";
import { httpError } from "../db";
import { isProjectRecordArchived } from "../projectLifecycle";
import type { EventBus } from "../eventBus";
import { assertEntryModelEnabled, isPureLaborCatalogModel } from "../gateway/modelEnablementGuard";
import type {
  RoomSubchannelEnsureInput,
  RoomSubchannelEnsureResult,
  RoomSubchannelExecutor,
  RoomSubchannelTurnInput,
  RoomSubchannelTurnOutcome,
} from "../rooms/roomSubchannelTypes";
import type { TranscriptStore } from "../transcriptStore";
import { buildRoomSubchannelBootstrap, HANDOFF_PROMPT, collectRecentTurns } from "./botContextBuilder";
import { automationAllowed, measureThreadUsage, readBotMaintenanceConfig, stillHighAfterCompact } from "./botMaintenance";
import type { BotMemoryStore } from "./botMemoryStore";

export interface BotSubchannelDeps {
  db: {
    project(id: string): ProjectRecord;
    thread(id: string): ThreadRecord;
    createThread(
      projectId: string,
      entryId: string,
      title: string,
      modelId: string | null | undefined,
      opts?: {
        originKind?: ThreadRecord["originKind"];
        originId?: string | null;
        botId?: string | null;
        bootstrapContext?: string | null;
        previousThreadId?: string | null;
      },
    ): ThreadRecord;
    update(id: string, patch: Partial<ThreadRecord>): ThreadRecord;
  };
  bus: EventBus;
  store: TranscriptStore;
  memoryStore: BotMemoryStore;
  meta?: import("../agent/sensitiveReferenceGuard").ThreadSensitivityContext["meta"];
  dir?: string;
  kbDir?: string | null;
  recipePath: (botId: string) => string;
  findBot: (botId?: string | null) => BotRecord | undefined;
  assertBotEnabled: (botId: string) => void;
  findThread: (threadId?: string | null) => ThreadRecord | undefined;
  ensureBotSystemProject: (publish?: boolean) => ProjectRecord;
  isProjectArchived?: (projectId: string) => boolean;
  hydrateThread?: (thread: ThreadRecord) => ThreadRecord;
  serialThread: <T>(threadId: string, action: () => Promise<T>) => Promise<T>;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (threadId: string) => boolean;
  setThreadPermission?: (threadId: string, mode: NonNullable<SendBotMessageRequest["permissionMode"]>) => void;
  setThreadEffort?: (threadId: string, effort: string | null | undefined) => void;
  initializeThreadOpeningDocs?: (threadId: string, openingDocs?: OpeningDocsSelection) => void;
  updateThreadModel?: (threadId: string, modelId: string | null, effort?: string | null) => void;
  getAccountOverride?: (threadId: string) => { account?: string | null } | undefined;
  setAccountOverride?: (threadId: string, account: string | null) => void;
  switchThreadAccount?: (threadId: string, account: string) => Promise<{ account: string | null }>;
  getThreadRuntimeAccount?: (threadId: string) => string | null | undefined;
  sendRoomTurn?: (opts: {
    thread: ThreadRecord;
    requestId: string;
    text: string;
    entryId?: string;
    modelId?: string | null;
    effort?: string | null;
    roomLedger: RoomLedgerTag;
  }) => Promise<{ thread: ThreadRecord; runId: string }>;
  startFallbackTurn?: (opts: {
    thread: ThreadRecord;
    text: string;
    effort?: string | null;
    creationSource: "room";
  }) => Promise<{ runId: string }>;
  cancelThread?: (threadId: string) => Promise<void>;
  archiveThread: (threadId: string) => Promise<void>;
  runNativeCompact: (threadId: string) => Promise<{
    ok: boolean;
    beforeUsed?: number | null;
    afterUsed?: number | null;
    usageSize?: number | null;
    errorCode?: string | number;
  }>;
  summarizeHandoff?: (threadId: string, prompt: string) => Promise<string | null>;
  hasRuntimeCompactCommand?: (threadId: string) => boolean;
  subscribeAssistantDelta?: (
    listener: (ev: { threadId: string; itemId: string; delta: string }) => void,
  ) => () => void;
  subscribeThreadSettled?: (
    listener: (thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => void,
  ) => () => void;
}

interface SubchannelContextMeta {
  roomId: string;
  roomTitle: string;
  roomTopic?: string;
  roomMemory?: string;
  member: RoomMember;
}

export function classifyRoomError(error: unknown, cancelled = false): RoomErrorCategory {
  if (cancelled) return "cancelled";
  if (error && typeof error === "object") {
    const rec = error as {
      name?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      errorEnvelope?: { category?: unknown };
    };
    if (rec.name === "AbortError") return "cancelled";
    const envCat = rec.errorEnvelope?.category;
    if (envCat === "auth_expired") return "auth_expired";
    if (envCat === "quota_rate_limit" || envCat === "rate_limit") return "quota_rate_limit";
    if (envCat === "network") return "network";
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    if (status === 401 || status === 403) return "auth_expired";
    if (status === 429) return "quota_rate_limit";
    if (status === 400 || status === 409 || status === 422) return "invalid_params";
  }
  const raw =
    error instanceof Error
      ? [error.message, (error as { code?: unknown }).code, (error as { status?: unknown }).status]
          .filter(Boolean)
          .join(" ")
      : String(error ?? "");
  if (/\bcancel(?:led|ed)?\b|\babort(?:ed)?\b|已取消|已手动停掉/i.test(raw)) return "cancelled";
  if (/\b401\b|\b403\b|invalid_grant|unauthorized|needs_auth|登录|expired|认证失效/i.test(raw)) return "auth_expired";
  if (/\b429\b|rate[-_ ]?limit|quota|insufficient|额度|限流|exhausted/i.test(raw)) return "quota_rate_limit";
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|network|eai_again|网络|断连|连接超时/i.test(raw)) return "network";
  if (/\b400\b|\b422\b|disabled|停用|unsupported model|invalid_request|Unknown entry|invalid.?param|model.?not.?found|context.?length|参数|模型不可用|未采用/i.test(raw)) {
    return "invalid_params";
  }
  if (/\bmcp\b|\btool\b|sandbox|enoent|eacces|exit code|spawn|工具执行|工具报错/i.test(raw)) return "tool_error";
  return "unknown";
}

function extractTurnAssistantText(items: TranscriptItem[], startIndex: number): string {
  const parts: string[] = [];
  for (let i = Math.max(0, startIndex); i < items.length; i++) {
    const item = items[i];
    if (item && item.type === "assistant" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text);
    }
  }
  return parts.join("\n\n").trim();
}

function extractTurnSystemError(items: TranscriptItem[], startIndex: number): string | undefined {
  for (let i = items.length - 1; i >= Math.max(0, startIndex); i--) {
    const item = items[i];
    if (item && item.type === "system_error" && typeof item.message === "string" && item.message.trim()) {
      return item.message.trim();
    }
  }
  return undefined;
}

export class BotSubchannelService implements RoomSubchannelExecutor {
  private readonly subchannelMeta = new Map<string, SubchannelContextMeta>();
  private readonly settledWaiters = new Map<
    string,
    Set<(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => void>
  >();

  constructor(private readonly deps: BotSubchannelDeps) {}

  notifyThreadSettled(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled"): void {
    const waiters = this.settledWaiters.get(thread.threadId);
    if (!waiters || waiters.size === 0) return;
    for (const notify of [...waiters]) {
      notify(thread, outcome);
    }
  }

  private resolveProject(targetProjectId?: string | null, bot?: BotRecord): ProjectRecord {
    if (bot?.archived) {
      throw Object.assign(
        httpError(
          409,
          `讨论组成员助手「${bot.name}」所属项目已归档，已阻断执行，请先取消项目归档或更换成员`,
        ),
        { code: "room_bot_archived" },
      );
    }

    let botProj: ProjectRecord | undefined;
    const botProjectId = typeof bot?.projectId === "string" ? bot.projectId.trim() : "";
    if (botProjectId) {
      try {
        botProj = this.deps.db.project(botProjectId);
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          throw Object.assign(
            httpError(
              409,
              `讨论组成员助手绑定的项目（${botProjectId}）不存在或已删除，已阻断执行，请先更新助手绑定项目`,
            ),
            { code: "room_bot_project_unavailable" },
          );
        }
        throw error;
      }
      if (!botProj.isSystem && (isProjectRecordArchived(botProj) || this.deps.isProjectArchived?.(botProj.projectId))) {
        throw Object.assign(
          httpError(
            409,
            `讨论组成员助手绑定的项目「${botProj.name}」已归档，已阻断执行，请先取消归档或更换成员`,
          ),
          { code: "room_bot_project_archived" },
        );
      }
    }

    const explicitTarget = typeof targetProjectId === "string" ? targetProjectId.trim() : "";
    if (explicitTarget) {
      let proj: ProjectRecord;
      try {
        proj = this.deps.db.project(explicitTarget);
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          throw Object.assign(
            httpError(
              409,
              `讨论组绑定的项目（${explicitTarget}）不存在或已删除，已阻断执行，请先在讨论组设置中重新绑定有效项目`,
            ),
            { code: "room_target_project_unavailable" },
          );
        }
        throw error;
      }
      if (!proj.isSystem && (isProjectRecordArchived(proj) || this.deps.isProjectArchived?.(proj.projectId))) {
        throw Object.assign(
          httpError(
            409,
            `讨论组绑定的项目「${proj.name}」已归档，已阻断执行，请先取消归档或在讨论组设置中重新绑定有效项目`,
          ),
          { code: "room_target_project_archived" },
        );
      }
      return proj;
    }

    if (botProj) return botProj;

    return this.deps.ensureBotSystemProject(true);
  }

  private hydrate(thread: ThreadRecord): ThreadRecord {
    return this.deps.hydrateThread ? this.deps.hydrateThread(thread) : thread;
  }

  private resolveThreadAccount(thread: ThreadRecord | undefined, fallbackAccount?: string | null): string | null {
    const hydrated = thread ? this.hydrate(thread) : undefined;
    const fromRoute = (hydrated as { lastRouteAttribution?: { account?: string | null } } | undefined)
      ?.lastRouteAttribution?.account;
    if (typeof fromRoute === "string" && fromRoute.trim()) return fromRoute.trim();
    const fromRuntime = thread ? this.deps.getThreadRuntimeAccount?.(thread.threadId) : undefined;
    if (typeof fromRuntime === "string" && fromRuntime.trim()) return fromRuntime.trim();
    const fromOverride = thread ? this.deps.getAccountOverride?.(thread.threadId)?.account : undefined;
    if (typeof fromOverride === "string" && fromOverride.trim()) return fromOverride.trim();
    return typeof fallbackAccount === "string" && fallbackAccount.trim() ? fallbackAccount.trim() : null;
  }

  private configureSubchannelThread(
    threadId: string,
    effort: string | null | undefined,
  ): void {
    this.deps.setThreadPermission?.(threadId, "ask");
    if (effort !== undefined) {
      this.deps.setThreadEffort?.(threadId, effort);
    }
  }

  async ensureSubchannel(input: RoomSubchannelEnsureInput): Promise<RoomSubchannelEnsureResult> {
    if (input.member.botId) {
      this.deps.assertBotEnabled(input.member.botId);
    }
    const bot = input.member.botId ? this.deps.findBot(input.member.botId) : undefined;
    const project = this.resolveProject(input.targetProjectId, bot);
    const existing = input.existingThreadId ? this.deps.findThread(input.existingThreadId) : undefined;
    const expectedOriginId = `${input.roomId}:${input.member.memberId}`;
    const expectedBotId = input.member.botId ?? null;

    if (
      existing &&
      !existing.archived &&
      existing.status !== "load_error" &&
      existing.originKind === "room" &&
      existing.originId === expectedOriginId &&
      (existing.botId ?? null) === expectedBotId &&
      existing.entryId === input.member.entryId &&
      existing.projectId === project.projectId
    ) {
      const effectiveEffort = input.member.effort ?? bot?.effort;
      this.configureSubchannelThread(existing.threadId, effectiveEffort);
      if (
        input.member.modelId !== undefined &&
        (existing.modelId ?? null) !== (input.member.modelId ?? null) &&
        !this.deps.isThreadBusy(existing.threadId)
      ) {
        if (this.deps.updateThreadModel) {
          this.deps.updateThreadModel(existing.threadId, input.member.modelId ?? null, effectiveEffort);
        } else {
          const updated = this.deps.db.update(existing.threadId, { modelId: input.member.modelId ?? null });
          this.deps.bus.emit({ type: "thread-updated", thread: updated });
        }
      }
      if (input.member.accountOverride !== undefined) {
        const currentOverride = this.deps.getAccountOverride?.(existing.threadId)?.account ?? null;
        if ((input.member.accountOverride ?? null) !== currentOverride) {
          await this.switchAccount(existing.threadId, input.member.accountOverride ?? null);
        }
      }
      this.subchannelMeta.set(existing.threadId, {
        roomId: input.roomId,
        roomTitle: input.roomTitle,
        roomTopic: input.roomTopic,
        roomMemory: input.roomMemory,
        member: input.member,
      });
      const refreshed = this.deps.findThread(existing.threadId) ?? existing;
      return { thread: this.hydrate(refreshed), recreated: false };
    }

    const prior = existing?.originKind === "room" && existing.originId === expectedOriginId ? existing : undefined;
    // 同席位改绑仍须退役旧窗。跨项目只留链路，不注入另一项目的正文。
    const history = prior?.projectId === project.projectId ? prior : undefined;
    if (prior && !prior.archived) {
      try {
        await this.deps.archiveThread(prior.threadId);
      } catch (err) {
        console.warn(`[BotSubchannel] failed to archive incompatible subchannel ${prior.threadId}:`, err);
      }
    }

    const bootstrapContext = buildRoomSubchannelBootstrap({
      roomTitle: input.roomTitle,
      roomTopic: input.roomTopic,
      roomMemory: input.roomMemory,
      member: input.member,
      bot,
      recipeFile: bot ? this.deps.recipePath(bot.botId) : undefined,
      previousThreadId: prior?.threadId,
      recentTurns: history ? collectRecentTurns(history, this.deps.store, (id) => this.deps.findThread(id)) : [],
      handoffSummary: history ? this.latestSeatAnswer(history.threadId) : undefined,
    });
    const modelId = input.member.modelId ?? bot?.modelId ?? null;
    const title = `${input.roomTitle} · ${input.member.label}`;
    const created = this.deps.db.createThread(project.projectId, input.member.entryId, title, modelId, {
      originKind: "room",
      originId: expectedOriginId,
      botId: expectedBotId,
      bootstrapContext,
      ...(prior ? { previousThreadId: prior.threadId } : {}),
    });
    const effectiveEffort = input.member.effort ?? bot?.effort;
    this.configureSubchannelThread(created.threadId, effectiveEffort);
    this.deps.initializeThreadOpeningDocs?.(created.threadId);
    if (input.member.accountOverride) {
      await this.switchAccount(created.threadId, input.member.accountOverride);
    }
    this.subchannelMeta.set(created.threadId, {
      roomId: input.roomId,
      roomTitle: input.roomTitle,
      roomTopic: input.roomTopic,
      roomMemory: input.roomMemory,
      member: input.member,
    });
    const refreshed = this.deps.findThread(created.threadId) ?? created;
    return {
      thread: this.hydrate(refreshed),
      recreated: true,
      ...(prior ? { previousThreadId: prior.threadId } : {}),
    };
  }

  private latestSeatAnswer(id: string): string | undefined {
    const answer = this.deps.store.read(id).findLast((item) => item.type === "assistant" && item.text.trim());
    return answer?.type === "assistant" ? answer.text : undefined;
  }

  async executeTurn(input: RoomSubchannelTurnInput): Promise<RoomSubchannelTurnOutcome> {
    return this.deps.serialThread(input.threadId, async () => {
      const startedAt = Date.now();
      const initialThread = this.deps.findThread(input.threadId);
      if (!initialThread) {
        return {
          ok: false,
          content: "",
          account: input.accountOverride ?? input.ledger.account ?? null,
          latencyMs: Date.now() - startedAt,
          error: `讨论组子通道不存在 (${input.threadId})`,
          errorCategory: "invalid_params",
          threadId: input.threadId,
        };
      }
      try {
        const boundProject = this.deps.db.project(initialThread.projectId);
        if (
          !boundProject.isSystem &&
          (isProjectRecordArchived(boundProject) || this.deps.isProjectArchived?.(boundProject.projectId))
        ) {
          return {
            ok: false,
            content: "",
            account: this.resolveThreadAccount(initialThread, input.accountOverride ?? input.ledger.account),
            latencyMs: Date.now() - startedAt,
            error: `讨论组绑定的项目「${boundProject.name}」已归档，已阻断执行`,
            errorCategory: "invalid_params",
            threadId: input.threadId,
          };
        }
      } catch (err) {
        if ((err as { status?: number }).status === 404) {
          return {
            ok: false,
            content: "",
            account: this.resolveThreadAccount(initialThread, input.accountOverride ?? input.ledger.account),
            latencyMs: Date.now() - startedAt,
            error: `讨论组绑定的项目（${initialThread.projectId}）不存在或已删除，已阻断执行`,
            errorCategory: "invalid_params",
            threadId: input.threadId,
          };
        }
        throw err;
      }
      if (initialThread.botId) {
        try {
          this.deps.assertBotEnabled(initialThread.botId);
          const boundBot = this.deps.findBot(initialThread.botId);
          if (boundBot?.archived) {
            throw httpError(409, `讨论组成员助手「${boundBot.name}」所属项目已归档，已阻断执行`);
          }
          if (boundBot?.projectId) {
            const botProj = this.deps.db.project(boundBot.projectId);
            if (!botProj.isSystem && (isProjectRecordArchived(botProj) || this.deps.isProjectArchived?.(botProj.projectId))) {
              throw httpError(409, `讨论组成员助手绑定的项目「${botProj.name}」已归档，已阻断执行`);
            }
          }
        } catch (err) {
          return {
            ok: false,
            content: "",
            account: this.resolveThreadAccount(initialThread, input.accountOverride ?? input.ledger.account),
            latencyMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
            errorCategory: classifyRoomError(err),
            threadId: input.threadId,
          };
        }
      }
      {
        const effectiveEntryId = input.entryId ?? initialThread.entryId;
        const boundBot = initialThread.botId ? this.deps.findBot(initialThread.botId) : undefined;
        const effectiveModelId = input.modelId ?? initialThread.modelId ?? boundBot?.modelId ?? null;
        const entry = this.deps.getEntry(effectiveEntryId);
        try {
          if (entry && (effectiveModelId ?? entry.defaultModelId)) {
            assertEntryModelEnabled(
              entry,
              (effectiveModelId ?? entry.defaultModelId)!,
              buildThreadGuardOptions(this.deps, initialThread, input.effort),
            );
          } else if (effectiveModelId && isPureLaborCatalogModel(effectiveModelId, { dir: this.deps.dir })) {
            const sensitivity = evaluateThreadSensitivity(this.deps, initialThread);
            if (sensitivity.sensitive) {
              throw httpError(
                400,
                sensitivity.reason ?? "敏感项目默认禁用外部高危「纯苦力」公益站模型",
              );
            }
          }
        } catch (err) {
          return {
            ok: false,
            content: "",
            account: this.resolveThreadAccount(initialThread, input.accountOverride ?? input.ledger.account),
            latencyMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
            errorCategory: classifyRoomError(err),
            threadId: input.threadId,
          };
        }
      }
      if (input.signal?.aborted) {
        return {
          ok: false,
          content: "",
          account: this.resolveThreadAccount(initialThread, input.accountOverride ?? input.ledger.account),
          latencyMs: Date.now() - startedAt,
          error: ROOM_SEAT_STOPPED_MESSAGE,
          errorCategory: "cancelled",
          threadId: input.threadId,
        };
      }

      const preItems = this.deps.store.read(input.threadId);
      const startIndex = preItems.length;
      let accumulatedDelta = "";
      let abortedBySignal = false;

      let resolveSettle!: (res: { thread: ThreadRecord; outcome: "ok" | "error" | "cancelled" }) => void;
      const settledPromise = new Promise<{ thread: ThreadRecord; outcome: "ok" | "error" | "cancelled" }>((resolve) => {
        resolveSettle = resolve;
      });
      let settledDone = false;
      const finishSettle = (thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => {
        if (settledDone) return;
        settledDone = true;
        resolveSettle({ thread, outcome });
      };

      const waiterSet = this.settledWaiters.get(input.threadId) ?? new Set();
      waiterSet.add(finishSettle);
      this.settledWaiters.set(input.threadId, waiterSet);

      const unsubSettled = this.deps.subscribeThreadSettled?.((thread, outcome) => {
        if (thread.threadId === input.threadId) finishSettle(thread, outcome);
      });
      const unsubDelta = this.deps.subscribeAssistantDelta?.((ev) => {
        if (ev.threadId !== input.threadId || !ev.delta) return;
        accumulatedDelta += ev.delta;
        input.onDelta?.(ev.delta);
      });
      const onAbort = () => {
        abortedBySignal = true;
        void this.cancelTurn(input.threadId).catch((err) => {
          console.warn(`[BotSubchannel] cancel on abort failed for thread=${input.threadId}:`, err);
        });
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        input.signal?.removeEventListener("abort", onAbort);
        unsubDelta?.();
        unsubSettled?.();
        const set = this.settledWaiters.get(input.threadId);
        if (set) {
          set.delete(finishSettle);
          if (set.size === 0) this.settledWaiters.delete(input.threadId);
        }
      };

      try {
        if (this.deps.sendRoomTurn) {
          await this.deps.sendRoomTurn({
            thread: initialThread,
            requestId: randomUUID(),
            text: input.prompt,
            entryId: input.entryId,
            modelId: input.modelId,
            effort: input.effort,
            roomLedger: input.ledger,
          });
        } else if (this.deps.startFallbackTurn) {
          await this.deps.startFallbackTurn({
            thread: initialThread,
            text: input.prompt,
            effort: input.effort,
            creationSource: "room",
          });
        } else {
          throw httpError(500, "讨论组子通道执行器未配置消息投递通道");
        }
      } catch (err) {
        cleanup();
        return {
          ok: false,
          content: accumulatedDelta,
          account: this.resolveThreadAccount(
            this.deps.findThread(input.threadId) ?? initialThread,
            input.accountOverride ?? input.ledger.account,
          ),
          latencyMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
          errorCategory: abortedBySignal ? "cancelled" : classifyRoomError(err),
          threadId: input.threadId,
        };
      }

      const { thread: settledThread, outcome } = await settledPromise;
      cleanup();

      const postItems = this.deps.store.read(input.threadId);
      const transcriptText = extractTurnAssistantText(postItems, startIndex);
      const content = transcriptText || accumulatedDelta;
      const latestThread = this.deps.findThread(input.threadId) ?? settledThread;
      const account = this.resolveThreadAccount(latestThread, input.accountOverride ?? input.ledger.account);
      const latencyMs = Date.now() - startedAt;

      if (abortedBySignal || outcome === "cancelled") {
        return {
          ok: false,
          content,
          account,
          latencyMs,
          error: ROOM_SEAT_STOPPED_MESSAGE,
          errorCategory: "cancelled",
          threadId: input.threadId,
        };
      }
      if (outcome === "error") {
        const errMsg =
          latestThread.errorMessage?.trim() ||
          latestThread.loadErrorMessage?.trim() ||
          extractTurnSystemError(postItems, startIndex) ||
          "讨论组席位执行异常";
        return {
          ok: false,
          content,
          account,
          latencyMs,
          error: errMsg,
          errorCategory: classifyRoomError(errMsg),
          threadId: input.threadId,
        };
      }

      let rolledOverToThreadId: string | null = null;
      try {
        rolledOverToThreadId = await this.maybeMaintainSubchannel(latestThread);
      } catch (err) {
        console.warn(`[BotSubchannel] post-turn maintenance skipped for thread=${input.threadId}:`, err);
      }

      return {
        ok: true,
        content,
        account,
        latencyMs,
        threadId: input.threadId,
        ...(rolledOverToThreadId ? { rolledOverToThreadId } : {}),
      };
    });
  }

  private async maybeMaintainSubchannel(thread: ThreadRecord): Promise<string | null> {
    if (thread.originKind !== "room" || thread.archived || this.deps.isThreadBusy(thread.threadId)) {
      return null;
    }
    const bot = thread.botId ? this.deps.findBot(thread.botId) : undefined;
    if (bot?.archived || (bot?.projectId && this.deps.isProjectArchived?.(bot.projectId)) || this.deps.isProjectArchived?.(thread.projectId)) {
      return null;
    }
    const { used, size } = measureThreadUsage(this.deps.store, this.deps.getEntry, thread, bot);
    if (size <= 0 || used / size < (bot?.compactTriggerRatio ?? readBotMaintenanceConfig(this.deps.dir).compactTriggerRatio)) return null;

    const entry = this.deps.getEntry(thread.entryId);
    const canAutomate = Boolean(entry && automationAllowed(entry, this.deps.dir));
    const canCompact =
      canAutomate &&
      (entry?.capabilities.nativeCompact === true ||
        this.deps.hasRuntimeCompactCommand?.(thread.threadId) === true);

    if (!canCompact) return null;
    try {
      const compacted = await this.deps.runNativeCompact(thread.threadId);
      if (!stillHighAfterCompact(compacted, compacted.usageSize || size, this.deps.dir)) return null;
    } catch (err) {
      console.warn("[BotSubchannel] 原生压缩失败，保留当前席位", err);
      return null;
    }

    const meta = this.subchannelMeta.get(thread.threadId);
    if (!meta) return null;

    let handoffSummary: string | null = null;
    if (canAutomate && this.deps.summarizeHandoff) {
      try {
        handoffSummary = (await this.deps.summarizeHandoff(thread.threadId, HANDOFF_PROMPT))?.trim() || null;
      } catch (err) {
        console.warn(`[BotSubchannel] summarizeHandoff failed for thread=${thread.threadId}:`, err);
      }
    }
    const recentTurns = collectRecentTurns(thread, this.deps.store, (id) => this.deps.findThread(id));
    await this.deps.archiveThread(thread.threadId);
    const bootstrapContext = buildRoomSubchannelBootstrap({
      roomTitle: meta.roomTitle,
      roomTopic: meta.roomTopic,
      roomMemory: meta.roomMemory,
      member: meta.member,
      bot,
      recipeFile: bot ? this.deps.recipePath(bot.botId) : undefined,
      previousThreadId: thread.threadId,
      handoffSummary,
      recentTurns,
    });
    const nextThread = this.deps.db.createThread(
      thread.projectId,
      thread.entryId,
      thread.title,
      thread.modelId ?? null,
      {
        originKind: "room",
        originId: thread.originId,
        botId: thread.botId ?? null,
        bootstrapContext,
        previousThreadId: thread.threadId,
      },
    );
    const effectiveEffort = meta.member.effort ?? bot?.effort;
    this.configureSubchannelThread(nextThread.threadId, effectiveEffort);
    this.deps.initializeThreadOpeningDocs?.(nextThread.threadId);
    const inheritedOverride =
      this.deps.getAccountOverride?.(thread.threadId)?.account ?? meta.member.accountOverride ?? null;
    if (inheritedOverride) {
      await this.switchAccount(nextThread.threadId, inheritedOverride);
    }
    this.subchannelMeta.set(nextThread.threadId, meta);
    return nextThread.threadId;
  }

  async cancelTurn(threadId: string): Promise<void> {
    if (this.deps.cancelThread) {
      await this.deps.cancelThread(threadId);
    }
  }

  async switchAccount(threadId: string, account: string | null): Promise<{ account: string | null }> {
    const normalized = typeof account === "string" ? account.trim() : "";
    if (!normalized) {
      this.deps.setAccountOverride?.(threadId, null);
      return { account: null };
    }
    if (this.deps.switchThreadAccount) {
      return this.deps.switchThreadAccount(threadId, normalized);
    }
    this.deps.setAccountOverride?.(threadId, normalized);
    return { account: normalized };
  }
}
