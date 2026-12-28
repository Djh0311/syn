export * from "./markdownStore";
export * from "./kbGitSync";
export * from "./ledger";
export { materialReceipt } from "./distillReceiptParser";
export * from "./morningReport";
export * from "./legacyDistillMigration";

export interface DistillModelRunner {
  /** Optional preflight used by trusted hosts to validate the exact entry before any paid prompt. */
  resolveEntry?(botId: "archive-distiller" | "daily-summarizer"): { entryId: string; automationAllowed?: boolean } | undefined;
  runPrompt(opts: {
    prompt: string;
    maxChars?: number;
    botId?: "archive-distiller" | "daily-summarizer";
  }): Promise<{ ok: boolean; text: string; entryId: string; modelId?: string; error?: string }>;
}
