import { z } from "zod";
import { OfficialEntryId } from "./officialAccounts";

export const SafeOmpProfileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const SafeOfficialLoginProvider = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
export const SafeOfficialLoginMethod = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);

export const OfficialTerminalLoginStatus = z.enum([
  "starting",
  "waiting_auth",
  "callback_forwarded",
  "completed",
  "failed",
  "cancelled",
  "expired",
]);
export type OfficialTerminalLoginStatus = z.infer<typeof OfficialTerminalLoginStatus>;

export const OfficialTerminalExpectedCallback = z.object({
  host: z.enum(["127.0.0.1", "localhost"]),
  port: z.number().int().min(1).max(65535),
  path: z.string().min(1).max(256),
  hasState: z.boolean(),
  expectedState: z.string().min(1).max(512).optional(),
});
export type OfficialTerminalExpectedCallback = z.infer<typeof OfficialTerminalExpectedCallback>;

export const OfficialTerminalLoginSessionView = z.object({
  sessionId: z.string().min(1),
  machineId: z.string().min(1),
  entryId: OfficialEntryId,
  profile: z.string().nullable().optional(),
  provider: z.string().optional(),
  method: z.string().optional(),
  command: z.string(),
  status: OfficialTerminalLoginStatus,
  authUrl: z.string().optional(),
  deviceCode: z.string().optional(),
  expectedCallback: OfficialTerminalExpectedCallback.optional(),
  createdAt: z.string(),
  expiresAt: z.string(),
  consumed: z.boolean(),
  message: z.string().optional(),
  error: z.string().optional(),
});
export type OfficialTerminalLoginSessionView = z.infer<typeof OfficialTerminalLoginSessionView>;

export const OfficialTerminalLoginStartRequest = z.object({
  entryId: OfficialEntryId,
  profile: SafeOmpProfileName.optional(),
  provider: SafeOfficialLoginProvider.optional(),
  method: SafeOfficialLoginMethod.optional(),
}).strict();
export type OfficialTerminalLoginStartRequest = z.infer<typeof OfficialTerminalLoginStartRequest>;

export const OfficialTerminalLoginStartResponse = z.object({
  session: OfficialTerminalLoginSessionView,
  relayToken: z.string().min(1),
});
export type OfficialTerminalLoginStartResponse = z.infer<typeof OfficialTerminalLoginStartResponse>;

export const OfficialTerminalLoginCallbackRequest = z.object({
  relayToken: z.string().min(1).max(256),
  machineId: z.string().min(1).max(256),
  callbackUrl: z.string().min(1).max(4096),
}).strict();
export type OfficialTerminalLoginCallbackRequest = z.infer<typeof OfficialTerminalLoginCallbackRequest>;

export const OfficialTerminalLoginCallbackResponse = z.object({
  ok: z.boolean(),
  callbackDelivered: z.boolean(),
  completed: z.boolean(),
  status: z.number().int(),
  session: OfficialTerminalLoginSessionView,
  message: z.string().optional(),
});
export type OfficialTerminalLoginCallbackResponse = z.infer<typeof OfficialTerminalLoginCallbackResponse>;
