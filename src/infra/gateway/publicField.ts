import { redactSecrets } from "../../shared/redaction";

export function publicField(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim() || /[\r\n\x00]/.test(raw)) {
    return null;
  }
  return redactSecrets(raw).slice(0, 200);
}
