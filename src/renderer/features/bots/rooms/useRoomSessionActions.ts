import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  ApproveRoomConclusionRequest,
  ExportRoomConclusionRequest,
  MentionRoundRequest,
  RoomMember,
  RoomMessage,
  RoomMode,
  SummarizeRoomRoundRequest,
} from "../../../../shared/contracts/rooms";
import {
  approveRoomConclusion,
  changeRoomRound,
  deleteRoom,
  exportRoomConclusion,
  retryRoomSeat,
  runBlindRound,
  runJudgeSynthesis,
  runMentionRound,
  stopRoomSeat,
  summarizeRoomRound,
  switchRoomMemberAccount,
  updateRoom,
} from "../../../store/roomsClient";
import {
  applyOptimisticRoundStart,
  applyRoomDetail,
  confirmRoomStart,
  applyRoomRemoved,
  applyRoomSummaryUpsert,
  hydrateRoomDetail,
  patchRoomMetaOptimistic,
  rollbackOptimisticRound,
  queueRoomMembers,
  useRoomMemberDraft,
  type RoomDetailCacheEntry,
} from "../../../store/roomsStore";
import { errorLabel } from "../../../store/workbenchStore";
import type { ConfirmOptions } from "../../../ui";
import { buildOptimisticStreams, extractMentionedMemberIds } from "./RoomGroupAvatar";

