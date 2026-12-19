import { z } from "zod";
import { ConversationThreadRecord } from "../protocol";

export const ThreadAccountSwitchMode = z.enum(["clean_session_bootstrap", "lenny_thread_override", "official_machine_provider"]);
export type ThreadAccountSwitchMode = z.infer<typeof ThreadAccountSwitchMode>;

export const ThreadAccountOverride = z.object({
  provider: z.string().min(1),
  account: z.string().min(1),
  switchedAt: z.string(),
  pendingBootstrap: z.string().optional(),
  needsReselect: z.boolean().optional(),
  reselectReason: z.string().optional(),
});
export type ThreadAccountOverride = z.infer<typeof ThreadAccountOverride>;

export const SwitchThreadAccountRequest = z.object({
  account: z.string().trim().min(1),
});
export type SwitchThreadAccountRequest = z.infer<typeof SwitchThreadAccountRequest>;

export const SwitchThreadAccountResponse = z.object({
  thread: ConversationThreadRecord,
  previousAccount: z.string().nullable(),
  account: z.string(),
  mode: ThreadAccountSwitchMode,
  bootstrapChars: z.number().int().nonnegative().optional(),
});
export type SwitchThreadAccountResponse = z.infer<typeof SwitchThreadAccountResponse>;
