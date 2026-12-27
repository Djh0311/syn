import { z } from "zod";
import { withModuleFileLock, type ModuleStorage } from "../infra/gateway/moduleStorage";

export const SCHEDULE_CLAIMS_FILE = "schedule-claims.json";
export const MAX_SCHEDULE_CLAIMS = 500;
export const MAX_SCHEDULE_ISSUES = 200;

export const ScheduleClaimStatus = z.enum(["claimed", "started", "finished", "skipped", "missed"]);
export type ScheduleClaimStatus = z.infer<typeof ScheduleClaimStatus>;

export const ScheduleClaimRecord = z.object({
  claimKey: z.string().min(1),
  machineId: z.string().min(1),
  scheduleId: z.string().min(1),
  projectId: z.string().min(1),
  archiveEpoch: z.number().int().nonnegative(),
  scheduleRev: z.number().int().nonnegative(),
  timezone: z.string().min(1),
  slot: z.string().min(1),
  status: ScheduleClaimStatus,
  claimedAt: z.string().min(1),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  threadId: z.string().optional(),
  reason: z.string().optional(),
});
export type ScheduleClaimRecord = z.infer<typeof ScheduleClaimRecord>;

export const ScheduleIssueRecord = z.object({
  issueId: z.string().min(1),
  machineId: z.string().min(1),
  scheduleId: z.string().min(1),
  projectId: z.string().min(1),
  status: z.enum(["open", "resolved"]),
  kind: z.enum(["error", "missed"]),
  message: z.string(),
  missedSlots: z.array(z.string()).optional(),
  firstSeenAt: z.string().min(1),
  updatedAt: z.string().min(1),
  resolvedAt: z.string().optional(),
  resolvedByThreadId: z.string().optional(),
});
export type ScheduleIssueRecord = z.infer<typeof ScheduleIssueRecord>;

const ScheduleClaimsDocSchema = z.object({
  version: z.literal(1).default(1),
  claims: z.array(ScheduleClaimRecord).default([]),
  issues: z.record(z.string(), ScheduleIssueRecord).default({}),
});
type ScheduleClaimsDoc = z.infer<typeof ScheduleClaimsDocSchema>;

export function buildScheduleClaimKey(
  machineId: string,
  scheduleId: string,
  timezone: string,
  slot: string,
): string {
  return `${machineId}:${scheduleId}:${timezone}:${slot}`;
}

export function buildScheduleDedupeKey(
  machineId: string,
  scheduleId: string,
  timezone: string,
  slot: string,
): string {
  return `schedule:${machineId}:${scheduleId}:${timezone}:${slot}`;
}

export function buildScheduleIssueId(machineId: string, scheduleId: string): string {
  return `schedule-issue:${machineId}:${scheduleId}`;
}

export function buildScheduleErrorDedupKey(scheduleId: string): string {
  return `schedule-err:${scheduleId}`;
}

function emptyDoc(): ScheduleClaimsDoc {
  return { version: 1, claims: [], issues: {} };
}

function pruneDoc(doc: ScheduleClaimsDoc): ScheduleClaimsDoc {
  const claims =
    doc.claims.length > MAX_SCHEDULE_CLAIMS
      ? doc.claims.slice(doc.claims.length - MAX_SCHEDULE_CLAIMS)
      : doc.claims;
  const issueEntries = Object.entries(doc.issues);
  if (issueEntries.length <= MAX_SCHEDULE_ISSUES) {
    return { version: 1, claims, issues: doc.issues };
  }
  issueEntries.sort((a, b) => {
    if (a[1].status !== b[1].status) return a[1].status === "open" ? -1 : 1;
    return b[1].updatedAt.localeCompare(a[1].updatedAt);
  });
  return {
    version: 1,
    claims,
    issues: Object.fromEntries(issueEntries.slice(0, MAX_SCHEDULE_ISSUES)),
  };
}

export interface ClaimSlotInput {
  machineId: string;
  scheduleId: string;
  projectId: string;
  archiveEpoch: number;
  scheduleRev: number;
  timezone: string;
  slot: string;
  status?: "claimed" | "skipped";
  reason?: string;
  claimedAt?: string;
}

export interface RecordIssueInput {
  machineId: string;
  scheduleId: string;
  projectId: string;
  kind: "error" | "missed";
  message: string;
  missedSlots?: string[];
  at?: string;
}

export class ScheduleClaimStore {
  constructor(
    private readonly storage: ModuleStorage,
    private readonly fileName = SCHEDULE_CLAIMS_FILE,
  ) {}

