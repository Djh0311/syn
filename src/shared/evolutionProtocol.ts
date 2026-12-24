import { z } from "zod";
import { ThreadRecord } from "./protocol";

export const MAX_EVOLUTION_BRIEF_ITEMS = 5;
export const EVOLUTION_PERIODIC_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const EVOLUTION_FEISHU_MAX_CHARS = 120;

export const EvolutionBriefItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rationale: z.string().min(1),
  evidence: z.array(z.string().min(1)).min(1),
  priority: z.enum(["p0", "p1", "p2"]),
  suggestedAction: z.string().optional(),
});
export type EvolutionBriefItem = z.infer<typeof EvolutionBriefItemSchema>;

export const EvolutionBriefSchema = z.object({
  briefId: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  trigger: z.enum(["periodic_3d", "event", "manual"]),
  triggerReason: z.string(),
  windowStart: z.string(),
  windowEnd: z.string(),
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  title: z.string(),
  summary: z.string(),
  insufficientEvidence: z.boolean(),
  evidenceNote: z.string().optional(),
  items: z.array(EvolutionBriefItemSchema).max(MAX_EVOLUTION_BRIEF_ITEMS),
  maxItems: z.number().int().min(1).max(MAX_EVOLUTION_BRIEF_ITEMS),
  sourceRefs: z.array(z.string()),
  inboxLink: z.string(),
  feishuSentAt: z.string().optional(),
  feishuSummary: z.string().optional(),
  discussionThreadId: z.string().optional(),
  status: z.enum(["unread", "discussed", "archived"]),
});
export type EvolutionBrief = z.infer<typeof EvolutionBriefSchema>;

export const EvolutionAlertCategorySchema = z.enum(["billing", "renewal", "phone_share"]);
export type EvolutionAlertCategory = z.infer<typeof EvolutionAlertCategorySchema>;

export const EvolutionAlertSeveritySchema = z.enum(["critical", "warning", "info"]);
export type EvolutionAlertSeverity = z.infer<typeof EvolutionAlertSeveritySchema>;

export const EvolutionAlertInputSchema = z.object({
  category: EvolutionAlertCategorySchema,
  entityId: z.string().min(1).max(160),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  severity: EvolutionAlertSeveritySchema.default("critical"),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sourceRef: z.string().max(300).optional(),
  projectId: z.string().optional(),
  sendFeishu: z.boolean().default(true),
});
export type EvolutionAlertInput = z.infer<typeof EvolutionAlertInputSchema>;

export const EvolutionAlertRecordSchema = z.object({
  alertId: z.string().optional(),
  dedupeKey: z.string(),
  correlationKey: z.string().optional(),
  category: EvolutionAlertCategorySchema,
  entityId: z.string(),
  title: z.string(),
  summary: z.string(),
  severity: EvolutionAlertSeveritySchema,
  day: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  lastSentAt: z.string().optional(),
  feishuSendingUntil: z.number().optional(),
  suppressedCount: z.number().int().min(0),
  correlatedCategories: z.array(EvolutionAlertCategorySchema).default([]),
  resolved: z.boolean(),
  feishuSent: z.boolean(),
  feishuSummary: z.string().optional(),
  discussionThreadId: z.string().optional(),
  inboxLink: z.string(),
});
export type EvolutionAlertRecord = z.infer<typeof EvolutionAlertRecordSchema>;

export const EvolutionBriefGenerateRequestSchema = z.object({
  trigger: z.enum(["periodic_3d", "event", "manual"]).default("manual"),
  triggerReason: z.string().max(240).optional(),
  projectId: z.string().optional(),
  maxItems: z.number().int().min(1).max(MAX_EVOLUTION_BRIEF_ITEMS).default(MAX_EVOLUTION_BRIEF_ITEMS),
  sendFeishu: z.boolean().default(false),
  evidenceItems: z
    .array(
      z.object({
        title: z.string().min(1),
        rationale: z.string().min(1),
        evidence: z.array(z.string().min(1)).min(1),
        priority: z.enum(["p0", "p1", "p2"]).default("p1"),
        suggestedAction: z.string().optional(),
        sourceRef: z.string().max(300).optional(),
      }),
    )
    .optional(),
});
export type EvolutionBriefGenerateRequest = z.infer<typeof EvolutionBriefGenerateRequestSchema>;

