import { z } from "zod";
const ts_iso = z.string().datetime().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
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
