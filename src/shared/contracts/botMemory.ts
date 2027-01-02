import { z } from "zod";

export const BOT_MEMORY_MAX_BYTES = 8 * 1024;
export const BOT_DONE_MAX_ENTRIES = 200;
export const BOT_DONE_MAX_BYTES = 128 * 1024;

export const BotDoneEntrySchema = z.object({
  timestamp: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  title: z.string(),
  task: z.string().optional(),
  touchedFilesCount: z.number().int().nonnegative().default(0),
  status: z.enum(["ok", "error", "cancelled"]),
  conclusion: z.string(),
  source: z.enum(["bot", "subagent"]).default("bot"),
  parentThreadId: z.string().optional(),
});
export type BotDoneEntry = z.infer<typeof BotDoneEntrySchema>;

export const BotMemoryDocSchema = z.object({
  botId: z.string().min(1),
  content: z.string(),
  bytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  updatedAt: z.string().nullable(),
});
export type BotMemoryDoc = z.infer<typeof BotMemoryDocSchema>;

export const BotDoneLogSchema = z.object({
  botId: z.string().min(1),
  content: z.string(),
  entries: z.array(BotDoneEntrySchema),
  bytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  updatedAt: z.string().nullable(),
});
export type BotDoneLog = z.infer<typeof BotDoneLogSchema>;

export const ReadBotMemoryInputSchema = z.object({
  botId: z.string().min(1),
});
export type ReadBotMemoryInput = z.infer<typeof ReadBotMemoryInputSchema>;

export const UpdateBotMemoryInputSchema = z.object({
  botId: z.string().min(1),
  content: z.string(),
  expectedUpdatedAt: z.string().nullable().optional(),
});
export type UpdateBotMemoryInput = z.infer<typeof UpdateBotMemoryInputSchema>;

export const ReadBotDoneLogInputSchema = z.object({
  botId: z.string().min(1),
  limit: z.number().int().min(1).max(500).optional(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type ReadBotDoneLogInput = z.infer<typeof ReadBotDoneLogInputSchema>;

export interface BotMemoryStoreApi {
  readMemory(botId: string): BotMemoryDoc;
  writeMemory(botId: string, content: string, expectedUpdatedAt?: string | null, opts?: { desktopUiAuthorized?: boolean }): BotMemoryDoc;
  readDoneLog(botId: string, opts?: { limit?: number; day?: string }): BotDoneLog;
  appendDoneEntry(botId: string, entry: Omit<BotDoneEntry, "botId"> & { botId?: string }): BotDoneEntry;
  listBotIds(): string[];
}
