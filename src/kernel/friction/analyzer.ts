import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { withModuleFileLock } from "../moduleHost";
import {
  sanitizeFrictionNote,
  validPathPart,
  validTestId,
  validViewId,
} from "../../shared/uxSensorSchema";

export const FRICTION_SUGGESTION_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days hard cap
const LOOKBACK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_FILE = "suggestions-state.json";
const MARKS_FILE = "marks.jsonl";
const MAX_STORED_SUGGESTIONS = 50;
const MAX_JSONL_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_MARKS_FILE_BYTES = 2 * 1024 * 1024;

export const FrictionMarkInputSchema = z.object({
  view: z.string().regex(validViewId).default("chat"),
  trigger: z.enum(["hotkey", "button"]).default("hotkey"),
  note: z.string().max(400).nullable().optional(),
  testId: z.string().regex(validTestId).nullable().optional(),
  componentPath: z.array(z.string().regex(validPathPart)).max(6).default([]),
  ts_iso: z.string().datetime().optional(),
});
export type FrictionMarkInput = z.infer<typeof FrictionMarkInputSchema>;

export const FrictionEvidenceSchema = z.object({
  view: z.string(),
  target: z.string(),
  totalEvents: z.number().int().positive(),
  markCount: z.number().int().nonnegative(),
  passiveCount: z.number().int().nonnegative(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  sampleNotes: z.array(z.string()).max(5),
  eventKinds: z.array(z.string()),
});
export type FrictionEvidence = z.infer<typeof FrictionEvidenceSchema>;

export const FrictionSuggestionSchema = z.object({
  suggestionId: z.string().min(1),
  createdAt: z.string(),
  title: z.string().min(1),
  summary: z.string().min(1),
  evidence: FrictionEvidenceSchema,
});
export type FrictionSuggestion = z.infer<typeof FrictionSuggestionSchema>;

const SuggestionsStateSchema = z.object({
  version: z.literal(1).default(1),
  lastSuggestedAt: z.string().nullable().default(null),
  suggestions: z.array(FrictionSuggestionSchema).default([]),
});
type SuggestionsState = z.infer<typeof SuggestionsStateSchema>;

export const FrictionSuggestionsResponseSchema = z.object({
  suggestions: z.array(FrictionSuggestionSchema),
  lastSuggestedAt: z.string().nullable(),
  nextAllowedAt: z.string().nullable(),
  cadenceDays: z.number().int().positive(),
  maxPerWindow: z.literal(1),
});
export type FrictionSuggestionsResponse = z.infer<typeof FrictionSuggestionsResponseSchema>;

export const FrictionAnalyzeResultSchema = z.object({
  emitted: z.boolean(),
  throttled: z.boolean(),
  reason: z.enum(["emitted", "cadence_limit_3d", "insufficient_evidence"]),
  nextAllowedAt: z.string().nullable(),
  suggestion: FrictionSuggestionSchema.nullable(),
});
export type FrictionAnalyzeResult = z.infer<typeof FrictionAnalyzeResultSchema>;

interface RawFrictionRow {
  kind: "friction_mark" | "rage_click" | "dead_click" | "truncation";
  tsMs: number;
  tsIso: string;
  view: string;
  target: string;
  note: string | null;
}

function readStateOrQuarantine(
  storage: ReturnType<typeof createModuleStorage>,
  nowMs: number = Date.now(),
): SuggestionsState {
  try {
    return storage.readJson(STATE_FILE, SuggestionsStateSchema) ?? {
      version: 1,
      lastSuggestedAt: null,
      suggestions: [],
    };
  } catch {
    let raw = "";
    let mtimeMs: number | null = null;
    try {
      const fullPath = storage.resolve(STATE_FILE);
      if (fs.existsSync(fullPath)) {
        raw = fs.readFileSync(fullPath, "utf8");
        mtimeMs = fs.statSync(fullPath).mtimeMs;
        fs.renameSync(fullPath, `${fullPath}.corrupt-${Date.now()}.json`);
      }
    } catch {
      /* ignore quarantine error */
    }
    const m = /"lastSuggestedAt"\s*:\s*"([^"]+)"/.exec(raw);
    const recoveredIso =
      m && Number.isFinite(Date.parse(m[1]))
        ? new Date(Date.parse(m[1])).toISOString()
        : mtimeMs !== null && Number.isFinite(mtimeMs)
          ? new Date(Math.min(mtimeMs, nowMs)).toISOString()
          : null;
    const healed: SuggestionsState = {
      version: 1,
      lastSuggestedAt: recoveredIso,
      suggestions: [],
    };
    if (recoveredIso) {
      try {
        storage.writeJson(STATE_FILE, healed);
      } catch {
        /* ignore */
      }
    }
    return healed;
  }
}

function readBoundedTailUtf8(filePath: string, maxBytes: number): string {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size === 0) return "";
  if (st.size <= maxBytes) return fs.readFileSync(filePath, "utf8");
  const startOffset = st.size - maxBytes;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, startOffset);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const firstNewline = chunk.indexOf("\n");
    return firstNewline >= 0 ? chunk.slice(firstNewline + 1) : "";
  } finally {
    fs.closeSync(fd);
  }
}

