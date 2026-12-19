/**
 * Pure L3 leaf utilities for Syn-managed chat attachment paths.
 * Zero internal kernel dependencies so Git status, verify fingerprints,
 * closeout filters, and file preview share a single source of truth.
 */

export function isManagedAttachmentPath(relPath: string): boolean {
  return /^\.syn\/attachments\/[0-9a-f-]{36}-[^/\\]+$/.test(relPath) && !relPath.includes("..") && !relPath.includes("\0");
}

export function isAttachmentDirectoryOrFile(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return false;
  const norm = relPath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");
  return norm === ".syn/attachments" || norm.startsWith(".syn/attachments/") || isManagedAttachmentPath(norm);
}
