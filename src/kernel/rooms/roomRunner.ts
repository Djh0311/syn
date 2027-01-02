import { classifyRoomError } from "../bots/botSubchannel";
import { assertRoomRoundNotArchived, resolveRunnableRoomParticipants } from "./roomArchiveGuard";
import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Entry } from "../acpEntries";
import type { ManagedModelResolver } from "../agent/types";
import { httpError } from "../db";
import type { EventBus } from "../eventBus";
import {
  ApproveRoomConclusionRequestSchema,
  BlindRoundRequestSchema,
  JudgeRoundRequestSchema,
  MentionRoundRequestSchema,
  RetryRoomRequestSchema,
  ROOM_CANCELLED_MESSAGE,
  ROOM_MENTION_CONTEXT_BUDGET_CHARS,
  ROOM_SEAT_STOPPED_MESSAGE,
  ROOM_STEWARD_MEMBER_ID,
  StopRoomSeatRequestSchema,
  SummarizeRoomRoundRequestSchema,
  SwitchRoomMemberAccountRequestSchema,
  type ActiveRoomMemberStream,
  type ActiveRoomStreamingKind,
  type ApproveRoomConclusionRequest,
  type BlindRoundRequest,
  type DiscussionRoom,
  type JudgeRoundRequest,
  type MentionRoundRequest,
  type RetryRoomRequest,
  type RoomErrorCategory,
  type RoomLedgerTag,
  type RoomMember,
  type RoomMessage,
  type RoomMode,
  type RoomRoundResponse,
  type RoomStreamWsEvent,
  type RoomUpdatedWsEvent,
  type StopRoomSeatRequest,
  type SummarizeRoomRoundRequest,
  type SwitchRoomMemberAccountRequest,
} from "../../shared/contracts/rooms";
import { buildQuotedDiscussionPrompt } from "./roomQuoteBuilder";
import {
  attachAttendanceAndSummaryHash,
  buildSeatHistory, serializeRoomTask, buildJudgePrompt, buildLightweightHistoryContext, buildSeatPromptText,
  buildUnrevealedBlindStreams, findReadyToRevealBlindRoundIds, getRoundTargetMemberIds,
  hasUnresolvedStagedBlindSeats, resolveAutoApprovalTargetRound, resolveRoundRetryTargets, summarizeRoundAttendance,
} from "./roomRoundHelpers";
export { buildLightweightHistoryContext };
import {
  createInitialRoomRoundState,
  isRoomRoundTerminal,
  stepRoomRoundState,
  type RoomRoundEvent,
  type RoomRoundOutcome,
  type RoomRoundState,
} from "./roomRoundStateMachine";
import { createRoomService, type RoomService } from "./roomService";
import {
  buildStewardReferencedContext,
  buildStewardSynthesisPrompt,
  computeRoomSummaryHash,
  detectBossApprovalIntent,
  executeRoomApproval,
  findLatestSummarizableRoundId,
  isStewardEnabled,
  parseStewardStructuredSummary,
  resolveStewardHostMember,
  parseStewardMention,
  resolveMentionTargets,
  STEWARD_MEMBER_ID,
  sweepIdleRoomMemories,
} from "./roomSteward";
import { toSummary, type RoomMetaFile, type RoomStore } from "./roomStore";
import type {
  RoomBotMemoryWriter,
  RoomSubchannelExecutor,
  RoomSubchannelTurnOutcome,
} from "./roomSubchannelTypes";

const STREAM_BATCH_MS = 24;
const MAX_STREAM_BUFFER_CHARS = 240_000;

export interface RoomRunnerDeps {
  service?: RoomService;
  /** @deprecated Legacy test compatibility only; production callers must pass `service`. */
  store?: RoomStore;
  dir: string;
  subchannels?: RoomSubchannelExecutor;
  botMemory?: RoomBotMemoryWriter;
  getEntry?: (entryId: string) => Entry | undefined;
  db?: import("../db").IndexDb; findBot?: (botId: string) => import("../../shared/protocol").BotRecord | undefined;
  checkBotExecution?: (botId: string) => void;
  emitEvent?: (event: RoomUpdatedWsEvent | RoomStreamWsEvent) => void;
  resolveManagedModel?: ManagedModelResolver;
  signal?: AbortSignal;
  machineId?: string;
}

interface InternalRoomStreamState {
  attemptId: string;
  roomId: string;
  roundId: string;
  member: RoomMember;
  kind: ActiveRoomStreamingKind;
  content: string;
  pendingDelta: string;
  masked: boolean;
  seq: number;
  startedAt: string;
  timer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface ActiveSeatController {
  roomId: string;
  roundId: string;
  memberId: string;
  kind: ActiveRoomStreamingKind;
  controller: AbortController;
  subThreadId?: string;
  stoppedBySeat: boolean;
  cancelledByRound: boolean;
}

interface RoundDispatchTracker {
  roomId: string;
  roundId: string;
  mode: RoomMode;
  targetMemberIds: string[];
  remainingSeats: Set<string>;
  revealClaimed: boolean;
  stewardTriggered: boolean;
  partialStewardDone: boolean;
}

export { resolveMentionTargets } from "./roomSteward";

export class RoomRunner {
  private readonly roomService: RoomService;
  private readonly subchannels: RoomSubchannelExecutor;
  private readonly roundStates = new Map<string, RoomRoundState>();
  private readonly latestRoundIdByRoom = new Map<string, string>();
  private readonly activeStreamsByRoom = new Map<string, Map<string, InternalRoomStreamState>>();
  private readonly memberQueues = new Map<string, Promise<void>>();
  private readonly stewardQueues = new Map<string, Promise<void>>();
  private readonly roundCompletionQueues = new Map<string, Promise<void>>();
  private readonly activeSeats = new Map<string, ActiveSeatController>();
  private readonly roundTrackers = new Map<string, RoundDispatchTracker>();
  private readonly machineId: string;

  constructor(private readonly deps: RoomRunnerDeps) {
    if (deps.service) {
      this.roomService = deps.service;
    } else if (deps.store) {
      const bus = { emit: (event: RoomUpdatedWsEvent | RoomStreamWsEvent) => deps.emitEvent?.(event) } as unknown as EventBus;
      this.roomService = createRoomService({ dir: deps.dir, bus, store: deps.store });
    } else {
      throw new Error("RoomRunner requires service");
    }

    if (deps.subchannels) {
      this.subchannels = deps.subchannels;
    } else {
      const unconfigured = async (): Promise<never> => { throw httpError(500, "讨论组子频道执行器未配置"); };
      this.subchannels = { ensureSubchannel: unconfigured, executeTurn: unconfigured, cancelTurn: unconfigured, switchAccount: unconfigured };
    }
    this.machineId = deps.machineId?.trim() || os.hostname() || "local";
  }

  getRoundState(roomId: string, roundId?: string): RoomRoundState {
    const targetRoundId = roundId ?? this.latestRoundIdByRoom.get(roomId);
    if (!targetRoundId) return createInitialRoomRoundState(roomId);
    return this.roundStates.get(this.trackerKey(roomId, targetRoundId)) ?? createInitialRoomRoundState(roomId);
  }

  hasActiveWork(): boolean { return this.activeSeats.size > 0; }

  async withRoomLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    return this.roomService.withRoomWriteLock(roomId, fn);
  }

