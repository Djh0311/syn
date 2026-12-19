export function normalizeRenewalGatewayProvider(provider: string): string {
  const normalized = provider.trim().toLowerCase().replace(/^plugin:/, "");
  return normalized === "agy" ? "antigravity" : normalized;
}

export function normalizeRenewalGatewayAnchor(raw: string): string | null {
  const delimiter = raw.indexOf("/");
  if (delimiter < 0) return null;
  const provider = normalizeRenewalGatewayProvider(raw.slice(0, delimiter));
  const accountId = raw.slice(delimiter + 1).trim().toLowerCase();
  return /^[a-z0-9._-]+$/.test(provider) && accountId && !accountId.endsWith("/")
    ? `${provider}/${accountId}`
    : null;
}

type RenewalFields = { notes?: string; purpose?: string; name?: string };

// A source tag may identify a pool, while only provider/account identifies a subscription.
export function getRenewalGatewayTags(row: RenewalFields): string[] {
  const tags = new Set<string>();
  for (const text of [row.notes, row.purpose, row.name]) {
    for (const [, raw] of (text ?? "").matchAll(/\[gw:([^\]]+)\]/gi)) {
      const tag = raw.trim().toLowerCase();
      if (tag) tags.add(tag);
    }
  }
  return [...tags];
}

export function getRenewalGatewayAnchors(row: RenewalFields): string[] {
  return [...new Set(getRenewalGatewayTags(row).map(normalizeRenewalGatewayAnchor).filter((key) => key !== null))];
}
