import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BotRecord, ThreadRecord } from "../../shared/protocol";

export interface AgyCheckpointEvent {
  acpSessionId: string;
  stepIndex: number;
  key: string;
  createdAt?: string;
}

export interface ThreadCompactTrackState {
  threadId: string;
  botId: string;
  entryId: string;
  acpSessionId: string | null;
  seenCheckpointKeys: string[];
  explicitCompactCount: number;
  /** @deprecated Legacy field retained only for migrating persisted AGY pending counts on load. */
  pendingExplicitToReconcile?: number;
  pendingExplicitBySession?: Record<string, number>;
  inferredDropCount: number;
  lastInferredDropTurnRunId?: string | null;
  lastExplicitCompactTurnRunId?: string | null;
  lastPeakRatio: number;
  lastMeasuredRatio: number | null;
  lastMeasuredUsed: number | null;
  lastMeasuredSize: number | null;
  lastModelId: string | null;
  lastAccountKey: string | null;
  lastTurnRunId?: string | null;
  lastProcessInstanceId?: string | null;
  transcriptReadCursors?: Record<string, { offset: number; size: number }>;
  updatedAt: string;
}

const PROCESS_INSTANCE_ID = randomUUID();
export const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SAVE_DEBOUNCE_MS = 150;

interface CompactTrackingDiskState {
  version: 1;
  threads: Record<string, ThreadCompactTrackState>;
}

export interface BotMaintenanceDecision {
  action: "none" | "compact" | "rollover";
  reason:
    | "none"
    | "compact_trigger"
    | "post_compact_high_water"
    | "real_compact_limit_exceeded"
    | "fallback_high_water";
}

export function isAgyEntryId(entryId: string | null | undefined): boolean {
  if (!entryId) return false;
  const normalized = entryId.trim().toLowerCase();
  return normalized === "agy" || normalized === "antigravity" || normalized.startsWith("agy:");
}

