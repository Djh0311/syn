import { z } from "zod";
import { DistillResult } from "../../shared/protocol";
import { DISTILL_RECEIPT_MARKER } from "./distillApplyMarkdown";

const receiptSchema = DistillResult.extend({
  sourceHash: z.string().optional(),
  summary: z.string().optional(),
  inputs: z.array(z.unknown()).optional(),
});

export function materialReceipt(content: string) {
  const at = content.lastIndexOf(DISTILL_RECEIPT_MARKER);
  if (at < 0) return;
  const raw = content.slice(at + DISTILL_RECEIPT_MARKER.length).trimEnd().replace(/\n```$/, "");
  try {
    return receiptSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
