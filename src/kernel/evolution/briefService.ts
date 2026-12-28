import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { withModuleFileLock } from "../moduleHost";
import { redactSecrets } from "../../shared/redaction";
import { sendFeishuText } from "../ops/feishuAlert";
import { isFeishuQuietHours, readSealedFeishuWebhook } from "../feishuEvents";
import { isReadOnlyMachine } from "../config";
import { formatEvolutionFeishuSummary } from "../alerts/alertStateStore";
import {
  buildEvolutionInboxLink,
  EVOLUTION_PERIODIC_INTERVAL_MS,
  EvolutionBriefGenerateRequestSchema,
  EvolutionBriefSchema,
  MAX_EVOLUTION_BRIEF_ITEMS,
  type EvolutionBrief,
  type EvolutionBriefGenerateRequest,
  type EvolutionBriefItem,
  type EvolutionBriefsResponse,
} from "../../shared/evolutionProtocol";

const BRIEFS_FILE = "briefs.json";
const STATE_FILE = "state.json";
const MAX_STORED_BRIEFS = 60;

const BriefsStoreSchema = z.object({
  version: z.literal(1).default(1),
  briefs: z.array(EvolutionBriefSchema).default([]),
});

const PeriodicStateSchema = z.object({
  version: z.literal(1).default(1),
  lastPeriodicAt: z.string().nullable().default(null),
});

export interface BriefEvidenceCollectorInput {
  windowStart: Date;
  windowEnd: Date;
  projectId?: string;
}

export interface BriefEvidenceCandidate {
  title: string;
  rationale: string;
  evidence: string[];
  priority: "p0" | "p1" | "p2";
  suggestedAction?: string;
  sourceRef?: string;
}

const PRIORITY_RANK: Record<"p0" | "p1" | "p2", number> = { p0: 0, p1: 1, p2: 2 };

function readOrQuarantine<T>(
  storage: ReturnType<typeof createModuleStorage>,
  file: string,
  schema: z.ZodType<T>,
  fallback: T,
  onCorruptText?: (raw: string, mtimeMs: number | null) => T | undefined,
): T {
  try {
    return storage.readJson(file, schema) ?? fallback;
  } catch {
    let raw = "";
    let mtimeMs: number | null = null;
    try {
      const fullPath = storage.resolve(file);
      if (fs.existsSync(fullPath)) {
        raw = fs.readFileSync(fullPath, "utf8");
        mtimeMs = fs.statSync(fullPath).mtimeMs;
        fs.renameSync(fullPath, `${fullPath}.corrupt-${Date.now()}.json`);
      }
    } catch {
      /* ignore quarantine failure */
    }
    const recovered = onCorruptText?.(raw, mtimeMs);
    if (recovered !== undefined) {
      try {
        storage.writeJson(file, recovered);
      } catch {
        /* ignore */
      }
      return recovered;
    }
    return fallback;
  }
}

function readPeriodicStateSafe(
  storage: ReturnType<typeof createModuleStorage>,
  nowMs: number,
): z.infer<typeof PeriodicStateSchema> {
  return readOrQuarantine(
    storage,
    STATE_FILE,
    PeriodicStateSchema,
    { version: 1, lastPeriodicAt: null },
    (raw, mtimeMs) => {
      // Recover lastPeriodicAt from briefs.json or corrupt file timestamp to avoid quarantine reset re-spam (F-090).
      try {
        const store = storage.readJson(BRIEFS_FILE, BriefsStoreSchema);
        const latestPeriodic = store?.briefs.find((b) => b.trigger === "periodic_3d");
        if (latestPeriodic && Number.isFinite(Date.parse(latestPeriodic.createdAt))) {
          return { version: 1 as const, lastPeriodicAt: latestPeriodic.createdAt };
        }
      } catch {
        /* ignore */
      }
      const m = /"lastPeriodicAt"\s*:\s*"([^"]+)"/.exec(raw);
      if (m && Number.isFinite(Date.parse(m[1]))) {
        return { version: 1 as const, lastPeriodicAt: new Date(Date.parse(m[1])).toISOString() };
      }
      if (mtimeMs !== null && Number.isFinite(mtimeMs)) {
        return { version: 1 as const, lastPeriodicAt: new Date(Math.min(mtimeMs, nowMs)).toISOString() };
      }
      return undefined;
    },
  );
}

export class EvolutionBriefService {
  private readonly storage;