  private readUnlocked(): { doc: ScheduleClaimsDoc; corrupted: boolean } {
    try {
      const existing = this.storage.readJson(this.fileName, ScheduleClaimsDocSchema);
      if (existing === undefined) {
        return { doc: emptyDoc(), corrupted: false };
      }
      return { doc: existing, corrupted: false };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return { doc: emptyDoc(), corrupted: false };
      }
      console.warn(
        `[scheduleClaims] 读取 ${this.fileName} 失败（文件损坏或读取异常，code=${code ?? "PARSE_OR_SCHEMA_ERROR"}），拒绝用空文档覆写原文件:`,
        error,
      );
      return { doc: emptyDoc(), corrupted: true };
    }
  }

  private mutate<T>(fn: (doc: ScheduleClaimsDoc, corrupted: boolean) => { changed: boolean; result: T }): T {
    return withModuleFileLock(this.storage, this.fileName, () => {
      const { doc, corrupted } = this.readUnlocked();
      const { changed, result } = fn(doc, corrupted);
      if (changed) {
        if (corrupted) {
          console.warn(
            `[scheduleClaims] 跳过覆写 ${this.fileName}：检测到历史文件损坏或读取异常，保留原文件等待排查`,
          );
        } else {
          this.storage.writeJson(this.fileName, pruneDoc(doc));
        }
      }
      return { value: result };
    }).value;
  }

  claimSlot(input: ClaimSlotInput): { claimed: boolean; corrupted: boolean; record: ScheduleClaimRecord } {
    const claimKey = buildScheduleClaimKey(input.machineId, input.scheduleId, input.timezone, input.slot);
    return this.mutate<{ claimed: boolean; corrupted: boolean; record: ScheduleClaimRecord }>((doc, corrupted) => {
      const existing = doc.claims.find((c) => c.claimKey === claimKey);
      if (existing) return { changed: false, result: { claimed: false, corrupted: false, record: existing } };
      const record: ScheduleClaimRecord = {
        claimKey,
        machineId: input.machineId,
        scheduleId: input.scheduleId,
        projectId: input.projectId,
        archiveEpoch: input.archiveEpoch,
        scheduleRev: input.scheduleRev,
        timezone: input.timezone,
        slot: input.slot,
        status: input.status ?? "claimed",
        claimedAt: input.claimedAt ?? new Date().toISOString(),
        ...(input.reason ? { reason: input.reason } : {}),
      };
      if (corrupted) {
        return { changed: false, result: { claimed: false, corrupted: true, record } };
      }
      doc.claims.push(record);
      return { changed: true, result: { claimed: true, corrupted: false, record } };
    });
  }

  recordMissedSlot(
    input: Omit<ClaimSlotInput, "status">,
  ): { recorded: boolean; corrupted: boolean; record: ScheduleClaimRecord } {
    const claimKey = buildScheduleClaimKey(input.machineId, input.scheduleId, input.timezone, input.slot);
    return this.mutate<{ recorded: boolean; corrupted: boolean; record: ScheduleClaimRecord }>((doc, corrupted) => {
      const existing = doc.claims.find((c) => c.claimKey === claimKey);
      if (existing) return { changed: false, result: { recorded: false, corrupted: false, record: existing } };
      const record: ScheduleClaimRecord = {
        claimKey,
        machineId: input.machineId,
        scheduleId: input.scheduleId,
        projectId: input.projectId,
        archiveEpoch: input.archiveEpoch,
        scheduleRev: input.scheduleRev,
        timezone: input.timezone,
        slot: input.slot,
        status: "missed",
        claimedAt: input.claimedAt ?? new Date().toISOString(),
        reason: input.reason ?? "missed_window_gt_10m",
      };
      if (corrupted) {
        return { changed: false, result: { recorded: false, corrupted: true, record } };
      }
      doc.claims.push(record);
      return { changed: true, result: { recorded: true, corrupted: false, record } };
    });
  }

  markStarted(claimKey: string, threadId: string, startedAt = new Date().toISOString()): ScheduleClaimRecord | null {
    return this.mutate((doc) => {
      const target = doc.claims.find((c) => c.claimKey === claimKey);
      if (!target) return { changed: false, result: null };
      target.status = "started";
      target.startedAt = startedAt;
      target.threadId = threadId;
      return { changed: true, result: { ...target } };
    });
  }

  markSkipped(claimKey: string, reason: string, finishedAt = new Date().toISOString()): ScheduleClaimRecord | null {
    return this.mutate((doc) => {
      const target = doc.claims.find((c) => c.claimKey === claimKey);
      if (!target) return { changed: false, result: null };
      target.status = "skipped";
      target.finishedAt = finishedAt;
      target.reason = reason;
      return { changed: true, result: { ...target } };
    });
  }

  markFinished(
    match: { claimKey?: string; scheduleId?: string; threadId?: string },
    status: "finished" | "skipped" = "finished",
    reason?: string,
    finishedAt = new Date().toISOString(),
  ): ScheduleClaimRecord | null {
    return this.mutate((doc) => {
      let target: ScheduleClaimRecord | undefined;
      if (match.claimKey) {
        target = doc.claims.find((c) => c.claimKey === match.claimKey);
      } else if (match.threadId) {
        for (let i = doc.claims.length - 1; i >= 0; i--) {
          if (doc.claims[i]?.threadId === match.threadId) {
            target = doc.claims[i];
            break;
          }
        }
      } else if (match.scheduleId) {
        for (let i = doc.claims.length - 1; i >= 0; i--) {
          const item = doc.claims[i];
          if (item?.scheduleId === match.scheduleId && (item.status === "started" || item.status === "claimed")) {
            target = item;
            break;
          }
        }
      }
      if (!target) return { changed: false, result: null };
      target.status = status;
      target.finishedAt = finishedAt;
      if (reason !== undefined) target.reason = reason;
      return { changed: true, result: { ...target } };
    });
  }

  recordIssue(input: RecordIssueInput): ScheduleIssueRecord {
    const issueId = buildScheduleIssueId(input.machineId, input.scheduleId);
    const at = input.at ?? new Date().toISOString();
    return this.mutate((doc) => {
      const existing = doc.issues[issueId];
      const mergedSlots =
        input.missedSlots && input.missedSlots.length > 0
          ? Array.from(new Set([...(existing?.status === "open" ? existing.missedSlots ?? [] : []), ...input.missedSlots])).slice(-50)
          : existing?.status === "open"
            ? existing.missedSlots
            : undefined;
      const next: ScheduleIssueRecord = {
        issueId,
        machineId: input.machineId,
        scheduleId: input.scheduleId,
        projectId: input.projectId,
        status: "open",
        kind: input.kind,
        message: input.message,
        ...(mergedSlots && mergedSlots.length > 0 ? { missedSlots: mergedSlots } : {}),
        firstSeenAt: existing?.status === "open" ? existing.firstSeenAt : at,
        updatedAt: at,
      };
      doc.issues[issueId] = next;
      return { changed: true, result: { ...next } };
    });
  }

  resolveIssue(
    machineId: string,
    scheduleId: string,
    threadId?: string,
    resolvedAt = new Date().toISOString(),
  ): ScheduleIssueRecord | null {
    const issueId = buildScheduleIssueId(machineId, scheduleId);
    return this.mutate((doc) => {
      const existing = doc.issues[issueId];
      if (!existing || existing.status === "resolved") return { changed: false, result: existing ?? null };
      const next: ScheduleIssueRecord = {
        ...existing,
        status: "resolved",
        updatedAt: resolvedAt,
        resolvedAt,
        ...(threadId ? { resolvedByThreadId: threadId } : {}),
      };
      doc.issues[issueId] = next;
      return { changed: true, result: { ...next } };
    });
  }

  reconcileStaleClaims(params: {
    machineId: string;
    cutoffSlot: string;
    cutoffSlotForTimezone?: (timezone: string) => string;
    hasPendingJob?: (dedupeKey: string) => boolean;
    finishedAt?: string;
  }): ScheduleClaimRecord[] {
    const at = params.finishedAt ?? new Date().toISOString();
    return this.mutate<ScheduleClaimRecord[]>((doc) => {
      const converted: ScheduleClaimRecord[] = [];
      for (const claim of doc.claims) {
        if (claim.machineId !== params.machineId || claim.status !== "claimed") continue;
        const cutoff = params.cutoffSlotForTimezone
          ? params.cutoffSlotForTimezone(claim.timezone)
          : params.cutoffSlot;
        if (claim.slot >= cutoff) continue;
        const dedupeKey = buildScheduleDedupeKey(claim.machineId, claim.scheduleId, claim.timezone, claim.slot);
        if (params.hasPendingJob?.(dedupeKey)) continue;
        claim.status = "missed";
        claim.finishedAt = at;
        claim.reason = "claimed_without_job_timeout";
        converted.push({ ...claim });
      }
      return { changed: converted.length > 0, result: converted };
    });
  }

  getClaim(claimKey: string): ScheduleClaimRecord | undefined {
    return withModuleFileLock(this.storage, this.fileName, () =>
      this.readUnlocked().doc.claims.find((c) => c.claimKey === claimKey),
    );
  }

  listClaims(scheduleId?: string): ScheduleClaimRecord[] {
    return withModuleFileLock(this.storage, this.fileName, () => {
      const claims = this.readUnlocked().doc.claims;
      return scheduleId ? claims.filter((c) => c.scheduleId === scheduleId) : claims;
    });
  }

  listIssues(scheduleId?: string): ScheduleIssueRecord[] {
    return withModuleFileLock(this.storage, this.fileName, () => {
      const issues = Object.values(this.readUnlocked().doc.issues);
      return scheduleId ? issues.filter((i) => i.scheduleId === scheduleId) : issues;
    });
  }
}
