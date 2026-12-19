import { z } from "zod";

export const DiffLineSchema = z.object({
  kind: z.enum(["meta", "hunk", "context", "add", "del"]),
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
  text: z.string(),
});

export type DiffLine = z.infer<typeof DiffLineSchema>;

export const FileDiffResponseSchema = z.object({
  relPath: z.string(),
  isGitRepo: z.boolean(),
  hasDiff: z.boolean(),
  unifiedDiff: z.string(),
  lines: z.array(DiffLineSchema),
  truncated: z.boolean(),
});

export type FileDiffResponse = z.infer<typeof FileDiffResponseSchema>;

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/**
 * Parses a git unified diff into structured lines with exact 1-based old/new line numbers
 * so clicking any diff line inserts an exact `@file#L42` reference into the composer.
 */
export function parseUnifiedDiff(unifiedDiff: string): DiffLine[] {
  if (!unifiedDiff) return [];
  const rawLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty element produced by trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      out.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      inHunk = true;
      out.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }
    if (!inHunk) {
      out.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    if (line.startsWith("-")) {
      out.push({ kind: "del", oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      out.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }
    // Context line (starts with space or empty line inside hunk)
    const content = line.startsWith(" ") ? line.slice(1) : line;
    out.push({
      kind: "context",
      oldLine: oldLine > 0 ? oldLine : null,
      newLine: newLine > 0 ? newLine : null,
      text: content,
    });
    if (oldLine > 0) oldLine += 1;
    if (newLine > 0) newLine += 1;
  }

  return out;
}

/** Formats a clickable file + 1-based line number reference (`@path/to/file.ts#L42`). */
export function formatFileLineReference(relPath: string, lineNumber: number): string {
  const cleanPath = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  const safeLine = Math.max(1, Math.floor(lineNumber));
  if (/\s/.test(cleanPath)) {
    return `@"${cleanPath}"#L${safeLine}`;
  }
  return `@${cleanPath}#L${safeLine}`;
}