  constructor(
    private readonly dataDir: string,
    private readonly transport?: typeof fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.storage = createModuleStorage(dataDir, "evolution");
  }

  listBriefs(): EvolutionBriefsResponse {
    const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
    const state = readPeriodicStateSafe(this.storage, this.now().getTime());
    const parsedLast = state.lastPeriodicAt ? Date.parse(state.lastPeriodicAt) : Number.NaN;
    const validLast = Number.isFinite(parsedLast) ? new Date(parsedLast).toISOString() : null;
    const nextDue =
      Number.isFinite(parsedLast)
        ? new Date(parsedLast + EVOLUTION_PERIODIC_INTERVAL_MS).toISOString()
        : null;
    return {
      briefs: store.briefs,
      lastPeriodicAt: validLast,
      nextPeriodicDueAt: nextDue,
      periodDays: 3,
      maxItems: MAX_EVOLUTION_BRIEF_ITEMS,
    };
  }

  getBrief(briefId: string): EvolutionBrief | undefined {
    const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
    return store.briefs.find((b) => b.briefId === briefId);
  }

  isPeriodicDue(nowDt?: Date): boolean {
    const current = nowDt ?? this.now();
    const state = readPeriodicStateSafe(this.storage, current.getTime());
    if (!state.lastPeriodicAt) return true;
    const lastMs = Date.parse(state.lastPeriodicAt);
    if (!Number.isFinite(lastMs)) return true;
    return current.getTime() - lastMs >= EVOLUTION_PERIODIC_INTERVAL_MS;
  }

  markDiscussionLinked(briefId: string, threadId: string): EvolutionBrief | undefined {
    return withModuleFileLock(this.storage, BRIEFS_FILE, () => {
      const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
      const idx = store.briefs.findIndex((b) => b.briefId === briefId);
      if (idx < 0) return undefined;
      const updated: EvolutionBrief = {
        ...store.briefs[idx],
        discussionThreadId: threadId,
        status: "discussed",
        updatedAt: this.now().toISOString(),
      };
      store.briefs[idx] = updated;
      this.storage.writeJson(BRIEFS_FILE, store);
      return updated;
    });
  }

  archiveBrief(briefId: string): EvolutionBrief | undefined {
    return withModuleFileLock(this.storage, BRIEFS_FILE, () => {
      const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
      const idx = store.briefs.findIndex((b) => b.briefId === briefId);
      if (idx < 0) return undefined;
      const updated: EvolutionBrief = {
        ...store.briefs[idx],
        status: "archived",
        updatedAt: this.now().toISOString(),
      };
      store.briefs[idx] = updated;
      this.storage.writeJson(BRIEFS_FILE, store);
      return updated;
    });
  }

  /**
   * MF-5: Atomic periodic-brief check+claim under STATE_FILE lock so concurrent periodic ticks
   * or manual `periodic_3d` triggers never race to generate duplicate briefs.
   */
  async generatePeriodicIfDue(
    opts: Parameters<EvolutionBriefService["generateBrief"]>[1] = {},
  ): Promise<EvolutionBrief | null> {
    const nowDt = opts.now ?? this.now();
    const nowIso = nowDt.toISOString();
    const claimed = withModuleFileLock(this.storage, STATE_FILE, () => {
      const state = readPeriodicStateSafe(this.storage, nowDt.getTime());
      const lastMs = state.lastPeriodicAt ? Date.parse(state.lastPeriodicAt) : Number.NaN;
      if (Number.isFinite(lastMs) && nowDt.getTime() - lastMs < EVOLUTION_PERIODIC_INTERVAL_MS) {
        return false;
      }
      this.storage.writeJson(STATE_FILE, { version: 1, lastPeriodicAt: nowIso });
      return true;
    });
    if (!claimed) return null;
    return this.generateBrief(
      { trigger: "periodic_3d", triggerReason: "每 3 天定期演进推演", sendFeishu: true },
      { ...opts, now: nowDt },
    );
  }

