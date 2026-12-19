import { z } from "zod";

export const PendingQuestionOptionSchema = z.object({
  label: z.string().min(1).max(400),
  description: z.string().max(800).optional(),
});
export type PendingQuestionOption = z.infer<typeof PendingQuestionOptionSchema>;

export const PendingQuestionItemSchema = z.object({
  id: z.string().min(1).max(64),
  question: z.string().min(1).max(2000),
  header: z.string().max(120).optional(),
  multiSelect: z.boolean().default(false),
  options: z.array(PendingQuestionOptionSchema).min(1).max(24),
  allowCustomText: z.boolean().optional(),
});
export type PendingQuestionItem = z.infer<typeof PendingQuestionItemSchema>;

export const PendingQuestionCardStatusSchema = z.enum(["pending", "answered", "expired", "dismissed"]);
export type PendingQuestionCardStatus = z.infer<typeof PendingQuestionCardStatusSchema>;

export const PendingQuestionCardSchema = z.object({
  toolCallId: z.string().min(1).max(160),
  turnId: z.string().min(1).max(160).optional(),
  title: z.string().max(200).optional(),
  questions: z.array(PendingQuestionItemSchema).min(1).max(12),
  createdAt: z.string().min(1),
  status: PendingQuestionCardStatusSchema.optional(),
});
export type PendingQuestionCard = z.infer<typeof PendingQuestionCardSchema>;

export const QuestionCardAnswerEntrySchema = z.object({
  questionId: z.string().min(1).max(64),
  selectedOptions: z.array(z.string().min(1).max(400)).max(24),
  customText: z.string().max(4000).optional(),
});
export type QuestionCardAnswerEntry = z.infer<typeof QuestionCardAnswerEntrySchema>;

export const AnswerQuestionRequestSchema = z.object({
  toolCallId: z.string().min(1).max(160),
  answers: z.array(QuestionCardAnswerEntrySchema).min(1).max(12),
  creationSource: z.string().min(1).max(64).optional(),
  createdBy: z.string().min(1).max(128).optional(),
});
export type AnswerQuestionRequest = z.infer<typeof AnswerQuestionRequestSchema>;

export const AnswerQuestionResponseSchema = z.object({
  ok: z.boolean(),
  threadId: z.string().min(1),
  toolCallId: z.string().min(1).max(160),
  answeredAt: z.string().min(1),
  status: z.enum(["answered", "queued", "started"]),
  runId: z.string().min(1).optional(),
});
export type AnswerQuestionResponse = z.infer<typeof AnswerQuestionResponseSchema>;

export const QuestionCardUpdatedWsEventSchema = z.object({
  type: z.literal("question-card-updated"),
  threadId: z.string().min(1),
  card: PendingQuestionCardSchema.nullable(),
});
export type QuestionCardUpdatedWsEvent = z.infer<typeof QuestionCardUpdatedWsEventSchema>;

export function formatQuestionCardAnswer(
  card: PendingQuestionCard,
  answers: readonly QuestionCardAnswerEntry[],
): { promptText: string; summaryLines: string[] } {
  const byId = new Map(answers.map((a) => [a.questionId, a]));
  const lines: string[] = [];
  const summaryLines: string[] = [];
  const multi = card.questions.length > 1;
  card.questions.forEach((q, idx) => {
    const entry = byId.get(q.id);
    const picked = (entry?.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
    const custom = entry?.customText?.trim() ?? "";
    const parts: string[] = [];
    if (picked.length > 0) parts.push(picked.join("、"));
    if (custom) parts.push(picked.length > 0 ? `补充：${custom}` : custom);
    const answerText = parts.length > 0 ? parts.join("；") : "（未填写）";
    const prefix = multi ? `${idx + 1}. ` : "";
    const heading = q.header?.trim() || q.question.trim();
    lines.push(`${prefix}${heading}：${answerText}`);
    summaryLines.push(`${prefix}${heading} → ${answerText}`);
  });
  return {
    promptText: lines.join("\n"),
    summaryLines,
  };
}
