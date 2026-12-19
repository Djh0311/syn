import type {
  ActiveRoomMemberStream,
  RoomMember,
  RoomMessage,
  RoomMode,
} from "../../../../shared/contracts/rooms";
import { stripModelEffortSuffix } from "../../../../shared/modelIdentity";
import type { AcpEntryDescriptor } from "../../../../shared/protocol";
import { ThreadBrandIcon } from "../../../widgets/BrandIcons";
import { entryDisplayName } from "../../../widgets/ChatCore/ModelPicker";
import { cn } from "../../../ui";

export interface RoomRoundGroup {
  roundId: string;
  mode: RoomMode;
  createdAt: string;
  user?: RoomMessage;
  answers: RoomMessage[];
  judges: RoomMessage[];
  stewards?: RoomMessage[];
  mentions: RoomMessage[];
  reveals?: RoomMessage[];
  approvals?: RoomMessage[];
}

export interface RoomMentionCandidate {
  id: string;
  label: string;
  insert: string;
  description: string;
  entryId?: string;
  modelId?: string;
}

const EFFORT_LABELS: Record<string, string> = {
  default: "默认",
  none: "关闭",
  minimal: "极速",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "极限",
  ultra: "极致",
};

export const DEFAULT_EFFORT_OPTIONS = ["default", "low", "medium", "high", "xhigh", "max"] as const;

export function roomModelEffort(entry: AcpEntryDescriptor | undefined, modelId?: string | null, effort?: string | null) {
  if (!modelId) return effort;
  return entry?.models.find(m => m.modelId === modelId)?.variantEffort ?? effort ?? stripModelEffortSuffix(modelId).effort;
}

export function formatEffortLabel(effort?: string | null): string {
  if (!effort) return "默认";
  const key = effort.trim().toLowerCase();
  return EFFORT_LABELS[key] ?? effort;
}

export function formatRoomLatency(ms?: number): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function shortModelLabel(entry: AcpEntryDescriptor | undefined, modelId?: string | null): string {
  if (!modelId) return entry ? `${entryDisplayName(entry)} 默认` : "默认模型";
  const found = entry?.models.find((m) => m.modelId === modelId);
  if (found?.familyName) return found.familyName;
  if (found?.name) return found.name;
  const tail = modelId.split("/").pop() ?? modelId;
  return tail.split(":").pop() ?? tail;
}

export function resolveEntryLabel(entriesById: ReadonlyMap<string, AcpEntryDescriptor>, entryId?: string): string {
  if (!entryId) return "未知";
  const entry = entriesById.get(entryId);
  return entryDisplayName(entry ?? { id: entryId, label: entryId });
}

export function groupMessagesByRound(messages: readonly RoomMessage[]): RoomRoundGroup[] {
  const map = new Map<string, RoomRoundGroup>();
  for (const msg of messages) {
    let grp = map.get(msg.roundId);
    if (!grp) {
      grp = {
        roundId: msg.roundId,
        mode: msg.mode,
        createdAt: msg.createdAt,
        answers: [],
        judges: [],
        stewards: [],
        mentions: [],
        reveals: [],
        approvals: [],
      };
      map.set(msg.roundId, grp);
    }
    if (msg.kind === "user") grp.user = msg;
    else if (msg.kind === "blind_answer") grp.answers.push(msg);
    else if (msg.kind === "judge_summary") grp.judges.push(msg);
    else if (msg.kind === "steward_summary") (grp.stewards ??= []).push(msg);
    else if (msg.kind === "mention_reply") grp.mentions.push(msg);
    else if (msg.kind === "blind_reveal") (grp.reveals ??= []).push(msg);
    else if (msg.kind === "conclusion_approved") (grp.approvals ??= []).push(msg);
  }
  return Array.from(map.values());
}

export function detectMentionQuery(text: string, cursor: number): { start: number; end: number; query: string } | null {
  const head = text.slice(0, cursor);
  const match = /(?:^|[\s,，;；:：(（\[【"'])@([^\s@]*)$/.exec(head);
  if (!match) return null;
  const atIndex = head.lastIndexOf("@");
  return atIndex < 0 ? null : { start: atIndex, end: cursor, query: match[1] ?? "" };
}

export function extractMentionedMemberIds(members: readonly RoomMember[], prompt: string): {
  mentionsAll: boolean;
  memberIds: string[];
} {
  const mentionsAll = /(?:^|[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》])@(?:all|全体成员|全体)(?=$|[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》])/i.test(prompt);
  const selected = new Set<string>();
  const candidates = members
    .flatMap((m) => [
      { key: m.label.trim(), memberId: m.memberId },
      { key: m.memberId.trim(), memberId: m.memberId },
    ])
    .filter((c) => c.key.length > 0)
    .sort((a, b) => b.key.length - a.key.length);

  for (let i = 0; i < prompt.length; i++) {
    if (prompt[i] !== "@") continue;
    if (i > 0 && !/[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/.test(prompt[i - 1])) continue;
    const afterLower = prompt.slice(i + 1).toLowerCase();
    for (const cand of candidates) {
      if (!afterLower.startsWith(cand.key.toLowerCase())) continue;
      const nextCh = afterLower[cand.key.length];
      if (nextCh === undefined || /[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/.test(nextCh)) {
        selected.add(cand.memberId);
        break;
      }
    }
  }
  return {
    mentionsAll,
    memberIds: members.filter((m) => selected.has(m.memberId)).map((m) => m.memberId),
  };
}

export function buildOptimisticStreams(
  roundId: string,
  members: readonly RoomMember[],
  kind: ActiveRoomMemberStream["kind"],
  opts?: { masked?: boolean },
): ActiveRoomMemberStream[] {
  const now = new Date().toISOString();
  return members.map((m) => ({
    roundId,
    memberId: m.memberId,
    memberLabel: m.label,
    kind,
    entryId: m.entryId,
    ...(m.modelId ? { modelId: m.modelId } : {}),
    ...(m.effort ? { effort: m.effort } : {}),
    ...(opts?.masked ? { masked: true } : {}),
    phase: "started",
    content: "",
    seq: 0,
    startedAt: now,
  }));
}

/** Micro avatar grid showing up to 6 room members' brand icons (2×2 for <=4, 3×2 for 5–6). */
export function RoomGroupAvatar({
  members,
  className,
}: {
  members: readonly Pick<RoomMember, "memberId" | "entryId" | "modelId">[];
  className?: string;
}) {
  const shown = members.slice(0, 6);
  const compactSix = shown.length > 4;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "grid size-7 shrink-0 grid-rows-2 gap-0.5 rounded-lg border border-border bg-secondary p-0.5",
        compactSix ? "grid-cols-3" : "grid-cols-2",
        className,
      )}
    >
      {shown.map((m) => (
        <span
          key={m.memberId}
          className="grid place-items-center overflow-hidden rounded-[3px] bg-card"
        >
          <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId} className={compactSix ? "size-2" : "size-2.5"} />
        </span>
      ))}
    </div>
  );
}