  /**
   * 4b-1 & 4b-3: Generates a 3-day periodic or event-triggered structured evolution brief:
   * - Hard caps structured items at `maxItems <= MAX_EVOLUTION_BRIEF_ITEMS` (5).
   * - When verified evidence is empty, honestly reports `insufficientEvidence: true` with explicit "证据不足"
   *   instead of fabricating filler.
   * - Formats Feishu summary strictly `<= 120` chars with a direct Syn inbox link (`syn://inbox?brief=<id>`).
   */
  async generateBrief(
    rawInput: Partial<EvolutionBriefGenerateRequest>,
    opts: {
      now?: Date;
      projectName?: string;
      collectEvidence?: (window: BriefEvidenceCollectorInput) => BriefEvidenceCandidate[];
      feishuWebhook?: { webhookUrl: string; signingSecret?: string } | null;
      fetch?: typeof fetch;
      onNotifyInbox?: (brief: EvolutionBrief) => void;
    } = {},
  ): Promise<EvolutionBrief> {
    const input = EvolutionBriefGenerateRequestSchema.parse(rawInput ?? {});
    const nowDt = opts.now ?? this.now();
    const nowIso = nowDt.toISOString();
    const windowStart = new Date(nowDt.getTime() - EVOLUTION_PERIODIC_INTERVAL_MS);
    const maxItems = Math.min(MAX_EVOLUTION_BRIEF_ITEMS, Math.max(1, input.maxItems));

    const collected: BriefEvidenceCandidate[] = [];
    if (input.evidenceItems?.length) {
      for (const item of input.evidenceItems) {
        collected.push({ ...item });
      }
    }
    if (opts.collectEvidence) {
      for (const item of opts.collectEvidence({
        windowStart,
        windowEnd: nowDt,
        projectId: input.projectId,
      })) {
        collected.push(item);
      }
    }

    // Filter strictly to items backed by >= 1 non-empty verifiable evidence citation & redact secrets
    const validCandidates = collected
      .map((c) => ({
        ...c,
        title: redactSecrets(c.title).trim(),
        rationale: redactSecrets(c.rationale).trim(),
        evidence: c.evidence.map((e) => redactSecrets(e).trim()).filter(Boolean),
        ...(c.suggestedAction ? { suggestedAction: redactSecrets(c.suggestedAction).trim() } : {}),
        ...(c.sourceRef ? { sourceRef: redactSecrets(c.sourceRef).trim() } : {}),
      }))
      .filter((c) => c.title.length > 0 && c.rationale.length > 0 && c.evidence.length > 0);

    // Deduplicate by normalized title and enforce hard cap <= maxItems
    const seenTitles = new Set<string>();
    const deduped: BriefEvidenceCandidate[] = [];
    for (const c of validCandidates.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])) {
      const key = c.title.toLowerCase();
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);
      deduped.push(c);
      if (deduped.length >= maxItems) break;
    }

    const insufficientEvidence = deduped.length === 0;
    const items: EvolutionBriefItem[] = deduped.map((c, idx) => ({
      id: `item-${idx + 1}`,
      title: c.title,
      rationale: c.rationale,
      evidence: c.evidence,
      priority: c.priority,
      ...(c.suggestedAction ? { suggestedAction: c.suggestedAction } : {}),
    }));

    const sourceRefs = Array.from(
      new Set(
        deduped
          .flatMap((c) => [c.sourceRef, ...c.evidence])
          .filter((s): s is string => Boolean(s && s.trim()))
          .map((s) => redactSecrets(s).trim()),
      ),
    ).slice(0, 20);

    const safeProjectName = opts.projectName ? redactSecrets(opts.projectName).trim() : undefined;
    // B3: Prefix random suffix with letter 'b' so briefId can never form a 16-digit numeric run
    // that triggers Luhn credit-card redaction inside sendFeishuText -> cleanFeishuText.
    const briefId = `eb-${nowDt.toISOString().slice(0, 10).replace(/-/g, "")}-b${randomUUID().replace(/-/g, "").slice(0, 7)}`;
    const inboxLink = buildEvolutionInboxLink({ briefId });
    const kindLabel = input.trigger === "periodic_3d" ? "3日项目演进简报" : input.trigger === "event" ? "事件演进简报" : "项目演进简报";
    const title = safeProjectName ? `${kindLabel} · ${safeProjectName}` : kindLabel;
    const evidenceNote = insufficientEvidence
      ? "证据不足：本 3 天周期内未收集到足够可核验证据，暂不输出猜测性建议。"
      : undefined;
    const summary = insufficientEvidence
      ? "证据不足：最近 3 天暂无足够可核验证据，未硬凑演进建议。"
      : `本周期提炼 ${items.length} 条带实据建议（上限 ${maxItems} 条）：${items[0].title}${items.length > 1 ? ` 等 ${items.length} 项` : ""}`;

    let brief: EvolutionBrief = {
      briefId,
      createdAt: nowIso,
      updatedAt: nowIso,
      trigger: input.trigger,
      triggerReason: redactSecrets(input.triggerReason || (input.trigger === "periodic_3d" ? "每 3 天定期演进推演" : "主动触发演进推演")),
      windowStart: windowStart.toISOString(),
      windowEnd: nowIso,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(safeProjectName ? { projectName: safeProjectName } : {}),
      title,
      summary,
      insufficientEvidence,
      ...(evidenceNote ? { evidenceNote } : {}),
      items,
      maxItems,
      sourceRefs,
      inboxLink,
      status: "unread",
    };

    withModuleFileLock(this.storage, BRIEFS_FILE, () => {
      const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
      store.briefs.unshift(brief);
      if (store.briefs.length > MAX_STORED_BRIEFS) {
        store.briefs = store.briefs.slice(0, MAX_STORED_BRIEFS);
      }
      this.storage.writeJson(BRIEFS_FILE, store);
    });

    if (input.trigger === "periodic_3d") {
      withModuleFileLock(this.storage, STATE_FILE, () => {
        this.storage.writeJson(STATE_FILE, { version: 1, lastPeriodicAt: nowIso });
      });
    }

    opts.onNotifyInbox?.(brief);

    const recentPeriodicFeishuSent =
      input.trigger === "periodic_3d" &&
      readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] }).briefs.some(
        (b) =>
          b.briefId !== briefId &&
          b.trigger === "periodic_3d" &&
          b.feishuSentAt &&
          nowDt.getTime() - Date.parse(b.feishuSentAt) < EVOLUTION_PERIODIC_INTERVAL_MS,
      );
    const blockedRuntime =
      (opts.feishuWebhook === undefined && isReadOnlyMachine(this.dataDir)) ||
      isFeishuQuietHours(this.dataDir, nowDt);
    const skipPeriodicStandaloneFeishu =
      input.trigger === "periodic_3d" &&
      (insufficientEvidence || recentPeriodicFeishuSent);
    if (input.sendFeishu && !blockedRuntime && !skipPeriodicStandaloneFeishu) {
      const secret = opts.feishuWebhook !== undefined ? opts.feishuWebhook : readSealedFeishuWebhook(this.dataDir);
      if (secret?.webhookUrl) {
        const feishuSummary = formatEvolutionFeishuSummary({
          prefix: title,
          body: summary,
          inboxLink,
          webhookUrl: secret.webhookUrl,
          signingSecret: secret.signingSecret,
        });
        try {
          await sendFeishuText({
            webhookUrl: secret.webhookUrl,
            signingSecret: secret.signingSecret,
            text: feishuSummary,
            now: nowDt,
            fetch: opts.fetch ?? this.transport,
          });
          const sentAt = nowDt.toISOString();
          withModuleFileLock(this.storage, BRIEFS_FILE, () => {
            const store = readOrQuarantine(this.storage, BRIEFS_FILE, BriefsStoreSchema, { version: 1, briefs: [] });
            const idx = store.briefs.findIndex((b) => b.briefId === briefId);
            if (idx >= 0) {
              store.briefs[idx] = { ...store.briefs[idx], feishuSentAt: sentAt, feishuSummary };
              brief = store.briefs[idx];
              this.storage.writeJson(BRIEFS_FILE, store);
            }
          });
        } catch {
          // Non-fatal: brief is persisted in Syn inbox even if Feishu is unreachable
        }
      }
    }

    return brief;
  }
}

export function buildEvolutionDiscussionPrompt(brief: EvolutionBrief, customPrompt?: string): string {
  const lines: string[] = [
    `# ${brief.title}`,
    `- 简报 ID：\`${brief.briefId}\``,
    `- 周期：${brief.windowStart.slice(0, 10)} ~ ${brief.windowEnd.slice(0, 10)}`,
    `- 摘要：${brief.summary}`,
  ];
  if (brief.insufficientEvidence) {
    lines.push(`- 证据状态：${brief.evidenceNote ?? "证据不足"}`);
  } else {
    lines.push("", "## 带实据演进条目");
    for (const item of brief.items) {
      lines.push(`- [${item.priority.toUpperCase()}] **${item.title}**：${item.rationale}`);
      for (const ev of item.evidence) lines.push(`  - 依据：${ev}`);
      if (item.suggestedAction) lines.push(`  - 建议动作：${item.suggestedAction}`);
    }
  }
  lines.push("", customPrompt?.trim() || "请基于以上演进简报与我讨论优先级、落地步骤和风险取舍。");
  return lines.join("\n");
}
