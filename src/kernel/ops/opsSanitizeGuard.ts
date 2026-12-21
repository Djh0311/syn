import { checkSecrets, createRedactLineState, redactLine, redactSecrets } from "../../shared/redaction";
import { isCredentialPath } from "../../infra/gateway/redlineGate";
export { checkSecrets, createRedactLineState, redactLine, redactSecrets, isCredentialPath };
export const isNetworkRedlineTarget = (name: string) =>
  /clash|mihomo|tailscale|xray|cloudflared|adguard|derper/i.test(name.normalize("NFKC"));
export const isProtectedTarget = (name: string, patterns?: readonly string[]) => {
  if (!patterns?.length) return false;
  const escaped = patterns
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!escaped.length) return false;
  return new RegExp(`(?:${escaped.join("|")})`, "i").test(name);
};
export function assertSafeTarget(name: string) {
  if (isCredentialPath(name)) throw Error("禁止访问凭据路径");
}
export function inventoryLines(text: string) {
  return redactSecrets(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !isCredentialPath(line));
}
export function assertPublishable(text: string) {
  if (!checkSecrets(text).ok) throw Error("检测到敏感信息，拒绝写入");
}

export function maskKnownSecrets(text: string, secrets: readonly string[] = []) {
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length))
    text = text.replaceAll(secret, "[REDACTED]");
  return text;
}