export function defaultAgyBrainRoots(homeDir = os.homedir()): string[] {
  const homeDirs = new Set<string>([homeDir]);
  try {
    const pwHome = os.userInfo().homedir;
    if (pwHome) homeDirs.add(pwHome);
  } catch (err) {
    console.warn("[realCompactTracker] userInfo homedir lookup failed:", err);
  }
  const candidates: string[] = [];
  for (const dir of homeDirs) {
    candidates.push(path.join(dir, ".gemini", "antigravity-cli", "brain"));
    const homesDir = path.join(dir, ".local", "state", "lenny", "agy-cli-homes");
    try {
      if (fs.existsSync(homesDir)) {
        for (const entry of fs.readdirSync(homesDir, { withFileTypes: true })) {
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            candidates.push(path.join(homesDir, entry.name, ".gemini", "antigravity-cli", "brain"));
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[realCompactTracker] read agy homes failed:", homesDir, err);
      }
    }
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const dir of candidates) {
    try {
      const real = fs.realpathSync(dir);
      if (!seen.has(real)) {
        seen.add(real);
        resolved.push(real);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[realCompactTracker] realpath failed:", dir, err);
      }
    }
  }
  return resolved;
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function findAgyTranscriptFiles(acpSessionId: string, agyBrainRoots?: readonly string[]): string[] {
  if (!SAFE_SESSION_ID_RE.test(acpSessionId)) return [];
  const roots = agyBrainRoots ? [...agyBrainRoots] : defaultAgyBrainRoots();
  const files: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const candidates = [
      path.join(root, acpSessionId, ".system_generated", "logs", "transcript_full.jsonl"),
      path.join(root, acpSessionId, "transcript_full.jsonl"),
    ];
    for (const filePath of candidates) {
      try {
        const real = fs.realpathSync(filePath);
        if (seen.has(real)) continue;
        const st = fs.statSync(real);
        if (st.isFile()) {
          seen.add(real);
          files.push(real);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          console.warn("[realCompactTracker] inspect transcript failed:", filePath, err);
        }
      }
    }
  }
  return files;
}

const CHECKPOINT_MARKER = Buffer.from("CHECKPOINT", "utf8");

function processCheckpointLineBuf(
  lineBuf: Buffer,
  acpSessionId: string,
  filePath: string,
  byKey: Map<string, AgyCheckpointEvent>,
  isTrailingPartial: boolean,
): void {
  if (!lineBuf.length || !lineBuf.includes(CHECKPOINT_MARKER)) return;
  const line = lineBuf.toString("utf8").replace(/\r$/, "");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch (err) {
    if (!isTrailingPartial && line.trim().startsWith("{")) {
      console.warn("[realCompactTracker] skip malformed CHECKPOINT line:", filePath, err);
    }
    return;
  }
  if (parsed.type !== "CHECKPOINT" || parsed.status !== "DONE") return;
  const stepIndex = parsed.step_index;
  if (typeof stepIndex !== "number" || !Number.isInteger(stepIndex) || stepIndex < 0) return;
  const key = `${acpSessionId}:${stepIndex}`;
  if (!byKey.has(key)) {
    byKey.set(key, {
      acpSessionId,
      stepIndex,
      key,
      ...(typeof parsed.created_at === "string" ? { createdAt: parsed.created_at } : {}),
    });
  }
}

function scanAgyTranscriptFile(
  filePath: string,
  acpSessionId: string,
  byKey: Map<string, AgyCheckpointEvent>,
  cursors?: Record<string, { offset: number; size: number }>,
  chunkBytes = TRANSCRIPT_READ_CHUNK_BYTES,
): void {
  const effectiveChunkBytes = Math.max(1024, Math.floor(chunkBytes));
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return;
    const prev = cursors?.[filePath];
    let fileOffset = prev && prev.offset >= 0 && prev.offset <= st.size ? prev.offset : 0;
    if (fileOffset >= st.size) return;

    const allocSize = Math.min(effectiveChunkBytes, st.size - fileOffset);
    const chunkBuf = Buffer.allocUnsafe(allocSize);
    let carry: Buffer = Buffer.alloc(0);
    let consumedOffset = fileOffset;

    while (fileOffset < st.size) {
      const toRead = Math.min(chunkBuf.length, st.size - fileOffset);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, fileOffset);
      if (n <= 0) break;
      fileOffset += n;
      const slice = chunkBuf.subarray(0, n);
      let pos = 0;
      for (;;) {
        const nl = slice.indexOf(0x0a, pos);
        if (nl < 0) break;
        const part = slice.subarray(pos, nl);
        const lineBuf = carry.length > 0 ? Buffer.concat([carry, part]) : part;
        consumedOffset += lineBuf.length + 1;
        carry = Buffer.alloc(0);
        processCheckpointLineBuf(lineBuf, acpSessionId, filePath, byKey, false);
        pos = nl + 1;
      }
      if (pos < n) {
        const rem = slice.subarray(pos, n);
        carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
      }
    }

    if (carry.length > 0) {
      // Parse a trailing complete single-line JSON without advancing cursor past an unterminated line.
      processCheckpointLineBuf(carry, acpSessionId, filePath, byKey, true);
    }
    if (cursors) {
      cursors[filePath] = { offset: consumedOffset, size: st.size };
    }
  } catch (err) {
    console.warn("[realCompactTracker] read transcript failed:", filePath, err);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn("[realCompactTracker] close transcript fd failed:", filePath, closeErr);
      }
    }
  }
}

/**
 * Read real AGY `CHECKPOINT` (`status === "DONE"`) completion events from `transcript_full.jsonl`
 * using fixed-size chunked reads to avoid large buffer allocations on growing logs.
 * Deduplicates strictly by `(acpSessionId, step_index)`.
 */
export function readAgyCheckpointEvents(
  acpSessionId: string | null | undefined,
  opts?: {
    agyBrainRoots?: readonly string[];
    cursors?: Record<string, { offset: number; size: number }>;
    chunkBytes?: number;
  },
): AgyCheckpointEvent[] {
  if (!acpSessionId) return [];
  const files = findAgyTranscriptFiles(acpSessionId, opts?.agyBrainRoots);
  if (!files.length) return [];
  const byKey = new Map<string, AgyCheckpointEvent>();
  for (const filePath of files) {
    scanAgyTranscriptFile(filePath, acpSessionId, byKey, opts?.cursors, opts?.chunkBytes);
  }
  return [...byKey.values()].sort((a, b) => a.stepIndex - b.stepIndex);
}

/**
 * Decide maintenance action strictly following the two cross-turn rollover triggers:
 * 1. Real cumulative compacts in this active window already reached `maxNativeCompacts + 1`
 *    -> rollover immediately at the next safe point even if current ratio dropped back low.
 * 2. Real cumulative compacts reached `maxNativeCompacts` and current ratio >= `highWaterRolloverRatio`
 *    -> rollover.
 * 3. Otherwise, if native compact is available and count < `maxNativeCompacts` and ratio >= `compactTriggerRatio`
 *    -> compact.
 * 4. Otherwise, if native compact is unavailable and ratio >= `highWaterRolloverRatio`
 *    -> fallback rollover.
 */
