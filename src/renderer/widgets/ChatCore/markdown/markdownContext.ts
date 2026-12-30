import { createContext } from "react";
import { parseFileReference, type ResolvedCandidateResult } from "../../../../shared/fileLinkProtocol";
import type { GalleryImage } from "../../ImageLightbox";

export interface RichTextContext {
  messageId?: string;
  isStreaming?: boolean;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  kbDocPath?: string;
  kbPaths?: readonly string[];
  onOpenKbDoc?: (relPath: string) => void;
  allowRemoteImages?: boolean;
}

export interface BatchState {
  results: ResolvedCandidateResult[];
  loaded: boolean;
  error: boolean;
  reason?: string;
  refresh: () => void;
}

export const MessageContext = createContext<
  RichTextContext & {
    openGallery?: (gallery: { items: GalleryImage[]; initialIndex: number }) => void;
    streamingMermaidSource?: string;
  }
>({});
export const MatchesContext = createContext<BatchState>({ results: [], loaded: false, error: false, refresh: () => {} });
export type MediaVariant = "inline" | "card" | "gallery";
export const MediaVariantContext = createContext<MediaVariant>("inline");

export function displayImageLabel(alt?: string, srcHint?: string): string {
  const trimmedAlt = alt?.trim();
  if (trimmedAlt && trimmedAlt !== "图片") return trimmedAlt;
  const cleanSrc = (srcHint ?? "").split(/[?#]/)[0];
  const base = cleanSrc.split(/[\\/]/).pop()?.trim();
  return base && !base.startsWith("data:") ? base : trimmedAlt || "图片";
}

export function extractLocalAbsolutePath(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:https?:|blob:|data:|javascript:|vbscript:|mailto:)/i.test(trimmed)) return null;
  const parsed = parseFileReference(trimmed);
  const candidate = parsed?.file ?? trimmed.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
  if (!candidate) return null;
  if (/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(candidate)) {
    if (!/^file:/i.test(trimmed) && /^[A-Za-z]:\\/.test(trimmed)) {
      return trimmed.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
    }
    return candidate;
  }
  return null;
}
