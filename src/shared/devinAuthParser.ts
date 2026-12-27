import { redactSecrets } from "./redaction";

export interface DevinAuthStatus {
  loggedIn: boolean;
  email?: string;
  tier?: string;
  observedAt?: string;
}

export type DevinPlanTierKind = "free" | "pro" | "max" | "unknown";

export interface NormalizedDevinPlan {
  planLabel: string;
  tier: DevinPlanTierKind;
  explicitFree: boolean;
}

function cleanPublicField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || /[\r\n\x00]/.test(raw)) {
    return undefined;
  }
  const cleaned = redactSecrets(raw.trim()).slice(0, 200).trim();
  return cleaned || undefined;
}

export function parseDevinAuthStatusOutput(stdout: string, observedAt?: string): DevinAuthStatus {
  const loggedIn = /\blogged in\b/i.test(stdout) && !/\bnot logged in\b/i.test(stdout);
  const emailMatch = stdout.match(/^\s*Email:\s*([^\s\r\n]+@[^\s\r\n]+)\s*$/im);
  const tierMatch = stdout.match(/^\s*Tier:\s*([^\r\n]+?)\s*$/im);
  const email = emailMatch?.[1] ? cleanPublicField(emailMatch[1]) : undefined;
  const tier = tierMatch?.[1] ? cleanPublicField(tierMatch[1]) : undefined;
  const safeObservedAt = observedAt ? cleanPublicField(observedAt) : undefined;
  return {
    loggedIn,
    ...(email ? { email } : {}),
    ...(tier ? { tier } : {}),
    ...(safeObservedAt ? { observedAt: safeObservedAt } : {}),
  };
}

export function normalizeDevinPlanTier(
  raw?: string | null,
  opts?: { noPaidSubscription?: boolean },
): NormalizedDevinPlan | null {
  if (opts?.noPaidSubscription === true) {
    return { planLabel: "Devin Free", tier: "free", explicitFree: true };
  }
  const cleaned = cleanPublicField(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (
    /\b(?:free|starter|none|unsubscribed|no\s+active\s+subscription|no\s+paid\s+subscription)\b/i.test(lower) ||
    /免费|无付费订阅/.test(cleaned)
  ) {
    return { planLabel: "Devin Free", tier: "free", explicitFree: true };
  }
  if (/\bmax\b/i.test(lower)) {
    return { planLabel: /^devin\b/i.test(cleaned) ? cleaned : "Devin Max", tier: "max", explicitFree: false };
  }
  if (/\b(?:teams?|enterprise|core|pro|plus)\b/i.test(lower)) {
    const planLabel = /^devin\b/i.test(cleaned)
      ? cleaned
      : /\bteams?\b/i.test(lower)
        ? "Devin Teams"
        : /\bcore\b/i.test(lower)
          ? "Devin Core"
          : /\benterprise\b/i.test(lower)
            ? "Devin Enterprise"
            : "Devin Pro";
    return { planLabel, tier: "pro", explicitFree: false };
  }
  return { planLabel: cleaned, tier: "unknown", explicitFree: false };
}
