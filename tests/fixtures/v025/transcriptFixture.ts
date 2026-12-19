import type { TranscriptItem } from "../../../src/shared/protocol";

export function makeTranscript(threadId = "fixture-thread", count = 2000): TranscriptItem[] {
  return Array.from({ length: count }, (_, i): TranscriptItem => {
    const itemId = threadId + "-" + i;
    const createdAt = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    const base = { threadId, itemId, createdAt };
    const text = "Record " + i;
    switch (i % 6) {
      case 0: return { ...base, type: "user", text };
      case 1: return { ...base, type: "assistant", text, status: "completed" };
      case 2: return { ...base, type: "thought", text };
      case 3: return { ...base, type: "tool_call", toolCallId: itemId, title: "Read", status: "completed" };
      case 4: return { ...base, type: "approval", approval: { threadId, createdAt, approvalId: itemId, title: "Read file", kind: "read", rawInput: {}, options: [{ optionId: "once", name: "Once", kind: "allow_once" }] } };
      default: return { ...base, type: "user", text, attachments: [{ relPath: ".syn/attachments/" + itemId + ".png", mimeType: "image/png" }] };
    }
  });
}

// Opaque to the UI. A generation change simulates a rewritten transcript.
type Cursor = { generation: string; before: number };
export function historyPage(items: TranscriptItem[], generation: string, cursor?: Cursor, limit = 50) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw RangeError("invalid page size");
  if (cursor && cursor.generation !== generation) return { status: 409 } as const;
  const end = cursor?.before ?? items.length;
  const start = Math.max(0, end - limit);
  return { status: 200, items: items.slice(start, end), next: start ? { generation, before: start } : undefined } as const;
}

// A renderer test releases the image response after measuring the visible anchor.
export function deferredImage(bytes: Uint8Array) {
  let release!: () => void;
  const response = new Promise<Uint8Array>(resolve => { release = () => resolve(bytes); });
  return { response, release };
}
