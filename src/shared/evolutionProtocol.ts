import { z } from "zod";
import { ThreadRecord } from "./protocol";

export const EVOLUTION_FEISHU_MAX_CHARS = 120;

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

export const EvolutionAlertsResponseSchema = z.object({
  alerts: z.array(EvolutionAlertRecordSchema),
  storagePath: z.string(),
});
export type EvolutionAlertsResponse = z.infer<typeof EvolutionAlertsResponseSchema>;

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

export function buildEvolutionInboxLink(params: { alertKey?: string }): string {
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

export function parseInboxDeepLink(raw: string): { isInbox: boolean; alertKey?: string; itemId?: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.length > 1024) return { isInbox: false };
  const readTarget = (qs: URLSearchParams) => ({
    isInbox: true,
    alertKey: qs.get("alert") || undefined,
    itemId: qs.get("item") || qs.get("itemId") || undefined,
  });
  const match = /^(?:#\/?|syn:\/\/\/?)inbox\/?(?:\?(.*))?$/i.exec(trimmed);
  if (match) return readTarget(new URLSearchParams(match[1] ?? ""));
  try {
    const u = new URL(trimmed, "http://syn.local");
    const hashParsed = u.hash ? parseInboxDeepLink(u.hash) : { isInbox: false };
    if (hashParsed.isInbox) return hashParsed;
    const view = u.searchParams.get("view");
    const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
    if (view === "inbox" || cleanPath === "/inbox" || (u.protocol === "syn:" && u.hostname.toLowerCase() === "inbox")) {
      return readTarget(u.searchParams);
    }
  } catch {
    /* ignore invalid URL */
  }
  return { isInbox: false };
}
