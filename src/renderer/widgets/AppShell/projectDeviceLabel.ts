const OS_KIND_SHORT_LABEL: Record<string, string> = {
  wsl: "WSL",
  mac: "Mac",
  win: "Win",
  linux: "Linux",
};

/**
 * Formats a compact device short label without hardcoding any machine names:
 * - If `nodeLabel` contains `·` or `・` (e.g. "台式机 · WSL"), uses its final segment ("WSL").
 * - Otherwise maps `osKind` (`wsl` -> `WSL`, `mac` -> `Mac`, `win` -> `Win`, `linux` -> `Linux`).
 * - Falls back to trimmed `nodeLabel`.
 */
export function formatProjectDeviceShortLabel(
  nodeLabel?: string | null,
  osKind?: string | null,
): string {
  const cleanLabel = (nodeLabel ?? "").trim();
  if (cleanLabel && /[·・]/.test(cleanLabel)) {
    const tail = cleanLabel
      .split(/[·・]/)
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1);
    if (tail) return tail;
  }
  const normalizedOs = (osKind ?? "").trim().toLowerCase();
  if (normalizedOs && OS_KIND_SHORT_LABEL[normalizedOs]) {
    return OS_KIND_SHORT_LABEL[normalizedOs];
  }
  return cleanLabel;
}
