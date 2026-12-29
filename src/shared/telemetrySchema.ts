import { z } from "zod";

const sentryDsn = z.string().max(512);
// Older on-disk configurations may contain retired fields.
export const TelemetryConfigSchema = z.object({
  sentryEnabled: z.boolean().default(false),
  sentryDsn: sentryDsn.default(""),
}).strip();
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;
// Missing patch fields must leave the stored values untouched.
export const TelemetryConfigPatchSchema = z.object({
  sentryEnabled: z.boolean().optional(),
  sentryDsn: sentryDsn.optional(),
}).strict().refine((patch) => Object.values(patch).every((value) => value !== undefined));
export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = Object.freeze({
  sentryEnabled: false, sentryDsn: "",
});

const ts_iso = z.string().datetime().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
export const RendererCrashReportSchema = z.object({
  ts_iso, source: z.enum(["window.error", "unhandledrejection", "error_boundary"]),
  name: z.string().max(200), message: z.string().max(4000), stack: z.string().max(16000).optional(),
  componentStack: z.string().max(8000).optional(),
}).strict();
export type RendererCrashReport = z.infer<typeof RendererCrashReportSchema>;
