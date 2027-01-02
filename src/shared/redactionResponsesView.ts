type ObjectValue = Record<string, unknown>;
type Segment = string | number;

/** No credential policy lives here. Exemptions and detection are injected by redaction.ts. */
export function responsesScanView(
  body: unknown, raw: string,
  skip: (parent: ObjectValue, key: string, value: unknown, path: Segment[]) => boolean,
): { body: unknown; raw: string } {
  // Only a canonical, exact representation can be replaced. Noncanonical JSON, duplicate
  // keys, trailing text, and mismatched bodies retain the complete raw scan.
  if (JSON.stringify(body) !== raw) return { body, raw };
  const walk = (value: unknown, at: Segment[]): unknown => {
    if (Array.isArray(value)) return value.map((entry, i) => walk(entry, [...at, i]));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
      skip(value as ObjectValue, key, entry, [...at, key]) ? "" : walk(entry, [...at, key]),
    ]));
  };
  const view = walk(body, []);
  return { body: view, raw: JSON.stringify(view) };
}

export function findStructuredSecretHit(
  body: unknown, category: (text: string) => string | undefined, safeKey: (key: string) => string,
): { category: string; path: string } | undefined {
  const walk = (value: unknown, at: string): ReturnType<typeof findStructuredSecretHit> => {
    if (typeof value === "string") {
      const hit = category(value);
      return hit ? { category: hit, path: at } : undefined;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value)) {
      const location = Array.isArray(value) ? `${at}[${key}]` : `${at ? at + "." : ""}${safeKey(key)}`;
      const keyHit = category(key);
      if (keyHit) return { category: keyHit, path: location };
      const hit = walk(entry, location);
      if (hit) return hit;
    }
  };
  return walk(body, "");
}