export interface UseRoomSessionActionsInput {
  nodeId: string;
  roomId: string;
  detail: RoomDetailCacheEntry | undefined;
  viewMode: RoomMode;
  onOpenDock: () => void;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const STEWARD_MENTION_ALIASES = ["AI大管家", "AI管家", "大管家"] as const;
const MENTION_BEFORE_RE = /[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/;
const MENTION_AFTER_RE = /[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/;

export function parseStewardMention(
  prompt: string,
  members?: readonly Pick<RoomMember, "label">[],
): {
  mentionsSteward: boolean;
  promptWithoutSteward: string;
  stewardPrompt: string;
} {
  const memberLabelsLower = new Set(
    (members ?? []).map((m) => m.label.trim().toLowerCase()).filter(Boolean),
  );
  let mentionsSteward = false;
  let result = "";
  let i = 0;
  while (i < prompt.length) {
    if (prompt[i] === "@" && (i === 0 || MENTION_BEFORE_RE.test(prompt[i - 1]!))) {
      const afterLower = prompt.slice(i + 1).toLowerCase();
      let matchedLen = 0;
      for (const alias of STEWARD_MENTION_ALIASES) {
        const aliasLower = alias.toLowerCase();
        if (!afterLower.startsWith(aliasLower)) continue;
        const nextCh = afterLower[alias.length];
        if (nextCh === undefined || MENTION_AFTER_RE.test(nextCh)) {
          if (!memberLabelsLower.has(aliasLower)) matchedLen = alias.length;
          break;
        }
      }
      if (matchedLen > 0) {
        mentionsSteward = true;
        i += 1 + matchedLen;
        if (result.length === 0 || /[ \t\n\r]$/.test(result)) {
          while (i < prompt.length && (prompt[i] === " " || prompt[i] === "\t")) {
            i += 1;
          }
        }
        continue;
      }
    }
    result += prompt[i]!;
    i += 1;
  }
  const promptWithoutSteward = result.trim();
  const stewardPrompt = promptWithoutSteward.replace(/^[,，:：;；!?！？ \t]+/, "").trim();
  return { mentionsSteward, promptWithoutSteward, stewardPrompt };
}

export function isRunningRoomStream(stream: { phase?: string } | null | undefined): boolean {
  return stream?.phase === "started" || stream?.phase === "delta";
}

export function resolveRoundSpeakers(
  viewMode: RoomMode,
  promptText: string,
  activeMembers: readonly RoomMember[],
  enabledSpeakers: readonly RoomMember[],
  memberById: ReadonlyMap<string, RoomMember>,
  quotedRoundTargetMemberId: string | null,
): { speakers: RoomMember[]; explicitTargetIds: string[] } | null {
  if (viewMode === "blind") {
    if (!enabledSpeakers.length) return null;
    return { speakers: [...enabledSpeakers], explicitTargetIds: enabledSpeakers.map((m) => m.memberId) };
  }
  const parsed = extractMentionedMemberIds(activeMembers, parseStewardMention(promptText, activeMembers).promptWithoutSteward);
  if (parsed.memberIds.length > 0) {
    return {
      explicitTargetIds: parsed.memberIds,
      speakers: activeMembers.filter((m) => parsed.memberIds.includes(m.memberId)),
    };
  }
  if (parsed.mentionsAll) {
    const speakers = enabledSpeakers.length > 0 ? [...enabledSpeakers] : [...activeMembers];
    return { speakers, explicitTargetIds: speakers.map((m) => m.memberId) };
  }
  if (quotedRoundTargetMemberId && memberById.has(quotedRoundTargetMemberId)) {
    return { explicitTargetIds: [quotedRoundTargetMemberId], speakers: [memberById.get(quotedRoundTargetMemberId)!] };
  }
  if (!enabledSpeakers.length) return null;
  return { speakers: [...enabledSpeakers], explicitTargetIds: enabledSpeakers.map((m) => m.memberId) };
}

export function useRoomSessionActions({
  nodeId,
  roomId,
  detail,
  viewMode,
  onOpenDock,
  confirm,
}: UseRoomSessionActionsInput) {
  const room = detail?.room?.roomId === roomId ? detail.room : undefined;
  const [loading, setLoading] = useState(!room);
  const [loadError, setLoadError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [judgingRound, setJudgingRound] = useState<string | null>(null);
  const draftMembers = useRoomMemberDraft(nodeId, roomId);
  const hasPendingDraft = Boolean(draftMembers);

  const activeKeyRef = useRef(`${nodeId}:${roomId}`);
  activeKeyRef.current = `${nodeId}:${roomId}`;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const requestSeqRef = useRef(0);
  const stewardToggleSeqRef = useRef(0);
  const stewardMemberSeqRef = useRef(0);
  const sendingRef = useRef(false);

  const activeMembers = draftMembers ?? room?.members ?? [];
  const activeStreams = useMemo(() => Object.values(detail?.activeStreams ?? {}), [detail?.activeStreams]);
  const hasActiveStreams = useMemo(() => activeStreams.some(isRunningRoomStream), [activeStreams]);
  const canStartRound = !submitting && !hasActiveStreams && !judgingRound && !hasPendingDraft;
  const memberById = useMemo(() => new Map(activeMembers.map((m) => [m.memberId, m])), [activeMembers]);
  const enabledSpeakers = useMemo(() => activeMembers.filter((m) => m.enabled !== false), [activeMembers]);

  const fetchRoom = useCallback(async (force = false) => {
    const targetKey = `${nodeId}:${roomId}`;
    const seq = ++requestSeqRef.current;
    if (!detailRef.current?.room || detailRef.current.room.roomId !== roomId) setLoading(true);
    try {
      await hydrateRoomDetail(nodeId, roomId, force ? { force: true } : undefined);
      if (activeKeyRef.current !== targetKey || requestSeqRef.current !== seq) return;
      setLoadError(undefined);
    } catch (e) {
      if (activeKeyRef.current !== targetKey || requestSeqRef.current !== seq) return;
      setLoadError(errorLabel(e));
    } finally {
      if (activeKeyRef.current === targetKey && requestSeqRef.current === seq) setLoading(false);
    }
  }, [nodeId, roomId]);

  useEffect(() => {
    setLoading(!detailRef.current?.room || detailRef.current.room.roomId !== roomId);
    setLoadError(undefined);
    setSubmitting(false);
    setJudgingRound(null);
    sendingRef.current = false;
  }, [nodeId, roomId]);

  useEffect(() => {
    void fetchRoom(false);
  }, [fetchRoom]);

  function applyMemberUpdate(nextMembers: RoomMember[]) {
    queueRoomMembers(nodeId, roomId, nextMembers, err => toast.error(errorLabel(err)));
    if (hasActiveStreams || submitting || judgingRound) toast.info("配置已暂存，当前轮结束后自动生效");
  }

  async function sendRound(input: {
    prompt: string;
    quotedRoundId: string | null;
    quotedRoundTargetMemberId: string | null;
    quotedMessageIds: string[];
    onSent: () => void;
  }) {
    if (!room || room.roomId !== roomId || !canStartRound || sendingRef.current || room.archived) return;
    const trimmed = input.prompt.trim();
    if (!trimmed) return;

    const stewardEnabled = room.stewardEnabled === true;
    const stewardParsed = parseStewardMention(trimmed, activeMembers);
    const memberParsed = extractMentionedMemberIds(activeMembers, stewardParsed.promptWithoutSteward);
    const hasExplicitNormalTargets =
      memberParsed.memberIds.length > 0 ||
      memberParsed.mentionsAll ||
      (viewMode === "mention" && Boolean(input.quotedRoundTargetMemberId && memberById.has(input.quotedRoundTargetMemberId)));
    const onlyMentionsSteward = stewardParsed.mentionsSteward && !hasExplicitNormalTargets;

    if (onlyMentionsSteward) {
      if (!stewardEnabled) {
        toast.warning("请先打开「AI 大管家」开关再 @ 它");
        return;
      }
      const explicitRoundId =
        input.quotedRoundId ??
        (input.quotedMessageIds.length > 0
          ? room.messages.find((m) => m.messageId === input.quotedMessageIds[0])?.roundId
          : undefined);
      const ok = await summarizeReady(explicitRoundId, {
        partial: false,
        ...(stewardParsed.stewardPrompt ? { prompt: stewardParsed.stewardPrompt } : {}),
      });
      if (ok) input.onSent();
      return;
    }

    const effectiveMode: RoomMode =
      viewMode === "mention" || (stewardParsed.mentionsSteward && hasExplicitNormalTargets) ? "mention" : viewMode;
    const includeSteward = stewardParsed.mentionsSteward && stewardEnabled;
    if (stewardParsed.mentionsSteward && !stewardEnabled) {
      toast.info("「AI 大管家」开关未开启，本次仅通知已 @ 的群成员");
    }

    const resolved = resolveRoundSpeakers(
      effectiveMode,
      stewardParsed.promptWithoutSteward,
      activeMembers,
      enabledSpeakers,
      memberById,
      input.quotedRoundTargetMemberId,
    );
    if (!resolved) {
      toast.error("请在右侧至少开启 1 位发言成员");
      onOpenDock();
      return;
    }
    const { speakers, explicitTargetIds } = resolved;
    const optRoundId = `rnd_opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const kind = effectiveMode === "blind" ? "blind_answer" : "mention_reply";
    const quotePayload = {
      ...(input.quotedMessageIds.length ? { quotedMessageIds: [...input.quotedMessageIds] } : {}),
      ...(input.quotedRoundId ? { quotedRoundId: input.quotedRoundId } : {}),
    };
    const unrevealedSet = new Set(room.unrevealedRoundIds ?? []);
    let seenSummary: RoomMessage | undefined;
    if (input.quotedRoundId || input.quotedMessageIds.length > 0) {
      const roundIds = new Set<string>();
      if (input.quotedRoundId) roundIds.add(input.quotedRoundId);
      if (input.quotedMessageIds.length > 0) {
        const byId = new Map(room.messages.map((m) => [m.messageId, m]));
        for (const qid of input.quotedMessageIds) {
          const found = byId.get(qid);
          if (found?.roundId) roundIds.add(found.roundId);
        }
      }
      if (roundIds.size === 1) {
        const [targetRid] = [...roundIds];
        if (targetRid && !unrevealedSet.has(targetRid)) {
          seenSummary = room.messages.findLast(
            (m) =>
              m.roundId === targetRid &&
              (m.kind === "steward_summary" || m.kind === "judge_summary") &&
              m.status === "ok",
          );
        }
      }
    } else {
      seenSummary = room.messages.findLast(
        (m) =>
          (m.kind === "steward_summary" || m.kind === "judge_summary") &&
          m.status === "ok" &&
          !unrevealedSet.has(m.roundId),
      );
    }
    const seenSummaryPayload = seenSummary
      ? {
          seenSummaryMessageId: seenSummary.messageId,
          ...(seenSummary.summaryHash ? { seenSummaryHash: seenSummary.summaryHash } : {}),
        }
      : {};
    const userMessage: RoomMessage = {
      messageId: `msg_opt_${Date.now()}`, kind: "user", roundId: optRoundId, mode: effectiveMode, content: trimmed,
      ...(effectiveMode === "mention" ? { targetMemberIds: explicitTargetIds } : {}), ...quotePayload, status: "ok", createdAt: new Date().toISOString(),
    };
    applyOptimisticRoundStart(nodeId, room.roomId, {
      roundId: optRoundId,
      userMessage,
      activeStreams: buildOptimisticStreams(optRoundId, speakers, kind, { masked: effectiveMode === "blind" }),
    });
    const targetKey = `${nodeId}:${roomId}`;
    sendingRef.current = true;
    setSubmitting(true);
    try {
      const mentionPayload: MentionRoundRequest = {
        prompt: trimmed,
        targetMemberIds: explicitTargetIds,
        memberIds: explicitTargetIds,
        ...quotePayload,
        ...seenSummaryPayload,
        ...(includeSteward ? { includeSteward: true } : {}),
        async: true,
      };
      const res = effectiveMode === "blind"
        ? await runBlindRound(nodeId, room.roomId, { prompt: trimmed, memberIds: explicitTargetIds, ...quotePayload, ...seenSummaryPayload, async: true })
        : await runMentionRound(nodeId, room.roomId, mentionPayload);
      rollbackOptimisticRound(nodeId, room.roomId, optRoundId);
      const participants = (res.activeMemberIds ?? explicitTargetIds)
        .map(id => memberById.get(id)).filter((m): m is RoomMember => Boolean(m));
      confirmRoomStart(nodeId, res, buildOptimisticStreams(res.roundId, participants, kind, { masked: effectiveMode === "blind" }));
      input.onSent();
      if (activeKeyRef.current === targetKey) requestSeqRef.current += 1;
    } catch (e) {
      rollbackOptimisticRound(nodeId, room.roomId, optRoundId);
      if (activeKeyRef.current === targetKey) { toast.error(errorLabel(e)); }
    } finally {
      if (activeKeyRef.current === targetKey) {
        sendingRef.current = false;
        setSubmitting(false);
      }
    }
  }

  async function runJudge(targetRoundId: string, judgeMemberId: string) {
    if (!room || room.roomId !== roomId || !canStartRound || sendingRef.current || room.archived || !judgeMemberId) return;
    const targetKey = `${nodeId}:${roomId}`;
    const judgeMember = memberById.get(judgeMemberId);
    sendingRef.current = true;
    setJudgingRound(targetRoundId);
    const inserted = judgeMember ? buildOptimisticStreams(targetRoundId, [judgeMember], "judge_summary") : [];
    if (inserted.length) applyOptimisticRoundStart(nodeId, room.roomId, { roundId: targetRoundId, activeStreams: inserted });
    try {
      const res = await runJudgeSynthesis(nodeId, room.roomId, { roundId: targetRoundId, judgeMemberId, async: true });
      confirmRoomStart(nodeId, res, inserted);
      if (activeKeyRef.current !== targetKey) return;
      requestSeqRef.current += 1;
      if (!res.streaming) toast.success("已生成裁判综合结论");
    } catch (e) {
      rollbackOptimisticRound(nodeId, room.roomId, targetRoundId, inserted);
      if (activeKeyRef.current === targetKey) {
        void hydrateRoomDetail(nodeId, room.roomId, { force: true }).catch(() => {});
        toast.error(errorLabel(e));
      }
    } finally {
      if (activeKeyRef.current === targetKey) { sendingRef.current = false; setJudgingRound(null); }
    }
  }

  async function controlRound(roundId: string, action: "retry" | "cancel") {
    if (submitting || sendingRef.current || (action === "retry" && !canStartRound)) return;
    sendingRef.current = true;
    setSubmitting(true);
    try {
      await changeRoomRound(nodeId, roomId, roundId, action);
      await fetchRoom(true);
    } catch (error) {
      toast.error(errorLabel(error));
    } finally {
      sendingRef.current = false;
      setSubmitting(false);
    }
  }

  async function toggleArchive() {
    if (!room || room.roomId !== roomId) return;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const next = await updateRoom(nodeId, room.roomId, { archived: !room.archived });
      if (activeKeyRef.current !== targetKey) return;
      requestSeqRef.current += 1;
      applyRoomDetail(nodeId, { ...next, activeStreams });
      applyRoomSummaryUpsert(nodeId, next);
      // Keep the reverse action in the room header clickable while the notice is shown.
      toast.success(next.archived ? `已归档讨论组「${next.title}」` : `已恢复讨论组「${next.title}」`, { position: "bottom-left" });
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
    }
  }

  async function removeRoom() {
    if (!room || room.roomId !== roomId) return;
    const targetKey = `${nodeId}:${roomId}`;
    const ok = await confirm({
      title: `删除讨论组「${room.title}」`,
      consequence: "删除后将移入回收站（30 天内可在「历史与撤销 → 回收站」恢复）。",
      confirmLabel: "移入回收站",
      tone: "danger",
    });
    if (!ok || activeKeyRef.current !== targetKey) return;
    try {
      await deleteRoom(nodeId, room.roomId);
      applyRoomRemoved(nodeId, room.roomId);
      toast.success("已将讨论组移入回收站（30 天内可在「历史与撤销 → 回收站」恢复）");
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
    }
  }

  async function stopSeat(targetRoundId: string, memberId: string) {
    if (!room || room.roomId !== roomId || room.archived || targetRoundId.startsWith("rnd_opt_")) return;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const res = await stopRoomSeat(nodeId, room.roomId, { roundId: targetRoundId, memberId });
      if (activeKeyRef.current !== targetKey) return;
      const currentStreams = Object.values(detailRef.current?.activeStreams ?? {}).filter(
        (s) => !(s.roundId === targetRoundId && s.memberId === memberId),
      );
      applyRoomDetail(nodeId, { ...res.room, activeStreams: currentStreams });
      applyRoomSummaryUpsert(nodeId, res.room);
      toast.info("已停掉这一席");
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
    }
  }

  async function summarizeReady(
    targetRoundId: string | undefined,
    opts?: { partial?: boolean; stewardMemberId?: string; prompt?: string },
  ): Promise<boolean> {
    if (!room || room.roomId !== roomId || room.archived || judgingRound || sendingRef.current) return false;
    if (room.stewardEnabled !== true) {
      toast.warning("请先打开「AI 大管家」开关再 @ 它");
      return false;
    }
    if (!opts?.partial && !canStartRound) return false;
    const targetKey = `${nodeId}:${roomId}`;
    const stewardId = opts?.stewardMemberId ?? room.stewardMemberId ?? enabledSpeakers[0]?.memberId ?? activeMembers[0]?.memberId;
    const hostMember = (stewardId ? memberById.get(stewardId) : undefined) ?? enabledSpeakers[0] ?? activeMembers[0];
    const stewardStreamMember: RoomMember | undefined = hostMember
      ? { ...hostMember, memberId: "__steward__", label: "AI 大管家" }
      : undefined;
    sendingRef.current = true;
    setJudgingRound(targetRoundId ?? "__steward__");
    const inserted =
      targetRoundId && stewardStreamMember
        ? buildOptimisticStreams(targetRoundId, [stewardStreamMember], "steward_summary")
        : [];
    if (targetRoundId && inserted.length) {
      applyOptimisticRoundStart(nodeId, room.roomId, { roundId: targetRoundId, activeStreams: inserted });
    }
    try {
      const payload: SummarizeRoomRoundRequest = {
        ...(targetRoundId ? { roundId: targetRoundId } : {}),
        partial: opts?.partial ?? true,
        ...(stewardId ? { stewardMemberId: stewardId } : {}),
        ...(opts?.prompt ? { prompt: opts.prompt } : {}),
        async: true,
      };
      const res = await summarizeRoomRound(nodeId, room.roomId, payload);
      const confirmPlaceholders =
        inserted.length > 0
          ? inserted
          : stewardStreamMember
            ? buildOptimisticStreams(res.roundId, [stewardStreamMember], "steward_summary")
            : [];
      confirmRoomStart(nodeId, res, confirmPlaceholders);
      if (activeKeyRef.current !== targetKey) return true;
      requestSeqRef.current += 1;
      if (!res.streaming) toast.success(opts?.partial ? "已按已答完席位生成总结" : "已生成大管家总结");
      return true;
    } catch (e) {
      if (targetRoundId) rollbackOptimisticRound(nodeId, room.roomId, targetRoundId, inserted);
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
      return false;
    } finally {
      if (activeKeyRef.current === targetKey) { sendingRef.current = false; setJudgingRound(null); }
    }
  }

  async function retrySeat(targetRoundId: string, memberId: string) {
    if (!room || room.roomId !== roomId || room.archived || submitting || sendingRef.current || hasPendingDraft) return;
    if (
      activeStreams.some(
        (s) => s.roundId === targetRoundId && s.memberId === memberId && isRunningRoomStream(s),
      )
    ) {
      return;
    }
    const targetKey = `${nodeId}:${roomId}`;
    const seat = memberById.get(memberId);
    const roundMode = room.messages.find((m) => m.roundId === targetRoundId)?.mode ?? room.mode;
    const kind = roundMode === "blind" ? "blind_answer" : "mention_reply";
    const inserted = seat ? buildOptimisticStreams(targetRoundId, [seat], kind, {
      masked: Boolean(room.unrevealedRoundIds?.includes(targetRoundId)),
    }) : [];
    if (inserted.length) applyOptimisticRoundStart(nodeId, room.roomId, { roundId: targetRoundId, activeStreams: inserted });
    sendingRef.current = true;
    setSubmitting(true);
    try {
      const res = await retryRoomSeat(nodeId, room.roomId, { roundId: targetRoundId, memberId, async: true });
      confirmRoomStart(nodeId, res, inserted);
      if (activeKeyRef.current !== targetKey) return;
      requestSeqRef.current += 1;
    } catch (e) {
      rollbackOptimisticRound(nodeId, room.roomId, targetRoundId, inserted);
      if (activeKeyRef.current === targetKey) {
        void hydrateRoomDetail(nodeId, room.roomId, { force: true }).catch((err) => {
          console.warn("[useRoomSessionActions] retrySeat rollback hydrate failed:", err);
        });
        toast.error(errorLabel(e));
      }
    } finally {
      if (activeKeyRef.current === targetKey) { sendingRef.current = false; setSubmitting(false); }
    }
  }

  async function switchMemberAccount(memberId: string, account: string | null) {
    if (!room || room.roomId !== roomId || room.archived) return;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const res = await switchRoomMemberAccount(nodeId, room.roomId, { memberId, account });
      if (activeKeyRef.current !== targetKey) return;
      const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
      applyRoomDetail(nodeId, { ...res.room, activeStreams: curStreams });
      applyRoomSummaryUpsert(nodeId, res.room);
      toast.success(account ? "已切换该席位账号" : "已切回网关自动选号");
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
    }
  }

  async function toggleEvalMode(nextEvalMode: boolean) {
    if (!room || room.roomId !== roomId || room.archived) return;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const next = await updateRoom(nodeId, room.roomId, { evalMode: nextEvalMode });
      if (activeKeyRef.current !== targetKey) return;
      const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
      applyRoomDetail(nodeId, { ...next, activeStreams: curStreams });
      applyRoomSummaryUpsert(nodeId, next);
      toast.success(nextEvalMode ? "已开启考场模式（不写助手个人记忆）" : "已关闭考场模式（恢复正常记忆回写）");
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
    }
  }

  async function toggleStewardEnabled(nextEnabled: boolean) {
    if (!room || room.roomId !== roomId || room.archived) return;
    const targetKey = `${nodeId}:${roomId}`;
    const seq = ++stewardToggleSeqRef.current;
    const rollback = patchRoomMetaOptimistic(nodeId, room.roomId, { stewardEnabled: nextEnabled });
    try {
      const next = await updateRoom(nodeId, room.roomId, { stewardEnabled: nextEnabled });
      if (activeKeyRef.current !== targetKey || stewardToggleSeqRef.current !== seq) return;
      const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
      applyRoomDetail(nodeId, { ...next, activeStreams: curStreams });
      applyRoomSummaryUpsert(nodeId, next);
      toast.success(
        nextEnabled
          ? "已开启 AI 大管家（手动 @AI大管家 或点击总结时上场）"
          : "已关闭 AI 大管家",
      );
    } catch (e) {
      if (activeKeyRef.current === targetKey && stewardToggleSeqRef.current === seq) {
        rollback?.();
        toast.error(errorLabel(e));
      }
    }
  }

  async function selectStewardMember(stewardMemberId: string | null) {
    if (!room || room.roomId !== roomId || room.archived) return;
    const targetKey = `${nodeId}:${roomId}`;
    const seq = ++stewardMemberSeqRef.current;
    const rollback = patchRoomMetaOptimistic(nodeId, room.roomId, { stewardMemberId });
    try {
      const next = await updateRoom(nodeId, room.roomId, { stewardMemberId });
      if (activeKeyRef.current !== targetKey || stewardMemberSeqRef.current !== seq) return;
      const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
      applyRoomDetail(nodeId, { ...next, activeStreams: curStreams });
      applyRoomSummaryUpsert(nodeId, next);
      toast.success(stewardMemberId ? "已切换 AI 大管家总结模型" : "AI 大管家已切回自动跟随首位成员");
    } catch (e) {
      if (activeKeyRef.current === targetKey && stewardMemberSeqRef.current === seq) {
        rollback?.();
        toast.error(errorLabel(e));
      }
    }
  }

  async function approveConclusion(input: ApproveRoomConclusionRequest) {
    if (!room || room.roomId !== roomId || room.archived) return null;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const res = await approveRoomConclusion(nodeId, room.roomId, input);
      if (activeKeyRef.current === targetKey) {
        const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
        applyRoomDetail(nodeId, { ...res.room, activeStreams: curStreams });
        applyRoomSummaryUpsert(nodeId, res.room);
        toast.success(res.memoryWritebackSkippedEval ? "已拍板结论（考场模式跳过记忆回写）" : "已拍板本轮结论");
      }
      return res;
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
      throw e;
    }
  }

  async function exportConclusion(input: ExportRoomConclusionRequest) {
    if (!room || room.roomId !== roomId) return null;
    const targetKey = `${nodeId}:${roomId}`;
    try {
      const res = await exportRoomConclusion(nodeId, room.roomId, input);
      if (activeKeyRef.current === targetKey) {
        const curStreams = Object.values(detailRef.current?.activeStreams ?? {});
        applyRoomDetail(nodeId, { ...res.room, activeStreams: curStreams });
        applyRoomSummaryUpsert(nodeId, res.room);
      }
      return res;
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast.error(errorLabel(e));
      throw e;
    }
  }

  return {
    room,
    activeMembers,
    activeStreams,
    hasActiveStreams,
    canStartRound,
    memberById,
    enabledSpeakers,
    loading,
    loadError,
    submitting,
    judgingRound,
    hasPendingDraft,
    fetchRoom,
    applyMemberUpdate,
    toggleArchive,
    removeRoom,
    sendRound,
    controlRound,
    runJudge,
    stopSeat,
    summarizeReady,
    retrySeat,
    switchMemberAccount,
    toggleEvalMode,
    toggleStewardEnabled,
    selectStewardMember,
    approveConclusion,
    exportConclusion,
  };
}
