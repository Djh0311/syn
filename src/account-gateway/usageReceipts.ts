import { publicField } from "../infra/gateway/publicField";
import { sanitizeTraceId } from "../shared/contracts/trace";
import { maskAccountSecrets } from "./accountVault";

export function publicReceiptId(raw: unknown, extraMask?: (text: string) => string): string | undefined {
  const id = sanitizeTraceId(raw);
  return id && /^[a-z0-9]/i.test(id) && publicField(id) === id && maskAccountSecrets(id) === id &&
    (!extraMask || extraMask(id) === id) ? id : undefined;
}

export function upstreamHeaderReceiptIds(headers: Headers, extraMask?: (text: string) => string): string[] {
  return [...new Set([
    "x-request-id", "request-id", "openai-request-id", "anthropic-request-id",
  ].flatMap(name => publicReceiptId(headers.get(name), extraMask) ?? []))];
}

export function usageReceiptFields(bodyId: unknown, headerIds: readonly string[] = []) {
  const ids = [...new Set([publicReceiptId(bodyId), ...headerIds.map(id => publicReceiptId(id))]
    .filter((id): id is string => !!id))];
  return { upstreamReceiptId: ids[0], upstreamReceiptIds: ids.length ? ids : undefined };
}