  async reconcileUnrevealedBlindRounds(roomId: string): Promise<string[]> {
    let healedIds: string[] = [];
    let meta: RoomMetaFile;
    let room: DiscussionRoom;
    try {
      healedIds = await this.roomService.healStaleRevealMeta(roomId);
      meta = this.roomService.getRoomMeta(roomId);
      if (meta.unrevealedRoundIds.length === 0) return healedIds;
      room = this.roomService.getRoom(roomId);
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn(`[RoomRunner] reconcileUnrevealedBlindRounds read failed for room=${roomId}:`, err);
      }
      return healedIds;
    }
    const candidates = findReadyToRevealBlindRoundIds({
      room,
      meta,
      activeSeatIdsByRound: (roundId) => this.collectActiveSeatIdsForRound(roomId, roundId, "blind_answer"),
    });
    const revealedIds: string[] = [];
    for (const roundId of candidates) {
      const revealed = await this.withRoundCompletionLock(roomId, roundId, async () => {
        const tracker = this.roundTrackers.get(this.trackerKey(roomId, roundId));
        if (tracker && (tracker.revealClaimed || tracker.remainingSeats.size > 0)) return false;
        const freshMeta = this.roomService.getRoomMeta(roomId);
        if (!freshMeta.unrevealedRoundIds.includes(roundId)) return false;
        const freshRoom = this.roomService.getRoom(roomId);
        const stillReady = findReadyToRevealBlindRoundIds({
          room: freshRoom,
          meta: freshMeta,
          activeSeatIdsByRound: (rid) => this.collectActiveSeatIdsForRound(roomId, rid, "blind_answer"),
        });
        if (!stillReady.includes(roundId)) return false;
        if (tracker) tracker.revealClaimed = true;
        await this.roomService.revealBlindRound(roomId, roundId);
        return true;
      });
      if (revealed) revealedIds.push(roundId);
    }
    return [...new Set([...healedIds, ...revealedIds])];
  }

  getActiveStreams(roomId: string): ActiveRoomMemberStream[] {
    const map = this.activeStreamsByRoom.get(roomId);
    const out: ActiveRoomMemberStream[] = [];
    const seen = new Set<string>();
    if (map?.size) {
      for (const s of map.values()) {
        if (s.closed) continue;
        seen.add(`${s.roundId}::${s.member.memberId}`);
        out.push({
          roundId: s.roundId, memberId: s.member.memberId, memberLabel: s.member.label, kind: s.kind, attemptId: s.attemptId,
          entryId: s.member.entryId, ...(s.member.modelId ? { modelId: s.member.modelId } : {}), ...(s.member.effort ? { effort: s.member.effort } : {}),
          account: s.member.accountOverride ?? s.member.lastAccount ?? null, phase: s.seq > 0 ? "delta" : "started",
          content: s.masked ? "" : s.content, ...(s.masked ? { masked: true } : {}), seq: s.seq, startedAt: s.startedAt,
        });
      }
    }
    try {
      const meta = this.roomService.getRoomMeta(roomId);
      if (meta.unrevealedRoundIds.length > 0) {
        const room = this.roomService.getRoom(roomId);
        const readyIds = findReadyToRevealBlindRoundIds({
          room,
          meta,
          activeSeatIdsByRound: (roundId) => this.collectActiveSeatIdsForRound(roomId, roundId, "blind_answer"),
        });
        if (readyIds.length > 0) {
          void this.reconcileUnrevealedBlindRounds(roomId).catch((err) => {
            console.warn(`[RoomRunner] getActiveStreams auto-reveal failed for room=${roomId}:`, err);
          });
        }
        out.push(...buildUnrevealedBlindStreams({ room, meta, seenKeys: seen }));
      }
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn(`[RoomRunner] getActiveStreams staged lookup failed for room=${roomId}:`, err);
      }
    }
    return out;
  }

  private collectActiveSeatIdsForRound(
    roomId: string,
    roundId: string,
    kind: "blind_answer" | "mention_reply",
    excludeMemberId?: string,
  ): Set<string> {
    const ids = new Set<string>();
    for (const seat of this.activeSeats.values()) {
      if (seat.roomId === roomId && seat.roundId === roundId && seat.kind === kind && seat.memberId !== excludeMemberId) {
        ids.add(seat.memberId);
      }
    }
    const roomStreams = this.activeStreamsByRoom.get(roomId);
    if (roomStreams) {
      for (const stream of roomStreams.values()) {
        if (!stream.closed && stream.roundId === roundId && stream.kind === kind && stream.member.memberId !== excludeMemberId) {
          ids.add(stream.member.memberId);
        }
      }
    }
    return ids;
  }

  private seatKey(roomId: string, roundId: string, memberId: string): string { return `${roomId}::${roundId}::${memberId}`; }
  private trackerKey(roomId: string, roundId: string): string { return `${roomId}::${roundId}`; }

  private enqueueMemberTurn<T>(roomId: string, memberId: string, fn: () => Promise<T>) {
    return serializeRoomTask(this.memberQueues, JSON.stringify([roomId, memberId]), fn);
  }

  private transitionRound(roomId: string, event: RoomRoundEvent) {
    const roundId = event.roundId ?? this.latestRoundIdByRoom.get(roomId);
    if (!roundId) return stepRoomRoundState(createInitialRoomRoundState(roomId), event);
    const stateKey = this.trackerKey(roomId, roundId);
    const current = this.roundStates.get(stateKey);
    const base = !current || ((event.type === "START_STREAM" || event.type === "START_JUDGE") && isRoomRoundTerminal(current))
      ? createInitialRoomRoundState(roomId)
      : current;
    const step = stepRoomRoundState(base, event);
    this.roundStates.set(stateKey, step.state);
    if (event.type === "START_STREAM" || event.type === "START_JUDGE" || !this.latestRoundIdByRoom.has(roomId)) {
      this.latestRoundIdByRoom.set(roomId, roundId);
    }
    if (this.roundStates.size > 256) {
      for (const [k, st] of this.roundStates) {
        if (k !== stateKey && isRoomRoundTerminal(st)) {
          this.roundStates.delete(k);
          if (this.roundStates.size <= 256) break;
        }
      }
    }
    return step;
  }

  private settleRoundOnce(room: DiscussionRoom, roundId: string, outcome: RoomRoundOutcome, error?: string): boolean {
    const step = this.transitionRound(room.roomId, { type: "SETTLE", roundId, outcome, ...(error ? { error } : {}) });
    if (!step.transitioned) return false;
    this.deps.emitEvent?.({ type: "room-updated", roomId: room.roomId, action: "round-settled", summary: toSummary(room), roundId });
    return true;
  }

  private emitStreamEvent(s: InternalRoomStreamState, extra: Partial<RoomStreamWsEvent>): void {
    this.deps.emitEvent?.({
      type: "room-stream",
      roomId: s.roomId, roundId: s.roundId, memberId: s.member.memberId, memberLabel: s.member.label,
      kind: s.kind, attemptId: s.attemptId, entryId: s.member.entryId,
      ...(s.member.modelId ? { modelId: s.member.modelId } : {}), ...(s.member.effort ? { effort: s.member.effort } : {}),
      account: s.member.accountOverride ?? s.member.lastAccount ?? null,
      seq: s.seq, phase: "started",
      ...extra,
    });
  }

  private registerRoundStreams(roomId: string, roundId: string, kind: ActiveRoomStreamingKind, members: readonly RoomMember[], masked: boolean) {
    let roomMap = this.activeStreamsByRoom.get(roomId);
    if (!roomMap) { roomMap = new Map(); this.activeStreamsByRoom.set(roomId, roomMap); }
    if (members.some(member => roomMap.has(`${roundId}::${member.memberId}`))) {
      throw httpError(409, "本轮该席位仍在作答");
    }
    const created = new Map<string, InternalRoomStreamState>();
    const startedAt = new Date().toISOString();
    for (const member of members) {
      const state: InternalRoomStreamState = {
        attemptId: randomUUID(), roomId, roundId, member, kind, content: "", pendingDelta: "", masked, seq: 0, startedAt, closed: false,
      };
      roomMap.set(`${roundId}::${member.memberId}`, state);
      created.set(member.memberId, state);
    }
    return created;
  }

  private pushStreamChunk(stream: InternalRoomStreamState, chunk: string): void {
    if (stream.closed || !chunk) return;
    const remaining = MAX_STREAM_BUFFER_CHARS - (stream.content.length + stream.pendingDelta.length);
    if (remaining <= 0) return;
    stream.pendingDelta += chunk.slice(0, remaining);
    if (!stream.timer) stream.timer = setTimeout(() => this.flushStreamDelta(stream), STREAM_BATCH_MS);
  }

  private flushStreamDelta(stream: InternalRoomStreamState): void {
    if (stream.timer) { clearTimeout(stream.timer); stream.timer = undefined; }
    if (stream.closed || !stream.pendingDelta) return;
    const delta = stream.pendingDelta;
    stream.pendingDelta = "";
    stream.content += delta;
    stream.seq += 1;
    this.emitStreamEvent(stream, { phase: "delta", delta: stream.masked ? "" : delta, ...(stream.masked ? { masked: true } : {}) });
  }

  private removeStreamState(stream: InternalRoomStreamState): void {
    if (stream.timer) { clearTimeout(stream.timer); stream.timer = undefined; }
    stream.closed = true;
    const roomMap = this.activeStreamsByRoom.get(stream.roomId);
    if (roomMap) {
      roomMap.delete(`${stream.roundId}::${stream.member.memberId}`);
      if (!roomMap.size) this.activeStreamsByRoom.delete(stream.roomId);
    }
  }

  private emitRoundStarted(room: DiscussionRoom, roundId: string, streams: Map<string, InternalRoomStreamState>): void {
    this.deps.emitEvent?.({ type: "room-updated", roomId: room.roomId, action: "round-started", summary: toSummary(room), roundId });
    for (const s of streams.values()) this.emitStreamEvent(s, { phase: "started", ...(s.masked ? { masked: true } : {}) });
  }

  async stopSeat(roomId: string, rawInput: StopRoomSeatRequest) {
    const input = StopRoomSeatRequestSchema.parse(rawInput);
    const seat = this.activeSeats.get(this.seatKey(roomId, input.roundId, input.memberId));
    if (!seat) throw httpError(409, "该席位当前未在作答中");
    seat.stoppedBySeat = true;
    seat.controller.abort();
    if (seat.subThreadId) {
      await this.subchannels.cancelTurn(seat.subThreadId).catch((err) => console.warn("[RoomRunner] stopSeat cancelTurn failed:", err));
    }
    const room = this.roomService.getRoom(roomId);
    this.deps.emitEvent?.({ type: "room-updated", roomId, action: "seat-stopped", summary: toSummary(room), roundId: input.roundId });
    return { ok: true as const, roomId, roundId: input.roundId, memberId: input.memberId, stopped: true, room };
  }

  cancelRound(roomId: string, roundId: string): { ok: true } {
    const matching = [...this.activeSeats.values()].filter((s) => s.roomId === roomId && s.roundId === roundId);
    if (!matching.length) throw httpError(409, "该轮已结束");
    for (const seat of matching) {
      seat.cancelledByRound = true;
      seat.controller.abort();
      if (seat.subThreadId) void this.subchannels.cancelTurn(seat.subThreadId).catch((err) => console.warn("[RoomRunner] cancelRound failed:", err));
    }
    return { ok: true };
  }

  private collectStagedMessageIds(meta: RoomMetaFile): Set<string> {
    const ids = new Set<string>();
    for (const msgs of Object.values(meta.stagedBlindAnswers ?? {})) for (const m of msgs) ids.add(m.messageId);
    return ids;
  }

  private buildIncrementalPromptForSeat(p: {
    room: DiscussionRoom; meta: RoomMetaFile; member: RoomMember; mode: RoomMode; roundId: string;
    userPrompt: string; userMsgSeq?: number; effectiveLastSeenSeq: number;
    quotedMessageIds?: readonly string[]; quotedRoundId?: string; maxSeqLimit?: number;
  }) {
    const unrevealedSet = new Set(p.meta.unrevealedRoundIds ?? []);
    const stagedBlockedIds = this.collectStagedMessageIds(p.meta);
    const eligibleMsgs = p.room.messages.filter((m) => {
      if (p.maxSeqLimit !== undefined && (m.seq ?? 0) > p.maxSeqLimit) return false;
      if (m.roundId === p.roundId || stagedBlockedIds.has(m.messageId)) return false;
      if (unrevealedSet.has(m.roundId) && m.kind !== "user") return false;
      return true;
    });
    const quoted = buildQuotedDiscussionPrompt({
      room: { ...p.room, messages: eligibleMsgs, unrevealedRoundIds: p.meta.unrevealedRoundIds },
      userPrompt: p.userPrompt, quotedMessageIds: p.quotedMessageIds, quotedRoundId: p.quotedRoundId, blockedMessageIds: stagedBlockedIds,
    });
    const deltaMsgs = eligibleMsgs.filter((m) => (m.seq ?? 0) > p.effectiveLastSeenSeq);
    const historyContext = p.effectiveLastSeenSeq > 0
      ? buildLightweightHistoryContext(deltaMsgs, ROOM_MENTION_CONTEXT_BUDGET_CHARS)
      : buildSeatHistory(deltaMsgs);
    const prompt = buildSeatPromptText({
      room: p.room, member: p.member, mode: p.mode, historyContext, isIncremental: p.effectiveLastSeenSeq > 0,
      userPromptOrQuoted: quoted.promptText, hasQuotes: quoted.hasQuotes,
    });
    let maxSeqIncluded = Math.max(p.effectiveLastSeenSeq, p.userMsgSeq ?? 0);
    for (const m of deltaMsgs) if ((m.seq ?? 0) > maxSeqIncluded) maxSeqIncluded = m.seq ?? 0;
    return { prompt, maxSeqIncluded };
  }

  private async runSeatSubchannelTurn(p: {
    roomId: string; roundId: string; mode: RoomMode; kind: ActiveRoomStreamingKind; member: RoomMember;
    stewardHostId?: string; stream: InternalRoomStreamState; fallbackError: string; messageId: string; retryRelation: string;
    maxSeqLimit?: number; fixedPrompt?: string; userPrompt: string; userMsgSeq?: number;
    quotedMessageIds?: readonly string[]; quotedRoundId?: string;
  }): Promise<RoomMessage> {
    const controller = new AbortController();
    const sKey = this.seatKey(p.roomId, p.roundId, p.member.memberId);
    const seatCtrl: ActiveSeatController = {
      roomId: p.roomId, roundId: p.roundId, memberId: p.member.memberId, kind: p.kind, controller, stoppedBySeat: false, cancelledByRound: false,
    };
    this.activeSeats.set(sKey, seatCtrl);
    const signal = this.deps.signal ? AbortSignal.any([controller.signal, this.deps.signal]) : controller.signal;
    const startedAt = Date.now();
    let outcome: RoomSubchannelTurnOutcome | undefined;
    let thrownError: string | undefined;
    let effectiveMember: RoomMember = p.member;

    try {
      const requireMember = () => {
        const current = this.roomService.getRoom(p.roomId);
        if (p.member.memberId === STEWARD_MEMBER_ID) return resolveStewardHostMember(current, p.stewardHostId);
        const member = current.members.find(m => m.memberId === p.member.memberId);
        if (!member || member.enabled === false) throw httpError(409, "席位不存在或已停用");
        return member;
      };
      requireMember();
      await this.enqueueMemberTurn(p.roomId, p.member.memberId, async () => {
        if (signal.aborted) return;
        const room = this.roomService.getRoom(p.roomId);
        const liveMember = requireMember();
        effectiveMember = liveMember;
        if (liveMember.botId) this.deps.checkBotExecution?.(liveMember.botId);
        const meta = this.roomService.getRoomMeta(p.roomId);
        const binding = meta.subchannels?.[liveMember.memberId];
        const roomMemory = this.roomService.getRoomMemory(p.roomId) ?? undefined;
        const ensured = await this.subchannels.ensureSubchannel({
          roomId: p.roomId, roomTitle: room.title, roomTopic: room.topic, roomMemory,
          member: liveMember, existingThreadId: binding?.activeThreadId ?? null, targetProjectId: room.targetProjectId ?? null,
        });
        seatCtrl.subThreadId = ensured.thread.threadId;
        if (signal.aborted) return;

        const freshSeat = ensured.recreated || binding?.activeThreadId !== ensured.thread.threadId;
        const effectiveLastSeenSeq = freshSeat ? 0 : binding.lastSeenSeq;
        let promptText = p.fixedPrompt;
        let maxSeqIncluded = Math.max(effectiveLastSeenSeq, p.userMsgSeq ?? 0);
        if (promptText === undefined) {
          const built = this.buildIncrementalPromptForSeat({
            room, meta, member: liveMember, mode: p.mode, roundId: p.roundId, userPrompt: p.userPrompt,
            userMsgSeq: p.userMsgSeq, effectiveLastSeenSeq, quotedMessageIds: p.quotedMessageIds, quotedRoundId: p.quotedRoundId, maxSeqLimit: p.maxSeqLimit,
          });
          promptText = built.prompt;
          maxSeqIncluded = built.maxSeqIncluded;
        }

        if (p.fixedPrompt && freshSeat && p.kind === "judge_summary") {
          const history = buildSeatHistory(room.messages.filter(m =>
            m.roundId !== p.roundId && !meta.unrevealedRoundIds.includes(m.roundId)));
          if (history) promptText = history + "\n\n" + promptText;
        }

        const ledger: RoomLedgerTag = {
          roomId: p.roomId, roundId: p.roundId, memberId: liveMember.memberId,
          account: liveMember.accountOverride ?? liveMember.lastAccount ?? null, machine: this.machineId, retryRelation: p.retryRelation,
        };
        requireMember();
        outcome = await this.subchannels.executeTurn({
          threadId: ensured.thread.threadId, prompt: promptText, entryId: liveMember.entryId,
          modelId: liveMember.modelId ?? null, effort: liveMember.effort ?? null, accountOverride: liveMember.accountOverride ?? null,
          ledger, signal, onDelta: (delta) => { if (!signal.aborted) this.pushStreamChunk(p.stream, delta); },
        });
        const nextThreadId = outcome.rolledOverToThreadId ?? outcome.threadId;
        const previousThreadId = ensured.previousThreadId ?? (outcome.rolledOverToThreadId ? outcome.threadId : binding?.previousThreadId ?? null);
        const seenSeq = outcome.ok && outcome.content.trim() && !signal.aborted ? maxSeqIncluded : effectiveLastSeenSeq;
        try {
          await this.roomService.upsertSubchannelBinding(p.roomId, {
            memberId: liveMember.memberId, botId: liveMember.botId ?? null, entryId: liveMember.entryId,
            modelId: liveMember.modelId ?? null, effort: liveMember.effort ?? null, accountOverride: liveMember.accountOverride ?? null,
            activeThreadId: nextThreadId, previousThreadId, lastSeenSeq: outcome.rolledOverToThreadId ? 0 : seenSeq,
            updatedAt: new Date().toISOString(),
          });
          if (liveMember.memberId !== STEWARD_MEMBER_ID && outcome.account !== undefined) {
            await this.roomService.updateMemberAccountState(p.roomId, liveMember.memberId, { lastAccount: outcome.account });
          }
        } catch (error) {
          // A metadata failure must not replace a completed answer with an error.
          console.warn("[RoomRunner] seat metadata update failed:", error);
        }
      });
    } catch (err) {
      thrownError = err instanceof Error ? err.message : String(err);
    } finally {
      this.activeSeats.delete(sKey);
    }

    this.flushStreamDelta(p.stream);
    const latencyMs = outcome?.latencyMs ?? Math.max(0, Date.now() - startedAt);
    const account = outcome?.account ?? effectiveMember.accountOverride ?? effectiveMember.lastAccount ?? null;
    let ok = Boolean(outcome?.ok && outcome.content.trim());
    let errorMsg: string | undefined;
    let errorCategory: RoomErrorCategory | undefined;

    if (seatCtrl.stoppedBySeat) {
      ok = false; errorMsg = ROOM_SEAT_STOPPED_MESSAGE; errorCategory = "cancelled";
    } else if (seatCtrl.cancelledByRound || this.deps.signal?.aborted) {
      ok = false; errorMsg = ROOM_CANCELLED_MESSAGE; errorCategory = "cancelled";
    } else if (thrownError) {
      ok = false; errorMsg = thrownError; errorCategory = classifyRoomError(thrownError);
    } else if (!outcome) {
      ok = false; errorMsg = p.fallbackError; errorCategory = "unknown";
    } else if (!ok) {
      errorMsg = outcome.error || (!outcome.content.trim() ? "成员未返回有效回答" : p.fallbackError);
      errorCategory = outcome.errorCategory ?? classifyRoomError(errorMsg);
    }

    const snapshotBotId =
      p.kind === "blind_answer" || p.kind === "mention_reply"
        ? (effectiveMember.botId?.trim() || null)
        : undefined;
    return {
      messageId: p.messageId, kind: p.kind, roundId: p.roundId, mode: p.mode,
      content: ok ? outcome!.content : errorMsg || p.fallbackError,
      memberId: p.member.memberId, memberLabel: p.member.label, entryId: p.member.entryId,
      ...(snapshotBotId ? { botId: snapshotBotId } : {}),
      ...(snapshotBotId !== undefined ? { memberBotId: snapshotBotId } : {}),
      ...(p.member.modelId ? { modelId: p.member.modelId } : {}), ...(p.member.effort ? { effort: p.member.effort } : {}),
      account, ...(p.kind === "mention_reply" ? { targetMemberIds: [p.member.memberId] } : {}),
      status: ok ? "ok" : "error", ...(ok ? {} : { error: errorMsg || p.fallbackError, errorCategory }),
      latencyMs, ledger: { roomId: p.roomId, roundId: p.roundId, memberId: p.member.memberId, account, machine: this.machineId, retryRelation: p.retryRelation },
      createdAt: new Date().toISOString(),
    };
  }

  private enqueueStewardSynthesis<T>(roomId: string, roundId: string, fn: () => Promise<T>) {
    return serializeRoomTask(this.stewardQueues, this.trackerKey(roomId, roundId), fn);
  }

  private withRoundCompletionLock<T>(roomId: string, roundId: string, fn: () => Promise<T>) {
    return serializeRoomTask(this.roundCompletionQueues, this.trackerKey(roomId, roundId), fn);
  }

  private async handleSeatCompletion(p: {
    roomId: string; roundId: string; mode: RoomMode; member: RoomMember;
    stream: InternalRoomStreamState; replyMsg: RoomMessage; isInPlaceRetry: boolean; tracker: RoundDispatchTracker;
  }): Promise<RoomMessage> {
    const { finalPersistedMsg, isLateArrival } = await this.withRoundCompletionLock(
      p.roomId,
      p.roundId,
      async () => {
        const meta = this.roomService.getRoomMeta(p.roomId);
        const isCurrentlyUnrevealed = p.mode === "blind" && meta.unrevealedRoundIds.includes(p.roundId);
        let persisted = p.replyMsg;
        let revealNow = false;
        let lateArrival = false;

        p.tracker.remainingSeats.delete(p.member.memberId);
        this.transitionRound(p.roomId, {
          type: p.replyMsg.errorCategory === "cancelled" ? "SEAT_STOPPED" : "SEAT_DONE",
          roundId: p.roundId,
          memberId: p.member.memberId,
        });

        if (isCurrentlyUnrevealed) {
          const freshMeta = await this.roomService.stageBlindAnswer(p.roomId, p.roundId, p.replyMsg);
          const otherActiveSeats = this.collectActiveSeatIdsForRound(
            p.roomId,
            p.roundId,
            "blind_answer",
            p.member.memberId,
          );
          const hasUnresolved = hasUnresolvedStagedBlindSeats({
            meta: freshMeta,
            roundId: p.roundId,
            targetMemberIds: p.tracker.targetMemberIds,
            activeSeatIds: otherActiveSeats,
          });
          if (!hasUnresolved && !p.tracker.revealClaimed) {
            p.tracker.revealClaimed = true;
            revealNow = true;
          }
        } else if (p.isInPlaceRetry) {
          persisted = (await this.roomService.updateMessage(p.roomId, p.replyMsg)).message;
        } else {
          lateArrival = Boolean(p.tracker.partialStewardDone);
          const toAppend = lateArrival ? { ...p.replyMsg, lateArrival: true } : p.replyMsg;
          persisted = (await this.roomService.appendMessages(p.roomId, [toAppend])).appended[0] ?? toAppend;
        }

        if (revealNow) {
          const rev = await this.roomService.revealBlindRound(p.roomId, p.roundId);
          const revealedMatch = rev.revealed.find((m) => m.messageId === p.replyMsg.messageId);
          if (revealedMatch) persisted = revealedMatch;
        }

        this.removeStreamState(p.stream);
        p.stream.seq += 1;
        const hideContent = isCurrentlyUnrevealed && !revealNow;
        this.emitStreamEvent(p.stream, {
          account: persisted.account ?? null,
          phase: persisted.status === "ok" ? "done" : "error",
          ...(hideContent ? { masked: true } : { message: persisted }),
          ...(persisted.status === "ok" ? {} : { error: persisted.error, errorCategory: persisted.errorCategory }),
        });
        return { finalPersistedMsg: persisted, isLateArrival: lateArrival };
      },
    );
    if (isLateArrival && finalPersistedMsg.status === "ok" && p.tracker.stewardTriggered === true && isStewardEnabled(this.roomService.getRoom(p.roomId))) {
      await this.executeStewardSynthesis(p.roomId, {
        roundId: p.roundId, partial: p.tracker.remainingSeats.size > 0, lateUpdatedFromSeats: [p.member.memberId],
      }).catch((err) => console.warn("[RoomRunner] late-arrival steward update failed:", err));
    }
    return finalPersistedMsg;
  }

  private async maybeAutoApproveBossMessage(
    roomId: string,
    prompt: string,
    quotedRoundId?: string,
    quotedMessageIds?: readonly string[],
    seenSummaryMessageId?: string,
    seenSummaryHash?: string,
    canAuthorize = false,
  ): Promise<void> {
    if (canAuthorize !== true || !detectBossApprovalIntent(prompt)) return;
    const room = this.roomService.getRoom(roomId);
    const meta = this.roomService.getRoomMeta(roomId);
    const targetRoundId = resolveAutoApprovalTargetRound({
      room,
      unrevealedRoundIds: meta.unrevealedRoundIds,
      quotedRoundId,
      quotedMessageIds,
    });
    if (!targetRoundId) return;
    const summaryMsg = room.messages.findLast(
      (m) => m.roundId === targetRoundId && (m.kind === "steward_summary" || m.kind === "judge_summary") && m.status === "ok",
    );
    if (!summaryMsg) return;
    const seenId = seenSummaryMessageId?.trim();
    const seenHash = seenSummaryHash?.trim();
    if (!seenId || !seenHash) return;
    const currentHash = computeRoomSummaryHash(summaryMsg);
    if (seenId !== summaryMsg.messageId || seenHash !== currentHash) return;
    try {
      await this.approveConclusion(roomId, {
        roundId: targetRoundId,
        summaryMessageId: summaryMsg.messageId,
        summaryHash: currentHash,
        approveAll: true,
        bossNote: prompt,
      });
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 409) {
        console.warn(`[RoomRunner] skipped stale auto-approval for room=${roomId} round=${targetRoundId}:`, err);
        return;
      }
      throw err;
    }
  }

  private async launchConversationalRound(p: {
    roomId: string; mode: RoomMode; kind: "blind_answer" | "mention_reply"; promptText: string;
    includeSteward?: boolean;
    canAuthorize?: boolean; quotedMessageIds?: string[]; quotedRoundId?: string; seenSummaryMessageId?: string; seenSummaryHash?: string;
    asyncMode?: boolean; fallbackError: string;
    resolveParticipants: (room: DiscussionRoom) => RoomMember[];
    targetMemberIds?: string[];
    allowEmptySteward?: boolean;
    stewardPrompt?: string;
  }): Promise<RoomRoundResponse> {
    const roundId = randomUUID();
    const room = this.roomService.getRoom(p.roomId);
    if (room.archived) {
      throw httpError(409, p.mode === "blind" ? "讨论组已归档，请先恢复后再发起会诊" : "讨论组已归档，请先恢复后再发起追问");
    }
    const requestedParticipants = p.resolveParticipants(room);
    if (!requestedParticipants.length && !p.includeSteward) throw httpError(400, "请至少开启 1 位发言成员");
    const { active: participants, skipped: skippedArchivedMembers, notice } = resolveRunnableRoomParticipants(
      this.deps, room, requestedParticipants,
      { includeSteward: p.includeSteward, stewardMember: p.includeSteward ? resolveStewardHostMember(room) : undefined, actionLabel: "发起本轮讨论" },
    );
    const meta = this.roomService.getRoomMeta(p.roomId);
    const stagedBlockedIds = this.collectStagedMessageIds(meta);
    if (p.quotedRoundId && meta.unrevealedRoundIds.includes(p.quotedRoundId)) throw httpError(403, "盲评尚未开牌，不能引用未开牌的轮次");
    for (const qId of p.quotedMessageIds ?? []) {
      if (stagedBlockedIds.has(qId)) throw httpError(403, "盲评尚未开牌，不能引用未开牌的回答");
    }
    await this.maybeAutoApproveBossMessage(
      p.roomId, p.promptText, p.quotedRoundId, p.quotedMessageIds, p.seenSummaryMessageId, p.seenSummaryHash, p.canAuthorize,
    );

    const userMsg: RoomMessage = {
      messageId: randomUUID(), kind: "user", roundId, mode: p.mode, content: p.promptText,
      targetMemberIds: p.targetMemberIds ?? [
        ...participants.map((m) => m.memberId),
        ...(p.includeSteward ? [ROOM_STEWARD_MEMBER_ID] : []),
      ],
      ...(p.quotedMessageIds?.length ? { quotedMessageIds: p.quotedMessageIds } : {}),
      ...(p.quotedRoundId ? { quotedRoundId: p.quotedRoundId } : {}),
      status: "ok", createdAt: new Date().toISOString(),
    };
    const { room: roomWithUser, appended } = await this.roomService.appendMessages(
      p.roomId,
      [userMsg],
      { ...(p.mode === "blind" ? { unrevealedRoundId: roundId } : {}), requireNotArchived: true },
    );
    const persistedUserMsg = appended[0] ?? userMsg;
    const streams = this.registerRoundStreams(p.roomId, roundId, p.kind, participants, p.mode === "blind");
    const tracker: RoundDispatchTracker = {
      roomId: p.roomId, roundId, mode: p.mode, targetMemberIds: participants.map((m) => m.memberId),
      remainingSeats: new Set(participants.map((m) => m.memberId)),
      revealClaimed: false, stewardTriggered: false, partialStewardDone: false,
    };
    this.roundTrackers.set(this.trackerKey(p.roomId, roundId), tracker);
    this.transitionRound(p.roomId, { type: "START_STREAM", roundId, mode: p.mode, activeMemberIds: participants.map((m) => m.memberId) });
    this.emitRoundStarted(roomWithUser, roundId, streams);

    const roundPromise = (async (): Promise<{ room: DiscussionRoom; replyMsgs: RoomMessage[] }> => {
      let outcome: RoomRoundOutcome = "error";
      let roundError: string | undefined;
      try {
        const replyMsgs = await Promise.all(
          participants.map(async (member) => {
            const stream = streams.get(member.memberId)!;
            const rawReply = await this.runSeatSubchannelTurn({
              roomId: p.roomId, roundId, mode: p.mode, kind: p.kind, member, stream, fallbackError: p.fallbackError,
              messageId: stream.attemptId, retryRelation: "initial", userPrompt: p.promptText, userMsgSeq: persistedUserMsg.seq, maxSeqLimit: persistedUserMsg.seq,
              quotedMessageIds: p.quotedMessageIds, quotedRoundId: p.quotedRoundId,
            });
            return this.handleSeatCompletion({
              roomId: p.roomId, roundId, mode: p.mode, member, stream, replyMsg: rawReply, isInPlaceRetry: false, tracker,
            });
          }),
        );
        const okReplies = replyMsgs.filter((m) => m.status === "ok");
        outcome = okReplies.length === replyMsgs.length ? "ok" : okReplies.length > 0 ? "partial" : "error";
        if (p.includeSteward === true && (okReplies.length > 0 || p.allowEmptySteward === true) && !tracker.stewardTriggered) {
          tracker.stewardTriggered = true;
          await this.executeStewardSynthesis(p.roomId, {
            roundId,
            allowEmpty: p.allowEmptySteward,
            extraPrompt: p.stewardPrompt,
            quotedMessageIds: p.quotedMessageIds,
            quotedRoundId: p.quotedRoundId,
          }).catch((err) => console.warn("[RoomRunner] explicit steward failed:", err));
        }
        const finalRoom = this.roomService.getRoom(p.roomId);
        const stillUnrevealed = this.roomService.getRoomMeta(p.roomId).unrevealedRoundIds.includes(roundId);
        if (stillUnrevealed) return { room: finalRoom, replyMsgs: [] };
        const finalRoundReplies = finalRoom.messages.filter(
          (m) => m.roundId === roundId && (m.kind === p.kind || m.kind === "steward_summary" || m.kind === "blind_reveal"),
        );
        return { room: finalRoom, replyMsgs: finalRoundReplies.length ? finalRoundReplies : replyMsgs };
      } catch (err) {
        outcome = "error";
        roundError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.roundTrackers.delete(this.trackerKey(p.roomId, roundId));
        this.settleRoundOnce(this.roomService.getRoom(p.roomId), roundId, outcome, roundError);
      }
    })();

    const archiveNotice = skippedArchivedMembers.length > 0 ? { ...(notice ? { notice } : {}), skippedArchivedMembers } : {};
    if (p.asyncMode) {
      void roundPromise.catch((err) => console.warn(`[RoomRunner] async ${p.mode} round failed:`, err));
      return { room: roomWithUser, roundId, newMessages: appended, streaming: true, activeMemberIds: participants.map((m) => m.memberId), ...archiveNotice };
    }
    const { room: finalRoom, replyMsgs } = await roundPromise;
    return { room: finalRoom, roundId, newMessages: [...appended, ...replyMsgs], ...archiveNotice };
  }

  async runBlindRound(roomId: string, rawInput: BlindRoundRequest, canAuthorize = false): Promise<RoomRoundResponse> {
    const input = BlindRoundRequestSchema.parse(rawInput);
    return this.launchConversationalRound({
      roomId, mode: "blind", kind: "blind_answer", promptText: input.prompt,
      quotedMessageIds: input.quotedMessageIds, quotedRoundId: input.quotedRoundId,
      seenSummaryMessageId: input.seenSummaryMessageId, seenSummaryHash: input.seenSummaryHash, canAuthorize,
      asyncMode: input.async, fallbackError: "成员执行失败",
      resolveParticipants: (room) => {
        const participants = input.memberIds?.length
          ? [...new Set(input.memberIds)].map((id) => {
              const found = room.members.find((m) => m.memberId === id);
              if (!found || found.enabled === false) throw httpError(400, `成员不存在：${id}`);
              return found;
            })
          : room.members.filter((m) => m.enabled !== false);
        if (!participants.length) throw httpError(400, "请至少开启 1 位发言成员");
        return participants;
      },
    });
  }

  async runMentionRound(roomId: string, rawInput: MentionRoundRequest, canAuthorize = false): Promise<RoomRoundResponse> {
    const input = MentionRoundRequestSchema.parse(rawInput);
    const rawExplicitIds = input.memberIds?.length ? input.memberIds : input.targetMemberIds;
    const parsedSteward = parseStewardMention(input.prompt, this.roomService.getRoom(roomId).members);
    const stewardMentioned = input.includeSteward === true || parsedSteward.mentionsSteward
      || Boolean(rawExplicitIds?.includes(ROOM_STEWARD_MEMBER_ID));
    return this.launchConversationalRound({
      roomId, mode: "mention", kind: "mention_reply", promptText: input.prompt,
      includeSteward: stewardMentioned,
      allowEmptySteward: stewardMentioned,
      stewardPrompt: parsedSteward.promptWithoutSteward,
      quotedMessageIds: input.quotedMessageIds, quotedRoundId: input.quotedRoundId,
      seenSummaryMessageId: input.seenSummaryMessageId, seenSummaryHash: input.seenSummaryHash, canAuthorize,
      asyncMode: input.async, fallbackError: "成员追问回复失败",
      resolveParticipants: (room) => resolveMentionTargets(room.members, input.prompt, rawExplicitIds),
    });
  }

  async retryFailed(roomId: string, reqOrRoundId: RetryRoomRequest | string, legacyAsync?: boolean): Promise<RoomRoundResponse> {
    const input = RetryRoomRequestSchema.parse(
      typeof reqOrRoundId === "string"
        ? { roundId: reqOrRoundId, ...(legacyAsync !== undefined ? { async: legacyAsync } : {}) }
        : reqOrRoundId,
    );
    const room = this.roomService.getRoom(roomId);
    const meta = this.roomService.getRoomMeta(roomId);
    const questionHint = room.messages.find((m) => m.roundId === input.roundId && m.kind === "user");
    const expectedKind = questionHint?.mode === "blind" ? "blind_answer" : "mention_reply";
    const activeSeatIds = this.collectActiveSeatIdsForRound(roomId, input.roundId, expectedKind);
    const { question, kind, targets } = resolveRoundRetryTargets({
      room,
      meta,
      roundId: input.roundId,
      memberId: input.memberId,
      activeSeatIds,
    });
    assertRoomRoundNotArchived(this.deps, room, targets.map((t) => t.member), "重试失败席位");
    const userSeqLimit = question.seq ? question.seq - 1 : undefined;

    const isUnrevealed = question.mode === "blind" && meta.unrevealedRoundIds.includes(input.roundId);
    const streams = this.registerRoundStreams(roomId, input.roundId, kind, targets.map((t) => t.member), isUnrevealed);
    const tKey = this.trackerKey(roomId, input.roundId);
    const existingTracker = this.roundTrackers.get(tKey);
    const tracker: RoundDispatchTracker = existingTracker ?? {
      roomId, roundId: input.roundId, mode: question.mode, targetMemberIds: getRoundTargetMemberIds(room, question),
      remainingSeats: new Set(), revealClaimed: false, stewardTriggered: false, partialStewardDone: false,
    };
    if (!existingTracker) this.roundTrackers.set(tKey, tracker);
    for (const t of targets) tracker.remainingSeats.add(t.member.memberId);
    this.emitRoundStarted(room, input.roundId, streams);

    const retryPromise = (async () => {
      try {
        const updatedMsgs = await Promise.all(
          targets.map(async ({ member, prevReply }) => {
            const stream = streams.get(member.memberId)!;
            const rawReply = await this.runSeatSubchannelTurn({
              roomId, roundId: input.roundId, mode: question.mode, kind, member, stream, fallbackError: "成员重试失败",
              messageId: prevReply ? prevReply.messageId : stream.attemptId,
              retryRelation: prevReply ? `retry:${prevReply.messageId}` : "recover_interrupted",
              maxSeqLimit: userSeqLimit,
              userPrompt: question.content, userMsgSeq: question.seq, quotedMessageIds: question.quotedMessageIds, quotedRoundId: question.quotedRoundId,
            });
            return this.handleSeatCompletion({
              roomId, roundId: input.roundId, mode: question.mode, member, stream, replyMsg: rawReply, isInPlaceRetry: Boolean(prevReply), tracker,
            });
          }),
        );
        const postRetryRoom = this.roomService.getRoom(roomId);
        const hadStewardInRound = tracker.stewardTriggered === true || postRetryRoom.messages.some((m) => m.roundId === input.roundId && m.kind === "steward_summary");
        if (isStewardEnabled(postRetryRoom) && hadStewardInRound && updatedMsgs.some((m) => m.status === "ok") && !this.roomService.getRoomMeta(roomId).unrevealedRoundIds.includes(input.roundId)) {
          await this.executeStewardSynthesis(roomId, {
            roundId: input.roundId, lateUpdatedFromSeats: updatedMsgs.filter((m) => m.status === "ok" && m.memberId).map((m) => m.memberId!),
          }).catch((err) => console.warn("[RoomRunner] post-retry steward update failed:", err));
        }
        const finalRoom = this.roomService.getRoom(roomId);
        const stillUnrevealed = this.roomService.getRoomMeta(roomId).unrevealedRoundIds.includes(input.roundId);
        return { room: finalRoom, roundId: input.roundId, newMessages: stillUnrevealed ? [] : updatedMsgs };
      } finally {
        if (
          this.roundTrackers.get(tKey) === tracker &&
          tracker.remainingSeats.size === 0 &&
          this.collectActiveSeatIdsForRound(roomId, input.roundId, kind).size === 0
        ) {
          this.roundTrackers.delete(tKey);
        }
      }
    })();

    if (input.async) {
      void retryPromise.catch((err) => console.warn("[RoomRunner] async retry failed:", err));
      return { room, roundId: input.roundId, newMessages: [], streaming: true, activeMemberIds: targets.map((t) => t.member.memberId) };
    }
    return retryPromise;
  }

  async runJudgeSynthesis(roomId: string, rawInput: JudgeRoundRequest): Promise<RoomRoundResponse> {
    const input = JudgeRoundRequestSchema.parse(rawInput);
    await this.reconcileUnrevealedBlindRounds(roomId);
    const room = this.roomService.getRoom(roomId);
    if (room.archived) throw httpError(409, "讨论组已归档，请先恢复后再执行裁判综合");
    const judge = room.members.find((m) => m.memberId === input.judgeMemberId);
    if (!judge || judge.enabled === false) throw httpError(400, `裁判成员不存在：${input.judgeMemberId}`);
    assertRoomRoundNotArchived(this.deps, room, [judge], "执行裁判综合");

    const roundMsgs = room.messages.filter((m) => m.roundId === input.roundId);
    const answers = roundMsgs.filter((m) => (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim());
    if (!answers.length) throw httpError(404, "该轮没有可综合的有效回答");

    const userQuestion = roundMsgs.find((m) => m.kind === "user")?.content ?? "";
    const mode: RoomMode = roundMsgs.find((m) => m.kind === "user")?.mode ?? "blind";
    const seatKind: "blind_answer" | "mention_reply" = mode === "blind" ? "blind_answer" : "mention_reply";
    const attendance = summarizeRoundAttendance({ room, meta: this.roomService.getRoomMeta(roomId), roundId: input.roundId, activeSeatIds: this.collectActiveSeatIdsForRound(roomId, input.roundId, seatKind) });
    const judgePrompt = buildJudgePrompt(room, judge, userQuestion, answers, input.prompt, attendance.headerLine);
    const streams = this.registerRoundStreams(roomId, input.roundId, "judge_summary", [judge], false);
    this.transitionRound(roomId, { type: "START_JUDGE", roundId: input.roundId, judgeMemberId: judge.memberId });
    this.emitRoundStarted(room, input.roundId, streams);

    const runPromise = (async () => {
      const stream = streams.get(judge.memberId)!;
      const replyMsg = await this.runSeatSubchannelTurn({
        roomId, roundId: input.roundId, mode, kind: "judge_summary", member: judge, stream,
        fallbackError: "裁判综合生成失败", messageId: stream.attemptId, retryRelation: "initial",
        fixedPrompt: judgePrompt, userPrompt: userQuestion,
      });
      const finalReplyMsg = attachAttendanceAndSummaryHash(replyMsg, attendance.headerLine, computeRoomSummaryHash);
      const { room: savedRoom, appended } = await this.roomService.appendMessages(roomId, [finalReplyMsg]);
      const finalMsg = appended[0] ?? replyMsg;
      this.removeStreamState(stream);
      stream.seq += 1;
      this.emitStreamEvent(stream, {
        phase: finalMsg.status === "ok" ? "done" : "error", message: finalMsg,
        ...(finalMsg.status === "ok" ? {} : { error: finalMsg.error, errorCategory: finalMsg.errorCategory }),
      });
      this.settleRoundOnce(savedRoom, input.roundId, finalMsg.status === "ok" ? "ok" : "error", finalMsg.error);
      return { room: savedRoom, roundId: input.roundId, newMessages: [finalMsg] };
    })();

    if (input.async) {
      void runPromise.catch((err) => console.warn("[RoomRunner] async judge failed:", err));
      return { room, roundId: input.roundId, newMessages: [], streaming: true, activeMemberIds: [judge.memberId] };
    }
    return runPromise;
  }

  async summarizeRound(roomId: string, rawInput: SummarizeRoomRoundRequest): Promise<RoomRoundResponse> {
    const input = SummarizeRoomRoundRequestSchema.parse(rawInput);
    await this.reconcileUnrevealedBlindRounds(roomId);
    const room = this.roomService.getRoom(roomId);
    if (room.archived) throw httpError(409, "讨论组已归档，无法汇总");
    const allowEmpty = input.explicit === true || Boolean(input.prompt?.trim());
    if (!isStewardEnabled(room) && !allowEmpty) throw httpError(409, "当前讨论组未启用 AI 大管家，请先打开「AI 大管家」开关");
    const meta = this.roomService.getRoomMeta(roomId);
    const targetRoundId = input.roundId ?? findLatestSummarizableRoundId(room, { partial: input.partial, unrevealedRoundIds: meta.unrevealedRoundIds, stagedBlindAnswers: meta.stagedBlindAnswers }) ?? (allowEmpty ? randomUUID() : undefined);
    if (!targetRoundId) throw httpError(400, "还没有可汇总的成员发言，请先让群成员回复后再喊 AI 大管家");
    assertRoomRoundNotArchived(this.deps, room, [resolveStewardHostMember(room, input.stewardMemberId)], "执行 AI 管家汇总");
    const targetMessages = room.messages.filter((m) => m.roundId === targetRoundId);
    const hasAnyAnswer = targetMessages.some(
      (m) => (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim(),
    ) || Boolean(meta.stagedBlindAnswers[targetRoundId]?.some((m) => m.status === "ok" && m.content.trim()));
    if (!targetMessages.some((m) => m.kind === "user") && input.prompt?.trim()) {
      await this.roomService.appendMessages(roomId, [{
        messageId: randomUUID(), kind: "user", roundId: targetRoundId, mode: room.mode,
        content: input.prompt.trim(), targetMemberIds: [ROOM_STEWARD_MEMBER_ID], status: "ok", createdAt: new Date().toISOString(),
      }]);
    }
    const tracker = this.roundTrackers.get(this.trackerKey(roomId, targetRoundId));

    if (!hasAnyAnswer && allowEmpty) {
      if (tracker) tracker.stewardTriggered = true;
    } else if (input.partial) {
      await this.withRoundCompletionLock(roomId, targetRoundId, async () => {
        const freshMeta = this.roomService.getRoomMeta(roomId);
        if (freshMeta.unrevealedRoundIds.includes(targetRoundId)) {
          const staged = freshMeta.stagedBlindAnswers[targetRoundId] ?? [];
          if (!staged.some((m) => m.status === "ok" && m.content.trim())) {
            throw httpError(404, "暂无已答完的席位可供提前总结");
          }
          if (tracker) {
            tracker.revealClaimed = true;
            tracker.partialStewardDone = true;
            tracker.stewardTriggered = true;
          }
          await this.roomService.revealBlindRound(roomId, targetRoundId);
          this.transitionRound(roomId, { type: "PARTIAL_SUMMARIZE", roundId: targetRoundId });
          return;
        }
        const publicOk = this.roomService.getRoom(roomId).messages.some(
          (m) => m.roundId === targetRoundId && (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim(),
        );
        if (!publicOk) throw httpError(404, "暂无已答完的席位可供提前总结");
        if (tracker) {
          tracker.partialStewardDone = true;
          tracker.stewardTriggered = true;
        }
        this.transitionRound(roomId, { type: "PARTIAL_SUMMARIZE", roundId: targetRoundId });
      });
    } else {
      const hasValidPublicAnswer = room.messages.some(
        (m) => m.roundId === targetRoundId && (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim(),
      );
      if (!hasValidPublicAnswer) throw httpError(404, "该轮没有可汇总的有效回答");
      if (tracker) tracker.stewardTriggered = true;
    }
    return this.executeStewardSynthesis(roomId, {
      roundId: targetRoundId, partial: input.partial, stewardMemberId: input.stewardMemberId, extraPrompt: input.prompt, asyncMode: input.async, allowEmpty: !hasAnyAnswer && allowEmpty,
    });
  }

  private async executeStewardSynthesis(roomId: string, opts: {
    roundId: string; partial?: boolean; stewardMemberId?: string; extraPrompt?: string;
    lateUpdatedFromSeats?: readonly string[]; asyncMode?: boolean; allowEmpty?: boolean;
    quotedMessageIds?: readonly string[]; quotedRoundId?: string;
  }): Promise<RoomRoundResponse> {
    const initialRoom = this.roomService.getRoom(roomId);
    const initialAnswers = initialRoom.messages.filter(
      (m) => m.roundId === opts.roundId && (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim(),
    );
    if (!initialAnswers.length && !opts.allowEmpty) throw httpError(404, "该轮没有可汇总的有效回答");
    const initialHost = resolveStewardHostMember(initialRoom, opts.stewardMemberId);

    const runPromise = this.enqueueStewardSynthesis(roomId, opts.roundId, async (): Promise<RoomRoundResponse> => {
      const room = this.roomService.getRoom(roomId);
      const roundMsgs = room.messages.filter((m) => m.roundId === opts.roundId);
      const answers = roundMsgs.filter((m) => (m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim());
      if (!answers.length && !opts.allowEmpty) throw httpError(404, "该轮没有可汇总的有效回答");

      const roundUserMsg = roundMsgs.find((m) => m.kind === "user");
      const userQuestion = roundUserMsg?.content ?? opts.extraPrompt?.trim() ?? "";
      const mode: RoomMode = roundUserMsg?.mode ?? "blind";
      const existingSteward = roundMsgs.findLast((m) => m.kind === "steward_summary");
      const mergedLateSeats = [...new Set([...(existingSteward?.steward?.lateUpdatedFromSeats ?? []), ...(opts.lateUpdatedFromSeats ?? [])])];
      const host = resolveStewardHostMember(room, opts.stewardMemberId);
      const meta = this.roomService.getRoomMeta(roomId);
      const referencedContext = buildStewardReferencedContext({
        room, unrevealedRoundIds: meta.unrevealedRoundIds, stagedMessageIds: this.collectStagedMessageIds(meta),
        roundId: opts.roundId, userQuestion,
        quotedMessageIds: opts.quotedMessageIds ?? roundUserMsg?.quotedMessageIds,
        quotedRoundId: opts.quotedRoundId ?? roundUserMsg?.quotedRoundId,
      });
      const seatKind: "blind_answer" | "mention_reply" = mode === "blind" ? "blind_answer" : "mention_reply";
      const attendance = summarizeRoundAttendance({ room, meta, roundId: opts.roundId, activeSeatIds: this.collectActiveSeatIdsForRound(roomId, opts.roundId, seatKind) });
      const stewardPrompt = buildStewardSynthesisPrompt({
        room, roundId: opts.roundId, userQuestion, answers, partial: opts.partial,
        lateUpdatedFromSeats: opts.lateUpdatedFromSeats, extraPrompt: opts.extraPrompt, referencedContext,
        attendanceHeader: attendance.headerLine,
      });
      const streams = this.registerRoundStreams(roomId, opts.roundId, "steward_summary", [host], false);
      this.emitRoundStarted(room, opts.roundId, streams);

      const stream = streams.get(host.memberId)!;
      try {
        const rawMsg = await this.runSeatSubchannelTurn({
          roomId, roundId: opts.roundId, mode, kind: "steward_summary", member: host, stewardHostId: opts.stewardMemberId, stream, fallbackError: "AI 管家汇总失败",
          messageId: stream.attemptId, retryRelation: "initial",
          fixedPrompt: stewardPrompt, userPrompt: userQuestion,
        });
        if (rawMsg.status !== "ok" && existingSteward?.status === "ok") {
          this.removeStreamState(stream);
          stream.seq += 1;
          this.emitStreamEvent(stream, { phase: "error", error: rawMsg.error, errorCategory: rawMsg.errorCategory });
          throw httpError(502, rawMsg.error || "AI 管家汇总失败");
        }
        const parsed = rawMsg.status === "ok"
          ? parseStewardStructuredSummary(rawMsg.content, room.members, { isPartial: opts.partial, lateUpdatedFromSeats: mergedLateSeats })
          : undefined;
        const finalDraft = attachAttendanceAndSummaryHash({ ...rawMsg, kind: "steward_summary" }, attendance.headerLine, computeRoomSummaryHash, parsed);
        const res = await this.roomService.appendMessages(roomId, [finalDraft]);
        const finalMsg = res.appended[0] ?? finalDraft;

        this.removeStreamState(stream);
        stream.seq += 1;
        this.emitStreamEvent(stream, {
          phase: finalMsg.status === "ok" ? "done" : "error", message: finalMsg,
          ...(finalMsg.status === "ok" ? {} : { error: finalMsg.error, errorCategory: finalMsg.errorCategory }),
        });
        return { room: res.room, roundId: opts.roundId, newMessages: [finalMsg] };
      } catch (err) {
        if (!stream.closed) {
          this.removeStreamState(stream);
          stream.seq += 1;
          this.emitStreamEvent(stream, { phase: "error", error: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      }
    });

    if (opts.asyncMode) {
      void runPromise.catch((err) => console.warn("[RoomRunner] async steward failed:", err));
      return { room: initialRoom, roundId: opts.roundId, newMessages: [], streaming: true, activeMemberIds: [initialHost.memberId] };
    }
    return runPromise;
  }

  async switchMemberAccount(roomId: string, rawReq: SwitchRoomMemberAccountRequest) {
    const req = SwitchRoomMemberAccountRequestSchema.parse(rawReq);
    const initialRoom = this.roomService.getRoom(roomId);
    if (!initialRoom.members.some((m) => m.memberId === req.memberId)) throw httpError(404, `未找到成员：${req.memberId}`);
    for (const seat of this.activeSeats.values()) {
      if (seat.roomId === roomId && seat.memberId === req.memberId) {
        throw httpError(409, "该席位当前正在作答中，请等待本轮结束后再切换账号");
      }
    }
    return this.enqueueMemberTurn(roomId, req.memberId, async () => {
      for (const seat of this.activeSeats.values()) {
        if (seat.roomId === roomId && seat.memberId === req.memberId) {
          throw httpError(409, "该席位当前正在作答中，请等待本轮结束后再切换账号");
        }
      }
      const room = this.roomService.getRoom(roomId);
      if (!room.members.some((m) => m.memberId === req.memberId)) throw httpError(404, `未找到成员：${req.memberId}`);
      const binding = this.roomService.getSubchannelBinding(roomId, req.memberId);
      let resolvedAccount: string | null = req.account;
      if (binding?.activeThreadId) {
        resolvedAccount = (await this.subchannels.switchAccount(binding.activeThreadId, req.account)).account;
        await this.roomService.upsertSubchannelBinding(roomId, { ...binding, accountOverride: req.account, updatedAt: new Date().toISOString() });
        await this.roomService.updateMemberAccountState(roomId, req.memberId, { accountOverride: req.account, lastAccount: resolvedAccount });
      } else {
        await this.roomService.updateMemberAccountState(roomId, req.memberId, { accountOverride: req.account });
      }
      return { ok: true as const, roomId, room: this.roomService.getRoom(roomId), memberId: req.memberId, account: resolvedAccount };
    });
  }

  async approveConclusion(roomId: string, rawReq: ApproveRoomConclusionRequest) {
    const req = ApproveRoomConclusionRequestSchema.parse(rawReq);
    return executeRoomApproval({
      roomService: this.roomService,
      botMemory: this.deps.botMemory,
      roomId,
      req,
    });
  }

  async sweepIdleRoomMemories(nowMs = Date.now()): Promise<string[]> {
    return sweepIdleRoomMemories(this.roomService, this.deps.dir, nowMs);
  }
}
