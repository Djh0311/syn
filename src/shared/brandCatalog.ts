export const CANONICAL_BRAND_IDS = [
  "agy",
  "devin",
  "codex",
  "cursor",
  "factory",
  "warp",
  "claude",
] as const;

export type KnownCanonicalBrandId = (typeof CANONICAL_BRAND_IDS)[number];
export type CanonicalBrandId = KnownCanonicalBrandId | (string & {});

export interface BrandCatalogEntry {
  readonly id: KnownCanonicalBrandId;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly aliases: readonly string[];
  readonly poolFamilyOrder: readonly string[];
}

export const BRAND_CATALOG: Readonly<Record<KnownCanonicalBrandId, BrandCatalogEntry>> = Object.freeze({
  agy: Object.freeze({
    id: "agy",
    displayName: "Antigravity (AGY)",
    shortLabel: "AGY",
    aliases: ["agy", "antigravity"],
    poolFamilyOrder: ["gemini", "claude"],
  }),
  codex: Object.freeze({
    id: "codex",
    displayName: "OpenAI Codex",
    shortLabel: "Codex",
    aliases: ["codex", "openai", "codex-acp", "official-codex-cli"],
    poolFamilyOrder: ["codex", "primary", "secondary"],
  }),
  claude: Object.freeze({
    id: "claude",
    displayName: "Claude",
    shortLabel: "Claude",
    aliases: ["claude", "claude-cli", "claude-code", "claude-team", "anthropic"],
    poolFamilyOrder: ["claude"],
  }),
  devin: Object.freeze({
    id: "devin",
    displayName: "Devin",
    shortLabel: "Devin",
    aliases: ["devin", "devin-cli"],
    poolFamilyOrder: ["devin"],
  }),
  cursor: Object.freeze({
    id: "cursor",
    displayName: "Cursor",
    shortLabel: "Cursor",
    aliases: ["cursor"],
    poolFamilyOrder: ["cursor"],
  }),
  factory: Object.freeze({
    id: "factory",
    displayName: "Factory (Droid)",
    shortLabel: "Factory",
    aliases: ["factory", "droid"],
    poolFamilyOrder: ["factory"],
  }),
  warp: Object.freeze({
    id: "warp",
    displayName: "Warp",
    shortLabel: "Warp",
    aliases: ["warp", "warp-oz"],
    poolFamilyOrder: ["warp"],
  }),
});

const ALIAS_TO_CANONICAL = new Map<string, KnownCanonicalBrandId>(
  Object.values(BRAND_CATALOG).flatMap((entry) =>
    entry.aliases.map((alias) => [alias.toLowerCase(), entry.id] as const),
  ),
);

export function normalizeBrandId(raw?: string | null): CanonicalBrandId {
  if (typeof raw !== "string") return "unknown";
  const cleaned = raw.trim().toLowerCase().replace(/^plugin:/, "");
  if (!cleaned) return "unknown";
  return ALIAS_TO_CANONICAL.get(cleaned) ?? cleaned;
}

export function isKnownCanonicalBrandId(id: string): id is KnownCanonicalBrandId {
  return Object.hasOwn(BRAND_CATALOG, id);
}

export function getBrandCatalogEntry(raw?: string | null): BrandCatalogEntry | undefined {
  const id = normalizeBrandId(raw);
  return isKnownCanonicalBrandId(id) ? BRAND_CATALOG[id] : undefined;
}

export function getBrandDisplayName(raw?: string | null): string {
  const entry = getBrandCatalogEntry(raw);
  if (entry) return entry.displayName;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || "Unknown";
}

export function getBrandShortLabel(raw?: string | null): string {
  const entry = getBrandCatalogEntry(raw);
  if (entry) return entry.shortLabel;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || "Unknown";
}

export function getPoolFamilyOrder(rawBrand?: string | null): readonly string[] {
  const entry = getBrandCatalogEntry(rawBrand);
  return entry ? entry.poolFamilyOrder : [];
}

export function comparePoolFamilies(
  rawBrand: string | null | undefined,
  aFamilyId: string,
  bFamilyId: string,
): number {
  const order = getPoolFamilyOrder(rawBrand);
  const aKey = aFamilyId.trim().toLowerCase();
  const bKey = bFamilyId.trim().toLowerCase();
  const aIdx = order.indexOf(aKey);
  const bIdx = order.indexOf(bKey);
  if (aIdx !== -1 || bIdx !== -1) {
    if (aIdx === -1) return 1;
    if (bIdx === -1) return -1;
    if (aIdx !== bIdx) return aIdx - bIdx;
  }
  return aKey.localeCompare(bKey);
}

export function sortByBrandOrder<T>(
  items: readonly T[],
  getBrand: (item: T) => string | null | undefined,
): T[] {
  return [...items].sort((a, b) => {
    const aId = normalizeBrandId(getBrand(a));
    const bId = normalizeBrandId(getBrand(b));
    const aIdx = CANONICAL_BRAND_IDS.indexOf(aId as KnownCanonicalBrandId);
    const bIdx = CANONICAL_BRAND_IDS.indexOf(bId as KnownCanonicalBrandId);
    if (aIdx !== -1 || bIdx !== -1) {
      if (aIdx === -1) return 1;
      if (bIdx === -1) return -1;
      if (aIdx !== bIdx) return aIdx - bIdx;
    }
    return aId.localeCompare(bId);
  });
}
