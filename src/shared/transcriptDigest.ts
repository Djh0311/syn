// Zero-dependency rolling 128-bit transcript prefix digest shared by kernel, renderer, and CDP harness.

const DIGEST_MASK_64 = 0xffffffffffffffffn;
const DIGEST_POLY_B1 = 0x9e3779b97f4a7c15n;
const DIGEST_POLY_B2 = 0xc2b2ae3d27d4eb4fn;

export const EMPTY_TRANSCRIPT_DIGEST = "0000000000000000:0000000000000000";

export interface DigestableTranscriptItem {
  type: string;
  itemId: string;
  text?: string;
  status?: string;
  title?: string;
  toolCallId?: string;
  message?: string;
  attachments?: unknown;
  retryOf?: unknown;
  userTextAuthoritative?: boolean;
  hidden?: boolean;
  subagentThreadId?: string;
  subagentTitle?: string;
  previewText?: string;
  contentBlocks?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  approval?: { approvalId?: string; title?: string };
  optionId?: string | null;
  cancelled?: boolean;
  decidedBy?: string;
  errorEnvelope?: { callId?: string; category?: string; redactedText?: string };
}

function fnv64Pair(parts: readonly string[]): [bigint, bigint] {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  for (let p = 0; p < parts.length; p++) {
    const s = parts[p];
    for (let i = 0; i < s.length; i++) {
      const c = BigInt(s.charCodeAt(i));
      h1 = ((h1 ^ c) * 0x100000001b3n) & DIGEST_MASK_64;
      h2 = ((h2 ^ (c + 0x9en)) * 0x100000001b3n) & DIGEST_MASK_64;
    }
    h1 = ((h1 ^ 0xffn) * 0x100000001b3n) & DIGEST_MASK_64;
    h2 = ((h2 ^ 0x55n) * 0x100000001b3n) & DIGEST_MASK_64;
  }
  return [h1, h2];
}

function itemFingerprintParts(item: DigestableTranscriptItem): string[] {
  switch (item.type) {
    case "user":
      return [
        "u",
        item.itemId,
        item.text ?? "",
        item.attachments !== undefined ? JSON.stringify(item.attachments) : "",
        item.retryOf !== undefined ? JSON.stringify(item.retryOf) : "",
        item.userTextAuthoritative ? "1" : "0",
        ...(item.hidden ? ["h1"] : []),
      ];
    case "assistant":
      return [
        "a",
        item.itemId,
        item.status ?? "",
        item.text ?? "",
        item.contentBlocks !== undefined ? JSON.stringify(item.contentBlocks) : "",
      ];
    case "thought":
      return ["t", item.itemId, item.text ?? ""];
    case "tool_call":
      return [
        "c",
        item.itemId,
        item.toolCallId ?? "",
        item.status ?? "",
        item.title ?? "",
        item.rawInput !== undefined ? JSON.stringify(item.rawInput) : "",
        item.rawOutput !== undefined ? JSON.stringify(item.rawOutput) : "",
      ];
    case "approval":
      return [
        "p",
        item.itemId,
        item.approval?.approvalId ?? "",
        item.approval?.title ?? "",
        item.optionId ?? "",
        item.cancelled ? "1" : "0",
        item.decidedBy ?? "",
      ];
    case "system_error":
      return [
        "e",
        item.itemId,
        item.message ?? "",
        item.errorEnvelope
          ? `${item.errorEnvelope.callId ?? ""}:${item.errorEnvelope.category ?? ""}:${item.errorEnvelope.redactedText ?? ""}`
          : "",
      ];
    case "subagent_notice":
      return ["sn", item.itemId, item.subagentThreadId ?? "", item.subagentTitle ?? "", item.previewText ?? ""];
    default:
      return ["?", item.type, item.itemId];
  }
}

export function extendTranscriptDigest(
  seedDigest: string | undefined,
  items: readonly DigestableTranscriptItem[],
): string {
  let acc1 = 0n;
  let acc2 = 0n;
  if (seedDigest && seedDigest !== EMPTY_TRANSCRIPT_DIGEST) {
    const sep = seedDigest.indexOf(":");
    if (sep === 16 && seedDigest.length === 33 && /^[0-9a-f]{16}:[0-9a-f]{16}$/.test(seedDigest)) {
      acc1 = BigInt("0x" + seedDigest.slice(0, 16));
      acc2 = BigInt("0x" + seedDigest.slice(17));
    }
  }
  for (let i = 0; i < items.length; i++) {
    const [v1, v2] = fnv64Pair(itemFingerprintParts(items[i]));
    acc1 = (acc1 * DIGEST_POLY_B1 + v1) & DIGEST_MASK_64;
    acc2 = (acc2 * DIGEST_POLY_B2 + v2) & DIGEST_MASK_64;
  }
  return `${acc1.toString(16).padStart(16, "0")}:${acc2.toString(16).padStart(16, "0")}`;
}

export function computeTranscriptDigest(items: readonly DigestableTranscriptItem[]): string {
  return extendTranscriptDigest(EMPTY_TRANSCRIPT_DIGEST, items);
}