function parseJsonlFile(filePath: string, sinceMs: number): RawFrictionRow[] {
  if (!fs.existsSync(filePath)) return [];
  const rows: RawFrictionRow[] = [];
  let text = "";
  try {
    text = readBoundedTailUtf8(filePath, MAX_JSONL_SCAN_BYTES);
  } catch {
    return rows;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const kind = parsed.kind;
    if (kind !== "friction_mark" && kind !== "rage_click" && kind !== "dead_click" && kind !== "truncation") {
      continue;
    }
    const tsIso = typeof parsed.ts_iso === "string" ? parsed.ts_iso : "";
    const tsMs = Date.parse(tsIso);
    if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
    const view = typeof parsed.view === "string" && validViewId.test(parsed.view) ? parsed.view : "ui";
    const testId = typeof parsed.testId === "string" && parsed.testId ? parsed.testId : null;
    const compPath = Array.isArray(parsed.componentPath)
      ? parsed.componentPath.filter((x): x is string => typeof x === "string").slice(0, 3)
      : [];
    const target = testId ?? (compPath.length ? compPath.join(">") : "page");
    const note = typeof parsed.note === "string" ? sanitizeFrictionNote(parsed.note) : null;
    rows.push({ kind, tsMs, tsIso: new Date(tsMs).toISOString(), view, target, note });
  }
  return rows;
}

