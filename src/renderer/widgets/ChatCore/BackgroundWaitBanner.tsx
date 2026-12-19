import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { BackgroundWaitSummary } from "../../store/threadActivityState";
import { Btn } from "../../ui";
import { ThreadStatusIndicator } from "./ThreadStatusIndicator";

const DISPLAY_MAX_CHARS = 72;
const EXPANDED_MAX_CHARS = 600;
const SHELL_BOILERPLATE_PREFIX_RE = /^(?:set\s+[-+][a-zA-Z]+(?:\s+-o\s+\S+)*\s*(?:;|&&)?\s*)+/;

function compactBannerLabel(raw: string): { display: string; truncated: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { display: "后台任务返回结果", truncated: false };
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstMeaningful =
    lines.find((line) => !/^(?:set\s+[-+][a-zA-Z]+(?:\s+-o\s+\S+)*|#.*)$/.test(line)) ?? lines[0] ?? trimmed;
  const cleaned = firstMeaningful
    .replace(SHELL_BOILERPLATE_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim() || trimmed.replace(/\s+/g, " ");
  const chars = Array.from(cleaned);
  const isMultiline = lines.length > 1;
  if (chars.length <= DISPLAY_MAX_CHARS) {
    return { display: cleaned, truncated: isMultiline };
  }
  return {
    display: chars.slice(0, DISPLAY_MAX_CHARS - 1).join("").trimEnd() + "…",
    truncated: true,
  };
}

function previewDetailText(raw: string): string {
  const normalized = raw.trim();
  const chars = Array.from(normalized);
  if (chars.length <= EXPANDED_MAX_CHARS) return normalized;
  return chars.slice(0, EXPANDED_MAX_CHARS - 1).join("").trimEnd() + "…";
}

export function BackgroundWaitBanner({
  backgroundWaiting,
  backgroundWait,
  approvalPending = false,
  canInterrupt = false,
  stopping = false,
  onStop,
}: {
  backgroundWaiting: boolean;
  backgroundWait?: BackgroundWaitSummary | null;
  approvalPending?: boolean;
  canInterrupt?: boolean;
  stopping?: boolean;
  onStop?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!backgroundWaiting || approvalPending) return null;

  const canStop = backgroundWait?.cancellable !== false && canInterrupt && Boolean(onStop);
  const rawLabel = backgroundWait?.primaryLabel?.trim() || "";
  const { display, truncated } = compactBannerLabel(rawLabel);
  const count = backgroundWait?.count ?? 0;
  const tasks = backgroundWait?.tasks ?? [];
  const hasDetails = truncated || tasks.length > 1;
  const tooltipText = rawLabel
    ? previewDetailText(rawLabel)
    : "正在等待后台任务返回结果";

  return (
    <div
      data-testid="thread-background-waiting"
      role="status"
      className="mb-2 rounded-xl bg-secondary/65 px-3 py-2 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <ThreadStatusIndicator status="background_waiting" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" title={tooltipText}>
          <span className="shrink-0">正在等待</span>
          <span data-testid="thread-background-waiting-label" className="min-w-0 truncate font-medium text-foreground/85">
            {display}
          </span>
          {count > 1 && (
            <span className="shrink-0 text-[11px] text-muted-foreground">
              （共 {count} 个后台任务）
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasDetails && (
            <button
              type="button"
              data-testid="thread-background-waiting-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {expanded ? (
                <>
                  收起 <ChevronUp size={12} aria-hidden />
                </>
              ) : (
                <>
                  详情 <ChevronDown size={12} aria-hidden />
                </>
              )}
            </button>
          )}
          {canStop ? (
            <Btn
              size="xs"
              variant="outline"
              disabled={stopping}
              onClick={onStop}
              title="停止本轮，保留未执行的排队消息"
              className="shrink-0"
            >
              停止本轮
            </Btn>
          ) : (
            <span className="shrink-0 text-[11px]">等待结束</span>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div
          data-testid="thread-background-waiting-details"
          className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-[11px]"
        >
          {tasks.length > 1 ? (
            <ul className="space-y-1">
              {tasks.slice(0, 6).map((task) => (
                <li key={task.id} className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground/80" title={task.label}>
                    {compactBannerLabel(task.label).display}
                  </span>
                  <span className="shrink-0 rounded bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {task.kind}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <pre className="whitespace-pre-wrap break-all rounded-lg bg-background/60 p-2 font-mono text-[11px] leading-relaxed text-foreground/80">
              {previewDetailText(rawLabel)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