export const EvolutionBriefsResponseSchema = z.object({
  briefs: z.array(EvolutionBriefSchema),
  lastPeriodicAt: z.string().nullable(),
  nextPeriodicDueAt: z.string().nullable(),
  periodDays: z.number().int().positive(),
  maxItems: z.number().int().positive(),
});
export type EvolutionBriefsResponse = z.infer<typeof EvolutionBriefsResponseSchema>;

export const EvolutionAlertsResponseSchema = z.object({
  alerts: z.array(EvolutionAlertRecordSchema),
  storagePath: z.string(),
});
export type EvolutionAlertsResponse = z.infer<typeof EvolutionAlertsResponseSchema>;

export const EvolutionDiscussRequestSchema = z.object({
  projectId: z.string().optional(),
  entryId: z.string().optional(),
  prompt: z.string().max(4000).optional(),
});
export type EvolutionDiscussRequest = z.infer<typeof EvolutionDiscussRequestSchema>;

export const EvolutionDiscussResponseSchema = z.object({
  brief: EvolutionBriefSchema,
  thread: ThreadRecord,
  alreadyExisted: z.boolean(),
});
export type EvolutionDiscussResponse = z.infer<typeof EvolutionDiscussResponseSchema>;

export const EvolutionAlertDiscussRequestSchema = z.object({
  alertKey: z.string().min(1).max(200),
  projectId: z.string().optional(),
  entryId: z.string().optional(),
  prompt: z.string().max(4000).optional(),
});
export type EvolutionAlertDiscussRequest = z.infer<typeof EvolutionAlertDiscussRequestSchema>;

export const EvolutionAlertDiscussResponseSchema = z.object({
  alert: EvolutionAlertRecordSchema,
  thread: ThreadRecord,
  alreadyExisted: z.boolean(),
});
export type EvolutionAlertDiscussResponse = z.infer<typeof EvolutionAlertDiscussResponseSchema>;

export function buildEvolutionInboxLink(params: { briefId?: string; alertKey?: string }): string {
  if (params.briefId) return `syn://inbox?brief=${encodeURIComponent(params.briefId)}`;
  if (params.alertKey) return `syn://inbox?alert=${encodeURIComponent(params.alertKey)}`;
  return "syn://inbox";
}

export function parseRoomDeepLink(raw?: string): { roomId: string; roundId?: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return null;
  const match = /(?:^|syn:\/\/\/?|#\/?)rooms\/([a-zA-Z0-9_-]+)(?:\?([^\s#]+))?/i.exec(trimmed);
  if (!match?.[1]) return null;
  const round = match[2] ? new URLSearchParams(match[2]).get("round")?.trim() || undefined : undefined;
  return { roomId: match[1], ...(round ? { roundId: round } : {}) };
}

export function parseInboxDeepLink(raw: string): { isInbox: boolean; briefId?: string; alertKey?: string; itemId?: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.length > 1024) return { isInbox: false };
  const readItemId = (qs: URLSearchParams) => qs.get("item") || qs.get("itemId") || undefined;
  // Handle #inbox?..., #/inbox?..., syn://inbox?..., syn://inbox/?..., syn:///inbox?...
  const hashMatch = /^#\/?inbox\/?(?:\?(.*))?$/i.exec(trimmed);
  if (hashMatch) {
    const qs = new URLSearchParams(hashMatch[1] ?? "");
    return {
      isInbox: true,
      briefId: qs.get("brief") || undefined,
      alertKey: qs.get("alert") || undefined,
      itemId: readItemId(qs),
    };
  }
  const synMatch = /^syn:\/\/\/?inbox\/?(?:\?(.*))?$/i.exec(trimmed);
  if (synMatch) {
    const qs = new URLSearchParams(synMatch[1] ?? "");
    return {
      isInbox: true,
      briefId: qs.get("brief") || undefined,
      alertKey: qs.get("alert") || undefined,
      itemId: readItemId(qs),
    };
  }
  try {
    const u = new URL(trimmed, "http://syn.local");
    const hashParsed = u.hash ? parseInboxDeepLink(u.hash) : { isInbox: false };
    if (hashParsed.isInbox) return hashParsed;
    const view = u.searchParams.get("view");
    const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
    if (view === "inbox" || cleanPath === "/inbox" || (u.protocol === "syn:" && u.hostname.toLowerCase() === "inbox")) {
      return {
        isInbox: true,
        briefId: u.searchParams.get("brief") || undefined,
        alertKey: u.searchParams.get("alert") || undefined,
        itemId: readItemId(u.searchParams),
      };
    }
  } catch {
    /* ignore invalid URL */
  }
  return { isInbox: false };
}
