import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import type { DiscussionRoom, RoomMember, SkippedArchivedRoomMember } from "../../shared/contracts/rooms";
import type { BotRecord } from "../../shared/protocol";
import { httpError, type IndexDb } from "../db";
import { getProjectArchiveInfo } from "../projectLifecycle";

export interface RoomArchiveGuardDeps {
  db?: IndexDb;
  findBot?: (botId: string) => BotRecord | undefined;
  checkBotExecution?: (botId: string) => void;
}

export interface FilterActiveRoomMembersResult {
  active: RoomMember[];
  skipped: SkippedArchivedRoomMember[];
  notice?: string;
}

/**
 * Preflight check ensuring the discussion room's bound target project exists and is not archived.
 */
export function assertRoomTargetProjectNotArchived(
  deps: RoomArchiveGuardDeps,
  room: DiscussionRoom,
  actionLabel = "发起本轮讨论",
): void {
  const targetPid = room.targetProjectId?.trim();
  if (!targetPid || !deps.db) return;
  const targetInfo = getProjectArchiveInfo(deps.db, targetPid);
  if (!targetInfo) {
    throw httpError(
      409,
      `讨论组绑定的目标项目（${targetPid}）不存在或已删除，无法${actionLabel}，请在讨论组设置中重新绑定有效项目`,
      { code: "ROOM_TARGET_PROJECT_UNAVAILABLE", projectId: targetPid },
    );
  }
  if (targetInfo.archived) {
    throw httpError(
      409,
      `讨论组绑定的目标项目「${targetInfo.name}」已归档，无法${actionLabel}，请先取消项目归档或在讨论组设置中改绑项目`,
      { code: "ROOM_TARGET_PROJECT_ARCHIVED", projectId: targetInfo.projectId },
    );
  }
}

function getArchivedMemberReason(
  deps: RoomArchiveGuardDeps,
  member: RoomMember,
): string | null {
  if (!member.botId) return null;

  if (deps.findBot) {
    const bot = deps.findBot(member.botId);
    if (!bot) return null;
    if (isExpertSubagentBot(bot)) return "常驻专家不可加入讨论组";
    if (bot.archived) {
      const projInfo = bot.projectId && deps.db ? getProjectArchiveInfo(deps.db, bot.projectId) : undefined;
      if (projInfo?.archived) {
        const stateLabel = projInfo.archiveState === "archiving" ? "正在归档中" : "已归档";
        return `所属项目「${projInfo.name}」${stateLabel}`;
      }
      return "助手已归档";
    }
    if (bot.projectId && deps.db) {
      const projInfo = getProjectArchiveInfo(deps.db, bot.projectId);
      if (projInfo?.archived) {
        const stateLabel = projInfo.archiveState === "archiving" ? "正在归档中" : "已归档";
        return `绑定项目「${projInfo.name}」${stateLabel}`;
      }
    }
    return null;
  }

  if (deps.checkBotExecution) {
    try {
      deps.checkBotExecution(member.botId);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === "PROJECT_ARCHIVED" || code === "PROJECT_ARCHIVING" || /归档/.test(msg)) {
        return msg;
      }
    }
  }

  return null;
}

/**
 * Filter archived members out of a conversational round instead of failing the entire round.
 * Still enforces target project availability/archive checks via `assertRoomTargetProjectNotArchived`.
 */
export function filterActiveRoomMembers(
  deps: RoomArchiveGuardDeps,
  room: DiscussionRoom,
  members: readonly RoomMember[],
  actionLabel = "发起本轮讨论",
): FilterActiveRoomMembersResult {
  assertRoomTargetProjectNotArchived(deps, room, actionLabel);

  const active: RoomMember[] = [];
  const skipped: SkippedArchivedRoomMember[] = [];
  const seen = new Set<string>();

  for (const member of members) {
    if (member.enabled === false || seen.has(member.memberId)) continue;
    seen.add(member.memberId);

    const reason = getArchivedMemberReason(deps, member);
    if (reason) {
      skipped.push({ memberId: member.memberId, label: member.label, reason });
    } else {
      active.push(member);
    }
  }

  const notice =
    skipped.length > 0
      ? `已跳过 ${skipped.length} 位已归档成员：${skipped.map((m) => `「${m.label}」（${m.reason}）`).join("、")}`
      : undefined;

  return {
    active,
    skipped,
    ...(notice ? { notice } : {}),
  };
}

export function resolveRunnableRoomParticipants(
  deps: RoomArchiveGuardDeps,
  room: DiscussionRoom,
  members: readonly RoomMember[],
  opts: { includeSteward?: boolean; stewardMember?: RoomMember; actionLabel?: string } = {},
): FilterActiveRoomMembersResult {
  const actionLabel = opts.actionLabel ?? "发起本轮讨论";
  const filtered = filterActiveRoomMembers(deps, room, members, actionLabel);
  if (filtered.active.length === 0 && !opts.includeSteward) {
    const blocked = filtered.skipped.map((m) => `「${m.label}」（${m.reason}）`);
    throw httpError(
      409,
      blocked.length > 0
        ? `无法${actionLabel}，以下成员暂不可用：${blocked.join("、")}。请先处理对应助手或项目状态，或在讨论组设置中替换/移除成员后再试。`
        : `无法${actionLabel}，本轮无可用活跃成员。`,
      { code: "ROOM_MEMBER_ARCHIVED" },
    );
  }
  if (opts.includeSteward && opts.stewardMember) {
    assertRoomRoundNotArchived(deps, room, [opts.stewardMember], actionLabel);
  }
  return filtered;
}

/**
 * Strict preflight archive guard for single-target room actions (retry seat, judge, steward synthesis).
 * Fails fast with a clear 409 message if the target project or any specified member is archived.
 */
export function assertRoomRoundNotArchived(
  deps: RoomArchiveGuardDeps,
  room: DiscussionRoom,
  members: readonly RoomMember[],
  actionLabel = "发起本轮讨论",
): void {
  assertRoomTargetProjectNotArchived(deps, room, actionLabel);

  const blocked: string[] = [];
  let hasArchivedBlock = false;
  const seen = new Set<string>();
  for (const member of members) {
    if (member.enabled === false || !member.botId || seen.has(member.memberId)) continue;
    seen.add(member.memberId);

    const reason = getArchivedMemberReason(deps, member);
    if (reason) {
      hasArchivedBlock = true;
      blocked.push(`「${member.label}」（${reason}）`);
    }
  }

  if (blocked.length > 0) {
    throw httpError(
      409,
      `无法${actionLabel}，以下成员暂不可用：${blocked.join("、")}。请先处理对应助手或项目状态，或在讨论组设置中替换/移除成员后再试。`,
      { code: hasArchivedBlock ? "ROOM_MEMBER_ARCHIVED" : "ROOM_MEMBER_UNAVAILABLE" },
    );
  }
}
