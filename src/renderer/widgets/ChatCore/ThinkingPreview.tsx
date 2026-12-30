import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Brain, ChevronDown, ChevronRight, Eye, EyeOff } from "lucide-react";
import { formatDuration } from "../../../shared/format";
import { RichText } from "../FileDrawer";
import { cn } from "../../ui";

export const THINKING_PREVIEW_STORAGE_KEY = "syn-ui:thinking-preview-visible";

const listeners = new Set<() => void>();

function readStoredThinkingVisible(): boolean {
  try {
    return localStorage.getItem(THINKING_PREVIEW_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function setThinkingPreviewVisible(visible: boolean) {
  try {
    localStorage.setItem(THINKING_PREVIEW_STORAGE_KEY, visible ? "true" : "false");
  } catch {
    /* storage may be unavailable */
  }
  for (const fn of listeners) fn();
}

export function useThinkingPreviewVisible(): [boolean, (visible: boolean) => void] {
  const visible = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readStoredThinkingVisible,
    () => true,
  );
  return [visible, setThinkingPreviewVisible];
}

const CODE_SEGMENT_RE =
  /(?:^|\n)(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$)|`+[^`\n]+`+/g;
const THINK_TAG_RE = /<think\b[^>]*>([\s\S]*?)(<\/think\s*>|$)/gi;

export function extractInlineThink(raw: string): {
  thinking: string;
  body: string;
  unclosed: boolean;
} {
  if (!raw || !/<think\b/i.test(raw)) {
    return { thinking: "", body: raw, unclosed: false };
  }
  const placeholders: string[] = [];
  const protectedText = raw.replace(CODE_SEGMENT_RE, (match) => {
    const idx = placeholders.length;
    placeholders.push(match);
    return `\uE000THINK_CODE_${idx}\uE001`;
  });
  const thoughts: string[] = [];
  let unclosed = false;
  const stripped = protectedText.replace(THINK_TAG_RE, (_m, inner: string, closeTag: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    if (!closeTag) unclosed = true;
    return "";
  });
  const restoredBody = stripped
    .replace(/\uE000THINK_CODE_(\d+)\uE001/g, (_, idxStr) => placeholders[Number(idxStr)] ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    thinking: thoughts.join("\n\n"),
    body: restoredBody,
    unclosed,
  };
}

export interface ThinkingSegment {
  itemId: string;
  text: string;
  createdAt?: string;
}

export function formatThinkingDuration(thoughts: readonly ThinkingSegment[], durationMs?: number): string {
  let ms = typeof durationMs === "number" && durationMs > 0 ? durationMs : 0;
  if (!ms && thoughts.length >= 2) {
    const first = thoughts[0].createdAt ? Date.parse(thoughts[0].createdAt) : NaN;
    const last = thoughts[thoughts.length - 1].createdAt
      ? Date.parse(thoughts[thoughts.length - 1].createdAt!)
      : NaN;
    if (Number.isFinite(first) && Number.isFinite(last) && last > first) {
      ms = last - first;
    }
  }
  if (!ms) return "";
  return formatDuration(ms, { subSecondUnit: "s" });
}

export function ThinkingPreview({
  thoughts,
  isStreaming = false,
  durationMs,
  compact = false,
  className,
}: {
  thoughts: readonly ThinkingSegment[];
  isStreaming?: boolean;
  durationMs?: number;
  compact?: boolean;
  className?: string;
}) {
  const [visible, setVisible] = useThinkingPreviewVisible();
  const [expanded, setExpanded] = useState(false);
  const lineRef = useRef<HTMLDivElement>(null);

  const nonEmpty = thoughts.filter((t) => t.text.trim().length > 0);
  const combined = nonEmpty.map((t) => t.text.trim()).join("\n\n");
  const singleLine = combined.replace(/\s+/g, " ").trim();

  useEffect(() => {
    const el = lineRef.current;
    if (!el || expanded || !visible) return;
    if (isStreaming) {
      el.scrollLeft = el.scrollWidth;
    } else {
      el.scrollLeft = 0;
    }
  }, [singleLine, isStreaming, expanded, visible]);

  if (compact || !nonEmpty.length) return null;

  if (!visible) {
    return (
      <div className={cn("flex items-center", className)}>
        <button
          type="button"
          data-testid="thinking-preview-hidden"
          onClick={() => setVisible(true)}
          title="恢复显示思考过程预览"
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-muted-foreground/65 transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          <Eye size={11} aria-hidden />
          <span>思考已隐藏 · 显示</span>
        </button>
      </div>
    );
  }

  const durationText = isStreaming ? "" : formatThinkingDuration(nonEmpty, durationMs);
  const label = isStreaming ? "正在思考" : durationText ? `已思考 ${durationText}` : "思考过程";

  return (
    <div
      data-testid="thinking-preview"
      className={cn(
        "rounded-xl border border-border/75 bg-card/85 text-xs text-muted-foreground shadow-[0_1px_2px_rgba(0,0,0,0.02)] dark:border-white/10 dark:bg-card/60 dark:shadow-none",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <button
          type="button"
          data-testid="thinking-preview-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-foreground"
        >
          <Brain
            size={13}
            aria-hidden
            className={cn("shrink-0", isStreaming ? "animate-pulse text-ok" : "text-muted-foreground/80")}
          />
          <span className="shrink-0 font-medium text-foreground/80">{label}</span>
          {!expanded && (
            <div
              ref={lineRef}
              data-testid="thinking-preview-line"
              className={cn(
                "min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[11.5px] text-muted-foreground/85 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                !isStreaming && "truncate",
              )}
            >
              {singleLine}
            </div>
          )}
          {expanded ? (
            <ChevronDown size={13} aria-hidden className="ml-auto shrink-0 text-muted-foreground/75" />
          ) : (
            <ChevronRight size={13} aria-hidden className="shrink-0 text-muted-foreground/75" />
          )}
        </button>
        <button
          type="button"
          data-testid="thinking-preview-hide"
          aria-label="隐藏思考过程"
          title="隐藏思考过程预览（可随时恢复）"
          onClick={(e) => {
            e.stopPropagation();
            setVisible(false);
          }}
          className="grid size-5 shrink-0 place-items-center rounded-md text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
        >
          <EyeOff size={12} aria-hidden />
        </button>
      </div>
      {expanded && (
        <div
          data-testid="thinking-preview-content"
          className="max-h-64 space-y-2 overflow-y-auto border-t border-border/60 px-3 py-2 text-[12px] leading-relaxed text-foreground/85"
        >
          {nonEmpty.map((t) => (
            <p
              key={t.itemId}
              data-transcript-item-id={t.itemId}
              className="whitespace-pre-wrap break-words"
            >
              {t.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** Renders assistant text with any inline `<think>` segments lifted into a single-line ThinkingPreview. */
export function ThinkingRichText({
  itemId,
  messageId,
  text,
  isStreaming,
  compact,
  createdAt,
  nodeId,
  projectId,
  threadId,
}: {
  itemId: string;
  messageId: string;
  text: string;
  isStreaming: boolean;
  compact: boolean;
  createdAt?: string;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
}) {
  const parsed = useMemo(
    () => (compact ? { thinking: "", body: text, unclosed: false } : extractInlineThink(text)),
    [compact, text],
  );
  if (!parsed.thinking) {
    return (
      <RichText
        messageId={messageId}
        isStreaming={isStreaming}
        text={text}
        nodeId={nodeId}
        projectId={projectId}
        threadId={threadId}
        allowRemoteImages
      />
    );
  }
  return (
    <div className={parsed.body ? "space-y-2" : undefined}>
      <ThinkingPreview
        thoughts={[{ itemId, text: parsed.thinking, createdAt }]}
        isStreaming={isStreaming && parsed.unclosed}
      />
      {parsed.body && (
        <RichText
          messageId={messageId}
          isStreaming={isStreaming}
          text={parsed.body}
          nodeId={nodeId}
          projectId={projectId}
          threadId={threadId}
          allowRemoteImages
        />
      )}
    </div>
  );
}