export function decideBotMaintenanceAction(opts: {
  bot: Pick<BotRecord, "maxNativeCompacts" | "compactTriggerRatio">;
  effectiveCompactCount: number;
  ratio: number;
  highWaterRolloverRatio: number;
  canCompact: boolean;
}): BotMaintenanceDecision {
  const { bot, effectiveCompactCount, ratio, highWaterRolloverRatio, canCompact } = opts;
  const maxCompacts = Math.max(0, bot.maxNativeCompacts);
  if (effectiveCompactCount >= maxCompacts + 1) {
    return { action: "rollover", reason: "real_compact_limit_exceeded" };
  }
  if (effectiveCompactCount >= maxCompacts && ratio >= highWaterRolloverRatio) {
    return { action: "rollover", reason: "post_compact_high_water" };
  }
  if (canCompact && effectiveCompactCount < maxCompacts && ratio >= bot.compactTriggerRatio) {
    return { action: "compact", reason: "compact_trigger" };
  }
  if (!canCompact && ratio >= highWaterRolloverRatio) {
    return { action: "rollover", reason: "fallback_high_water" };
  }
  return { action: "none", reason: "none" };
}

export class BotCompactTracker {
  private readonly filePath: string;
  private readonly agyBrainRoots?: readonly string[];
  private readonly saveDebounceMs: number;
  private state: CompactTrackingDiskState;
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: string, opts?: { agyBrainRoots?: readonly string[]; saveDebounceMs?: number }) {
    this.filePath = path.join(root, "compact-tracking.json");
    this.agyBrainRoots = opts?.agyBrainRoots;
    this.saveDebounceMs =
      typeof opts?.saveDebounceMs === "number" && Number.isFinite(opts.saveDebounceMs) && opts.saveDebounceMs >= 0
        ? opts.saveDebounceMs
        : DEFAULT_SAVE_DEBOUNCE_MS;
    this.state = this.load();
  }

  private load(): CompactTrackingDiskState {
    try {
      if (!fs.existsSync(this.filePath)) return { version: 1, threads: {} };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<CompactTrackingDiskState>;
      if (parsed && parsed.version === 1 && parsed.threads && typeof parsed.threads === "object") {
        return { version: 1, threads: { ...parsed.threads } };
      }
    } catch (error) {
      console.warn("[BotCompactTracker] load failed, starting fresh:", error);
    }
    return { version: 1, threads: {} };
  }

  private saveNow(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveDebounceMs <= 0) {
      this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.flush();
      } catch (err) {
        console.warn("[BotCompactTracker] coalesced save failed:", err);
      }
    }, this.saveDebounceMs);
    this.saveTimer.unref?.();
  }

  /** Immediately flush any pending coalesced tracking state changes to disk (for rollover / shutdown). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.saveNow();
    this.dirty = false;
  }

  private ensureEntry(
    thread: Pick<ThreadRecord, "threadId" | "botId" | "entryId" | "acpSessionId" | "modelId">,
    botId: string,
    turnRunId?: string | null,
  ): ThreadCompactTrackState {
    const existing = this.state.threads[thread.threadId];
    if (existing) {
      if (!existing.pendingExplicitBySession) {
        existing.pendingExplicitBySession = {};
      }
      if ((existing.pendingExplicitToReconcile ?? 0) > 0) {
        if (existing.acpSessionId && isAgyEntryId(existing.entryId)) {
          existing.pendingExplicitBySession[existing.acpSessionId] =
            (existing.pendingExplicitBySession[existing.acpSessionId] ?? 0) + (existing.pendingExplicitToReconcile ?? 0);
        }
        // Always clear legacy cross-turn deduction counter so non-AGY turns can never swallow future compactions.
        existing.pendingExplicitToReconcile = 0;
      }
      if (!existing.transcriptReadCursors) existing.transcriptReadCursors = {};
      if (thread.acpSessionId && existing.acpSessionId !== thread.acpSessionId) {
        // Underlying session switched within the same active thread: reset peak ratio so a fresh session drop isn't misread as compaction.
        existing.acpSessionId = thread.acpSessionId;
        existing.lastPeakRatio = 0;
        existing.lastMeasuredRatio = null;
        existing.lastMeasuredUsed = null;
        existing.lastInferredDropTurnRunId = null;
        existing.lastExplicitCompactTurnRunId = null;
      }
      // Across process restarts or distinct turnRunIds, clear non-AGY intra-turn baseline so stale peaks or same-turn dedup markers never cross turns.
      if (existing.lastProcessInstanceId !== PROCESS_INSTANCE_ID) {
        existing.lastProcessInstanceId = PROCESS_INSTANCE_ID;
        if (!isAgyEntryId(thread.entryId)) {
          existing.lastPeakRatio = 0;
          existing.lastMeasuredRatio = null;
          existing.lastMeasuredUsed = null;
          existing.lastInferredDropTurnRunId = null;
          existing.lastExplicitCompactTurnRunId = null;
        }
      }
      if (turnRunId && existing.lastTurnRunId !== turnRunId) {
        const hadPrevTurn = Boolean(existing.lastTurnRunId);
        existing.lastTurnRunId = turnRunId;
        if (!isAgyEntryId(thread.entryId)) {
          if (hadPrevTurn) {
            existing.lastPeakRatio = 0;
            existing.lastMeasuredRatio = null;
            existing.lastMeasuredUsed = null;
          }
          existing.lastInferredDropTurnRunId = null;
          existing.lastExplicitCompactTurnRunId = null;
        }
      }
      existing.entryId = thread.entryId;
      return existing;
    }
    const created: ThreadCompactTrackState = {
      threadId: thread.threadId,
      botId,
      entryId: thread.entryId,
      acpSessionId: thread.acpSessionId ?? null,
      seenCheckpointKeys: [],
      explicitCompactCount: 0,
      pendingExplicitBySession: {},
      inferredDropCount: 0,
      lastInferredDropTurnRunId: null,
      lastExplicitCompactTurnRunId: null,
      lastPeakRatio: 0,
      lastMeasuredRatio: null,
      lastMeasuredUsed: null,
      lastMeasuredSize: null,
      lastModelId: thread.modelId ?? null,
      lastAccountKey: null,
      lastTurnRunId: turnRunId ?? null,
      lastProcessInstanceId: PROCESS_INSTANCE_ID,
      transcriptReadCursors: {},
      updatedAt: new Date().toISOString(),
    };
    this.state.threads[thread.threadId] = created;
    return created;
  }

  private effectiveCount(entry: ThreadCompactTrackState): number {
    if (isAgyEntryId(entry.entryId)) {
      const pendingBySession = Object.values(entry.pendingExplicitBySession ?? {}).reduce((sum, n) => sum + Math.max(0, n), 0);
      if (entry.acpSessionId || entry.seenCheckpointKeys.length > 0 || pendingBySession > 0) {
        return entry.seenCheckpointKeys.length + pendingBySession;
      }
      return entry.explicitCompactCount;
    }
    return entry.explicitCompactCount + entry.inferredDropCount;
  }

  private absorbAgyCheckpoints(entry: ThreadCompactTrackState, acpSessionId: string | null | undefined): boolean {
    if (!isAgyEntryId(entry.entryId) || !acpSessionId) return false;
    if (!entry.transcriptReadCursors) entry.transcriptReadCursors = {};
    if (!entry.pendingExplicitBySession) entry.pendingExplicitBySession = {};
    const events = readAgyCheckpointEvents(acpSessionId, {
      agyBrainRoots: this.agyBrainRoots,
      cursors: entry.transcriptReadCursors,
    });
    if (!events.length) return false;
    const seen = new Set(entry.seenCheckpointKeys);
    let changed = false;
    for (const ev of events) {
      if (seen.has(ev.key)) continue;
      seen.add(ev.key);
      entry.seenCheckpointKeys.push(ev.key);
      // Only reconcile pending explicit compacts that belong to THIS exact acpSessionId!
      const sessionPending = entry.pendingExplicitBySession[acpSessionId] ?? 0;
      if (sessionPending > 0) {
        entry.pendingExplicitBySession[acpSessionId] = sessionPending - 1;
        if (entry.pendingExplicitBySession[acpSessionId] <= 0) {
          delete entry.pendingExplicitBySession[acpSessionId];
        }
      }
      changed = true;
    }
    return changed;
  }

  /**
   * Observe a real measured usage reading during or at the end of a turn.
   * For non-AGY entries, detects an intra-window high-water cliff drop while excluding
   * model switch, account switch, session reset, missing measurements, and fresh threads.
   */
  observeUsageSample(opts: {
    thread: Pick<ThreadRecord, "threadId" | "botId" | "entryId" | "acpSessionId" | "modelId">;
    bot: Pick<BotRecord, "botId" | "compactTriggerRatio">;
    used: number | null | undefined;
    size: number | null | undefined;
    modelId?: string | null;
    accountKey?: string | null;
    turnRunId?: string | null;
  }): number {
    const { thread, bot, used, size, modelId, accountKey, turnRunId } = opts;
    const entry = this.ensureEntry(thread, bot.botId, turnRunId);
    let dirty = false;

    const effectiveModel = modelId ?? thread.modelId ?? null;
    const effectiveAccount = accountKey ?? null;
    const modelChanged = effectiveModel !== null && entry.lastModelId !== null && effectiveModel !== entry.lastModelId;
    const accountChanged = effectiveAccount !== null && entry.lastAccountKey !== null && effectiveAccount !== entry.lastAccountKey;

    if (modelChanged || accountChanged) {
      entry.lastModelId = effectiveModel;
      entry.lastAccountKey = effectiveAccount;
      entry.lastPeakRatio = 0;
      entry.lastMeasuredRatio = null;
      entry.lastMeasuredUsed = null;
      entry.lastMeasuredSize = null;
      dirty = true;
    } else {
      if (effectiveModel !== null && entry.lastModelId !== effectiveModel) {
        entry.lastModelId = effectiveModel;
        dirty = true;
      }
      if (effectiveAccount !== null && entry.lastAccountKey !== effectiveAccount) {
        entry.lastAccountKey = effectiveAccount;
        dirty = true;
      }
    }

    if (typeof used !== "number" || !Number.isFinite(used) || used <= 0 || typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
      // Missing, zero, or invalid measurement MUST clear stale peak so `46% -> 0/null -> 6%` never triggers a false drop!
      if (entry.lastPeakRatio !== 0 || entry.lastMeasuredRatio !== null) {
        entry.lastPeakRatio = 0;
        entry.lastMeasuredRatio = null;
        entry.lastMeasuredUsed = null;
        entry.lastMeasuredSize = null;
        dirty = true;
      }
      if (dirty) {
        entry.updatedAt = new Date().toISOString();
        this.scheduleSave();
      }
      return this.effectiveCount(entry);
    }

    const ratio = used / size;
    if (!isAgyEntryId(entry.entryId) && !modelChanged && !accountChanged) {
      const highThreshold = Math.max(0.25, Math.min(0.38, bot.compactTriggerRatio));
      const hadHighPeak = entry.lastPeakRatio >= highThreshold;
      const droppedByHalf = entry.lastPeakRatio > 0 && ratio <= entry.lastPeakRatio * 0.5;
      const droppedLow = ratio < 0.15;
      if (hadHighPeak && droppedByHalf && droppedLow) {
        // Dedup strictly within the exact same explicit turnRunId; never deduct across independent turns.
        const sameTurnExplicit = Boolean(turnRunId) && entry.lastExplicitCompactTurnRunId === turnRunId;
        if (sameTurnExplicit) {
          entry.lastExplicitCompactTurnRunId = null;
        } else {
          entry.inferredDropCount += 1;
          entry.lastInferredDropTurnRunId = turnRunId ?? entry.lastTurnRunId ?? "__current_turn__";
        }
        entry.lastPeakRatio = ratio;
        dirty = true;
      } else if (ratio > entry.lastPeakRatio) {
        entry.lastPeakRatio = ratio;
        dirty = true;
      }
    } else if (ratio > entry.lastPeakRatio) {
      entry.lastPeakRatio = ratio;
      dirty = true;
    }

    if (entry.lastMeasuredRatio !== ratio || entry.lastMeasuredUsed !== used || entry.lastMeasuredSize !== size) {
      entry.lastMeasuredRatio = ratio;
      entry.lastMeasuredUsed = used;
      entry.lastMeasuredSize = size;
      dirty = true;
    }

    if (dirty) {
      entry.updatedAt = new Date().toISOString();
      this.scheduleSave();
    }
    return this.effectiveCount(entry);
  }

  /**
   * Record a Syn-initiated `/compact` completion without double-counting against AGY CHECKPOINT logs
   * or non-AGY drop detection within the same turnRunId (never deducting across independent turns).
   */
  recordExplicitCompact(opts: {
    thread: Pick<ThreadRecord, "threadId" | "botId" | "entryId" | "acpSessionId" | "modelId">;
    bot: Pick<BotRecord, "botId">;
    afterUsed?: number | null;
    usageSize?: number | null;
    turnRunId?: string | null;
  }): number {
    const { thread, bot, afterUsed, usageSize, turnRunId } = opts;
    const entry = this.ensureEntry(thread, bot.botId, turnRunId);
    if (isAgyEntryId(entry.entryId) && entry.acpSessionId) {
      entry.explicitCompactCount += 1;
      const beforeCount = entry.seenCheckpointKeys.length;
      this.absorbAgyCheckpoints(entry, entry.acpSessionId);
      const newlySeen = entry.seenCheckpointKeys.length - beforeCount;
      if (newlySeen <= 0) {
        // Key pending explicit compact strictly by acpSessionId so another session's CHECKPOINT never cancels it.
        if (!entry.pendingExplicitBySession) entry.pendingExplicitBySession = {};
        entry.pendingExplicitBySession[entry.acpSessionId] = (entry.pendingExplicitBySession[entry.acpSessionId] ?? 0) + 1;
      }
    } else if (!isAgyEntryId(entry.entryId)) {
      // Reconcile ONLY if a cliff-drop was inferred in this EXACT same turnRunId.
      const currentOpKey = turnRunId ?? entry.lastTurnRunId ?? "__current_turn__";
      const sameTurnInferred =
        Boolean(entry.lastInferredDropTurnRunId) && entry.lastInferredDropTurnRunId === currentOpKey;
      if (sameTurnInferred) {
        entry.lastInferredDropTurnRunId = null;
        entry.lastExplicitCompactTurnRunId = null;
      } else {
        entry.explicitCompactCount += 1;
        // Record explicit turnRunId only when explicitly supplied, so an untagged call never swallows a later turn.
        entry.lastExplicitCompactTurnRunId = turnRunId ? turnRunId : null;
      }
      // Treat zero/missing afterUsed strictly as missing measurement; reset peak so post-compact low reading never double-counts.
      if (
        typeof afterUsed === "number" &&
        Number.isFinite(afterUsed) &&
        afterUsed > 0 &&
        typeof usageSize === "number" &&
        Number.isFinite(usageSize) &&
        usageSize > 0
      ) {
        entry.lastPeakRatio = afterUsed / usageSize;
        entry.lastMeasuredRatio = entry.lastPeakRatio;
        entry.lastMeasuredUsed = afterUsed;
        entry.lastMeasuredSize = usageSize;
      } else {
        entry.lastPeakRatio = 0;
        entry.lastMeasuredRatio = null;
        entry.lastMeasuredUsed = null;
        entry.lastMeasuredSize = null;
      }
    } else {
      entry.explicitCompactCount += 1;
    }
    entry.updatedAt = new Date().toISOString();
    this.scheduleSave();
    return this.effectiveCount(entry);
  }

  /**
   * Synchronize real cumulative compact count for an active bot thread (called on turn settle
   * for ok / error / cancelled so late or mid-turn compactions are never lost across turns or restarts).
   */
  syncThreadCompactCount(opts: {
    thread: Pick<ThreadRecord, "threadId" | "botId" | "entryId" | "acpSessionId" | "modelId" | "usageUsed" | "usageSize">;
    bot: Pick<BotRecord, "botId" | "nativeCompactCount" | "compactTriggerRatio">;
    accountKey?: string | null;
    turnRunId?: string | null;
  }): number {
    const { thread, bot, accountKey, turnRunId } = opts;
    const entry = this.ensureEntry(thread, bot.botId, turnRunId);
    let dirty = false;

    if (isAgyEntryId(entry.entryId)) {
      if (this.absorbAgyCheckpoints(entry, thread.acpSessionId ?? entry.acpSessionId)) {
        dirty = true;
      }
    } else if (thread.usageSize != null && thread.usageSize > 0) {
      this.observeUsageSample({
        thread,
        bot,
        used: thread.usageUsed,
        size: thread.usageSize,
        modelId: thread.modelId,
        accountKey,
        turnRunId,
      });
    }

    if (dirty) {
      entry.updatedAt = new Date().toISOString();
      this.scheduleSave();
    }
    return Math.max(bot.nativeCompactCount, this.effectiveCount(entry));
  }

  clearThread(threadId: string | null | undefined): void {
    if (threadId && this.state.threads[threadId]) {
      delete this.state.threads[threadId];
      this.dirty = true;
    }
    this.flush();
  }

  getThreadState(threadId: string): ThreadCompactTrackState | undefined {
    return this.state.threads[threadId];
  }
}
