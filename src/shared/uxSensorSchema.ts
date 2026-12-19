import { z } from "zod";
import { redactSecrets } from "./redaction";

import { stripUserPath } from "./pathPrivacy";
export { stripUserPath };

export const validRole = /^[a-z][a-z-]{0,39}$/;
export const validTestId = /^[A-Za-z0-9][\w.:-]{0,79}$/;
export const validPathPart = /^[A-Za-z0-9][\w.:-]{0,63}$/;
export const validViewId = /^[a-z0-9_-]{1,32}$/;
const ts_iso = z.string().datetime().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
export const ViewportSchema = z.object({
  w: z.number().int().nonnegative(), h: z.number().int().nonnegative(), dpr: z.number().positive(),
}).strict();
const located = {
  ts_iso, x: z.number().int(), y: z.number().int(), viewport: ViewportSchema,
  role: z.string().regex(validRole).nullable(), testId: z.string().regex(validTestId).nullable(),
  ariaLabel: z.string().max(40).nullable(), componentPath: z.array(z.string().regex(validPathPart)).max(6),
};
export const ClickAnchorEventSchema = z.object({
  ...located, kind: z.literal("click_anchor"), renderMs: z.number().nonnegative().finite(),
}).strict();
export const SyncEventSchema = z.object({ ts_iso, kind: z.literal("sync"), viewport: ViewportSchema }).strict();
export const RageClickEventSchema = z.object({ ...located, kind: z.literal("rage_click"), count: z.number().int().positive() }).strict();
export const DeadClickEventSchema = z.object({ ...located, kind: z.literal("dead_click"), durationMs: z.number().nonnegative().finite() }).strict();
export const TruncationEventSchema = z.object({ ...located, kind: z.literal("truncation"), overflowPx: z.number().positive().finite() }).strict();
export const FrictionMarkEventSchema = z.object({
  ...located,
  kind: z.literal("friction_mark"),
  view: z.string().regex(validViewId),
  trigger: z.enum(["hotkey", "button"]),
  note: z.string().max(120).nullable(),
}).strict();
export const AcpHistoryReplayEventSchema = z.object({
  ts_iso,
  kind: z.literal("acp_history_replay"),
}).strict();
export const UxSensorEventSchema = z.discriminatedUnion("kind", [
  ClickAnchorEventSchema,
  SyncEventSchema,
  RageClickEventSchema,
  DeadClickEventSchema,
  TruncationEventSchema,
  FrictionMarkEventSchema,
  AcpHistoryReplayEventSchema,
]);
export type UxSensorEvent = z.infer<typeof UxSensorEventSchema>;
export const parseUxSensorEvent = (input: unknown) => UxSensorEventSchema.parse(input);

export const TelemetryConfigSchema = z.object({
  sensorEnabled: z.boolean(), recordingMode: z.boolean(), sentryEnabled: z.boolean(), sentryDsn: z.string().max(512),
}).strict();
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;
export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = Object.freeze({
  sensorEnabled: false, recordingMode: false, sentryEnabled: false, sentryDsn: "",
});
export const RendererCrashReportSchema = z.object({
  ts_iso, source: z.enum(["window.error", "unhandledrejection", "error_boundary"]),
  name: z.string().max(200), message: z.string().max(4000), stack: z.string().max(16000).optional(),
  componentStack: z.string().max(8000).optional(),
}).strict();
export type RendererCrashReport = z.infer<typeof RendererCrashReportSchema>;

export function sanitizeAriaLabel(raw: string | null | undefined): string | null {
  const clean = redactSecrets(stripUserPath(raw ?? "")).replace(/\s+/g, " ").trim();
  return Array.from(clean).slice(0, 40).join("") || null;
}
// Zod's 40 UTF-16 units can be reached before the 40-code-point display limit.
export function eventAriaLabel(raw: string | null) {
  return sanitizeAriaLabel(raw)?.slice(0, 40).replace(/[\uD800-\uDBFF]$/, "") ?? null;
}
export function sanitizeFrictionNote(raw: string | null | undefined): string | null {
  const clean = redactSecrets(stripUserPath(raw ?? "")).replace(/\s+/g, " ").trim();
  const sliced = Array.from(clean).slice(0, 120).join("").slice(0, 120).replace(/[\uD800-\uDBFF]$/, "");
  return sliced || null;
}
export function formatUtcClockTenths(nowMs: number) {
  return new Date(nowMs).toISOString().slice(11, 21) + "Z";
}