export class FrictionAnalyzerService {
  private readonly storage;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.storage = createModuleStorage(dataDir, "ux-friction");
  }

  recordMark(rawInput: Partial<FrictionMarkInput> & { view?: string }): {
    ok: true;
    ts_iso: string;
    view: string;
    note: string | null;
  } {
    const parsed = FrictionMarkInputSchema.parse(rawInput ?? {});
    const tsIso = parsed.ts_iso ?? this.now().toISOString();
    const safeNote = sanitizeFrictionNote(parsed.note);
    const record = {
      kind: "friction_mark" as const,
      ts_iso: tsIso,
      view: parsed.view,
      trigger: parsed.trigger,
      testId: parsed.testId ?? null,
      componentPath: parsed.componentPath,
      note: safeNote,
    };
    withModuleFileLock(this.storage, MARKS_FILE, () => {
      const fullPath = this.storage.resolve(MARKS_FILE);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (st && st.size >= MAX_MARKS_FILE_BYTES) {
        const tail = readBoundedTailUtf8(fullPath, Math.floor(MAX_MARKS_FILE_BYTES / 2));
        fs.writeFileSync(fullPath, tail, { encoding: "utf8", mode: 0o600 });
      }
      fs.appendFileSync(fullPath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    });
    return { ok: true, ts_iso: tsIso, view: parsed.view, note: safeNote };
  }

  listSuggestions(): FrictionSuggestionsResponse {
    const state = withModuleFileLock(this.storage, STATE_FILE, () =>
      readStateOrQuarantine(this.storage, this.now().getTime()),
    );
    const parsedLast = state.lastSuggestedAt ? Date.parse(state.lastSuggestedAt) : Number.NaN;
    const validLast = Number.isFinite(parsedLast) ? new Date(parsedLast).toISOString() : null;
    const nextAllowedAt = Number.isFinite(parsedLast)
      ? new Date(parsedLast + FRICTION_SUGGESTION_INTERVAL_MS).toISOString()
      : null;
    return {
      suggestions: state.suggestions,
      lastSuggestedAt: validLast,
      nextAllowedAt,
      cadenceDays: 3,
      maxPerWindow: 1,
    };
  }

  /**
   * 5b-1: Analyzes local ux-friction.jsonl + marks.jsonl signals and emits AT MOST 1 evidence-backed
   * UX improvement suggestion per 3-day window (hard cadence cap regardless of mark volume).
   */
  analyzeAndSuggest(opts: { now?: Date } = {}): z.infer<typeof FrictionAnalyzeResultSchema> {
    const nowDt = opts.now ?? this.now();
    const nowMs = nowDt.getTime();
    const nowIso = nowDt.toISOString();

    // 1. Check 3-day cadence under lock WITHOUT scanning JSONL files inside the lock (F-090).
    const precheck = withModuleFileLock(this.storage, STATE_FILE, () => {
      const state = readStateOrQuarantine(this.storage, nowMs);
      const lastMs = state.lastSuggestedAt ? Date.parse(state.lastSuggestedAt) : Number.NaN;
      if (Number.isFinite(lastMs) && nowMs - lastMs < FRICTION_SUGGESTION_INTERVAL_MS) {
        return {
          throttled: true as const,
          lastMs,
        };
      }
      return { throttled: false as const, lastMs };
    });

    if (precheck.throttled) {
      return {
        emitted: false,
        throttled: true,
        reason: "cadence_limit_3d" as const,
        nextAllowedAt: new Date(precheck.lastMs + FRICTION_SUGGESTION_INTERVAL_MS).toISOString(),
        suggestion: null,
      };
    }

    // 2. Perform bounded JSONL tail read & clustering OUTSIDE the synchronous file lock.
    const sinceMs = Math.max(
      nowMs - LOOKBACK_WINDOW_MS,
      Number.isFinite(precheck.lastMs) ? precheck.lastMs : Number.NEGATIVE_INFINITY,
    );
    const logFiles = [
      path.join(this.dataDir, "logs", "ux-friction.jsonl"),
      this.storage.resolve(MARKS_FILE),
    ];
    const allRows = logFiles.flatMap((f) => parseJsonlFile(f, sinceMs));

    const seen = new Set<string>();
    const rows: RawFrictionRow[] = [];
    for (const r of allRows) {
      const key = `${r.kind}|${r.tsIso}|${r.view}|${r.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(r);
    }

    if (!rows.length) {
      return {
        emitted: false,
        throttled: false,
        reason: "insufficient_evidence" as const,
        nextAllowedAt: null,
        suggestion: null,
      };
    }

    type Cluster = {
      view: string;
      target: string;
      score: number;
      markCount: number;
      passiveCount: number;
      firstMs: number;
      lastMs: number;
      notes: string[];
      kinds: Set<string>;
    };
    const clusters = new Map<string, Cluster>();
    const weight: Record<RawFrictionRow["kind"], number> = {
      friction_mark: 3,
      rage_click: 2,
      dead_click: 2,
      truncation: 1,
    };
    for (const r of rows) {
      const key = `${r.view}::${r.target}`;
      let c = clusters.get(key);
      if (!c) {
        c = {
          view: r.view,
          target: r.target,
          score: 0,
          markCount: 0,
          passiveCount: 0,
          firstMs: r.tsMs,
          lastMs: r.tsMs,
          notes: [],
          kinds: new Set(),
        };
        clusters.set(key, c);
      }
      c.score += weight[r.kind];
      if (r.kind === "friction_mark") c.markCount++;
      else c.passiveCount++;
      c.firstMs = Math.min(c.firstMs, r.tsMs);
      c.lastMs = Math.max(c.lastMs, r.tsMs);
      c.kinds.add(r.kind);
      if (r.note && !c.notes.includes(r.note) && c.notes.length < 5) c.notes.push(r.note);
    }

    const qualified = [...clusters.values()]
      .filter((c) => c.markCount >= 1 || c.passiveCount >= 3)
      .sort((a, b) => b.score - a.score || b.lastMs - a.lastMs);

    const top = qualified[0];
    if (!top) {
      return {
        emitted: false,
        throttled: false,
        reason: "insufficient_evidence" as const,
        nextAllowedAt: null,
        suggestion: null,
      };
    }

    const totalEvents = top.markCount + top.passiveCount;
    const suggestion: FrictionSuggestion = {
      suggestionId: `fs-${nowDt.toISOString().slice(0, 10).replace(/-/g, "")}-f${randomUUID().replace(/-/g, "").slice(0, 7)}`,
      createdAt: nowIso,
      title: `交互打磨建议：${top.view} / ${top.target}`,
      summary:
        `近 3 天在「${top.view}」的「${top.target}」记录到 ${totalEvents} 次摩擦信号` +
        `（主动标记 ${top.markCount} 次，被动感知 ${top.passiveCount} 次）` +
        (top.notes.length ? `，代表反馈：「${top.notes[0]}」` : "，建议复盘该控件布局与响应路径。"),
      evidence: {
        view: top.view,
        target: top.target,
        totalEvents,
        markCount: top.markCount,
        passiveCount: top.passiveCount,
        firstSeenAt: new Date(top.firstMs).toISOString(),
        lastSeenAt: new Date(top.lastMs).toISOString(),
        sampleNotes: top.notes,
        eventKinds: [...top.kinds].sort(),
      },
    };

    // 3. Double-check cadence and commit under lock in O(1) without JSONL I/O.
    return withModuleFileLock(this.storage, STATE_FILE, () => {
      const state = readStateOrQuarantine(this.storage, nowMs);
      const lastMs = state.lastSuggestedAt ? Date.parse(state.lastSuggestedAt) : Number.NaN;
      if (Number.isFinite(lastMs) && nowMs - lastMs < FRICTION_SUGGESTION_INTERVAL_MS) {
        return {
          emitted: false,
          throttled: true,
          reason: "cadence_limit_3d" as const,
          nextAllowedAt: new Date(lastMs + FRICTION_SUGGESTION_INTERVAL_MS).toISOString(),
          suggestion: null,
        };
      }

      state.lastSuggestedAt = nowIso;
      state.suggestions.unshift(suggestion);
      if (state.suggestions.length > MAX_STORED_SUGGESTIONS) {
        state.suggestions = state.suggestions.slice(0, MAX_STORED_SUGGESTIONS);
      }
      this.storage.writeJson(STATE_FILE, state);

      return {
        emitted: true,
        throttled: false,
        reason: "emitted" as const,
        nextAllowedAt: new Date(nowMs + FRICTION_SUGGESTION_INTERVAL_MS).toISOString(),
        suggestion,
      };
    });
  }
}
