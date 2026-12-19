import type { TranscriptItem } from "../shared/protocol";
import { inspectPromptAttachments } from "./filePreview";

type UserItem = Extract<TranscriptItem, { type: "user" }>;

// Reconstruct only the exact wrapper emitted by the image-capable ACP adapter.
// The normal attachment reader verifies paths, file type and size limits.
export function matchesImageReplay(cwd: string, user: UserItem, loaded: string): boolean {
  const files = user.attachments;
  if (!files?.length || !loaded.includes("[@image](data:image/")) return false;
  const prefix = files.map(a => a.relPath).join("\n") + "\n\n---\n\n" + user.text;
  if (!loaded.startsWith(prefix)) return false;
  const { imageBlocks, dispositions } = inspectPromptAttachments(cwd, files, { supportsImages: true, allowGif: true });
  if (!imageBlocks.length || dispositions.some(d => d.status !== "delivered_image" && d.status !== "file_reference")) return false;
  return loaded.slice(prefix.length) === imageBlocks.map(b => `[@image](data:${b.mimeType};base64,${b.data})`).join("");
}

// Legacy recovery batches can hold several adjacent turns. Only fold copies
// from that sidecar. A same-looking message in the primary log is authored.
export function foldRecoveredImages(
  rows: TranscriptItem[], recovered: TranscriptItem[], before: string | undefined, cwdForThread?: (id: string) => string,
): TranscriptItem[] {
  if (!before || !cwdForThread || !recovered.some(r => r.type === "user" && r.text.includes("[@image](data:image/"))) return recovered;
  const anchor = rows.findIndex(r => r.itemId === before);
  if (anchor < 0) return recovered;
  let cwd: string;
  try { cwd = cwdForThread(rows[anchor].threadId); }
  catch { return recovered; } // missing or handed-off worktree: keep the evidence
  const existing = new Set(rows.map(r => r.itemId));
  const result: TranscriptItem[] = [];
  let cursor = anchor;
  for (let i = 0; i < recovered.length;) {
    const copy = recovered[i];
    if (copy.type !== "user") { result.push(copy); i++; continue; }
    let end = i + 1;
    while (end < recovered.length && recovered[end].type !== "user") end++;
    const turn = recovered.slice(i, end);
    let next = cursor;
    while (next < rows.length && rows[next].type !== "user") next++;
    const user = rows[next];
    let boundary = next + 1;
    while (boundary < rows.length && rows[boundary].type !== "user") boundary++;
    const original = rows.slice(next + 1, boundary);
    const replies = turn.slice(1);
    const duplicate = user?.type === "user" && !copy.attachments?.length && copy.userTextAuthoritative &&
      !turn.some(r => existing.has(r.itemId)) && matchesImageReplay(cwd, user, copy.text) &&
      replies.every(r => r.type === "assistant" && !r.contentBlocks?.some(b => b.type === "image")) &&
      (!replies.length || replies.map(r => r.type === "assistant" ? r.text : "").join("") ===
        original.map(r => r.type === "assistant" ? r.text : "").join(""));
    if (duplicate) cursor = boundary;
    else result.push(...turn);
    i = end;
  }
  return result;
}
