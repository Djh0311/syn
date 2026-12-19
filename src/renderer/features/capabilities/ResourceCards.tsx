import type { ReactNode } from "react";
import { Plug } from "lucide-react";
import {
  ClaudeIcon,
  CursorIcon,
  DeepSeekIcon,
  DevinIcon,
  FactoryIcon,
  GeminiIcon,
  OpenAIIcon,
  OpenCodeIcon,
  WarpIcon,
} from "../../widgets/BrandIcons";
import { cn } from "../../ui";

interface McpIconSpec {
  bg: string;
  fg: string;
  node: ReactNode;
}

function makeBrandSpec(bg: string, fg: string, node: ReactNode): McpIconSpec {
  return { bg, fg, node };
}

function resolveKnownMcpIcon(rawId: string, rawName: string): McpIconSpec {
  const hay = `${rawId} ${rawName}`.toLowerCase();

  if (/\b(openai|codex|chatgpt)\b/.test(hay)) {
    return makeBrandSpec("bg-foreground/8", "text-foreground", <OpenAIIcon className="size-4" />);
  }
  if (/\b(claude|anthropic)\b/.test(hay)) {
    return makeBrandSpec("bg-[#d97757]/12", "text-[#d97757]", <ClaudeIcon className="size-4" />);
  }
  if (/\b(gemini|google)\b/.test(hay)) {
    return makeBrandSpec("bg-[#4285F4]/12", "text-[#4285F4]", <GeminiIcon className="size-4" />);
  }
  if (/\bdevin\b/.test(hay)) {
    return makeBrandSpec("bg-[#21C19A]/14", "text-[#21C19A]", <DevinIcon className="size-4" />);
  }
  if (/\bcursor\b/.test(hay)) {
    return makeBrandSpec("bg-foreground/8", "text-foreground", <CursorIcon className="size-4" />);
  }
  if (/\bdeepseek\b/.test(hay)) {
    return makeBrandSpec("bg-[#4D6BFE]/12", "text-[#4D6BFE]", <DeepSeekIcon className="size-4" />);
  }
  if (/\b(factory|droid)\b/.test(hay)) {
    return makeBrandSpec("bg-foreground/8", "text-foreground", <FactoryIcon className="size-4" />);
  }
  if (/\bwarp\b/.test(hay)) {
    return makeBrandSpec("bg-foreground/8", "text-foreground", <WarpIcon className="size-4" />);
  }
  if (/\bopencode\b/.test(hay)) {
    return makeBrandSpec("bg-foreground/8", "text-foreground", <OpenCodeIcon className="size-4" />);
  }

  if (/syn[-_ ]?vault/.test(hay)) {
    return makeBrandSpec(
      "bg-sky-500/12",
      "text-sky-600 dark:text-sky-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
        <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
        <path d="M9 7h6M9 11h4" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/readwise/.test(hay)) {
    return makeBrandSpec(
      "bg-amber-500/14",
      "text-amber-600 dark:text-amber-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M4 6h16M4 12h10M4 18h13" strokeLinecap="round" />
        <circle cx="18" cy="12" r="2.5" fill="currentColor" stroke="none" />
      </svg>,
    );
  }
  if (/notion/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
        <rect x="4" y="4" width="16" height="16" rx="3" />
        <path d="M9 16V8l6 8V8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/linear/.test(hay)) {
    return makeBrandSpec(
      "bg-indigo-500/12",
      "text-indigo-600 dark:text-indigo-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="12" cy="12" r="8" />
        <path d="M6.5 14.5 9.5 17.5M5.5 11.2 12.8 18.5M7.2 7.2 16.8 16.8" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/granola/.test(hay)) {
    return makeBrandSpec(
      "bg-emerald-500/12",
      "text-emerald-600 dark:text-emerald-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
        <path d="M12 4a6 6 0 0 0-6 6v4a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4v-4a6 6 0 0 0-6-6Z" />
        <path d="M9 11h6M10 14h4" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/telegram/.test(hay)) {
    return makeBrandSpec(
      "bg-sky-500/14",
      "text-sky-600 dark:text-sky-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path
          d="m21 5-3.2 14.2c-.2.9-.9 1.1-1.7.7l-4.5-3.3-2.2 2.1c-.2.2-.5.4-.9.4l.3-4.6 8.3-7.5c.4-.3-.1-.5-.6-.2L6.3 13.3 1.9 12c-.9-.3-.9-.9.2-1.3L19.8 4c.8-.3 1.4.2 1.2 1Z"
          strokeLinejoin="round"
        />
      </svg>,
    );
  }
  if (/textexpander/.test(hay)) {
    return makeBrandSpec(
      "bg-cyan-500/12",
      "text-cyan-600 dark:text-cyan-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
        <path d="M5 7h14M12 7v11M8 18h8" strokeLinecap="round" />
        <path d="m17 14 2.5 2.5L17 19" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/manus/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M12 3c2.8 0 5 2.4 5 5.4 0 2.6-1.4 4.8-3 6.6L12 20l-2-5c-1.6-1.8-3-4-3-6.6C7 5.4 9.2 3 12 3Z" />
        <circle cx="12" cy="8.5" r="1.8" fill="currentColor" stroke="none" />
      </svg>,
    );
  }
  if (/canva/.test(hay)) {
    return makeBrandSpec(
      "bg-cyan-500/14",
      "text-cyan-600 dark:text-cyan-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" />
        <path d="M14.8 9.2a4.1 4.1 0 1 0 .2 5.6" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/framer/.test(hay)) {
    return makeBrandSpec(
      "bg-blue-500/12",
      "text-blue-600 dark:text-blue-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path d="M6 4h12v5.5H12L6 4Zm0 5.5h6l6 5.5H6V9.5Zm0 5.5h6v5l-6-5Z" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/mobbin/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="4" y="5" width="7" height="14" rx="2" />
        <rect x="13" y="5" width="7" height="14" rx="2" />
      </svg>,
    );
  }
  if (/magic[-_ ]?patterns/.test(hay)) {
    return makeBrandSpec(
      "bg-purple-500/14",
      "text-purple-600 dark:text-purple-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z" strokeLinejoin="round" />
        <path d="M18 16v4M16 18h4" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/runway/.test(hay)) {
    return makeBrandSpec(
      "bg-teal-500/12",
      "text-teal-600 dark:text-teal-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="3.5" y="6" width="17" height="12" rx="2.5" />
        <polygon points="10.5 9.2 15.5 12 10.5 14.8" fill="currentColor" stroke="none" />
      </svg>,
    );
  }
  if (/elevenlabs/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden="true">
        <rect x="8" y="5" width="2.8" height="14" rx="1.2" />
        <rect x="13.2" y="5" width="2.8" height="14" rx="1.2" />
      </svg>,
    );
  }
  if (/higgsfield/.test(hay)) {
    return makeBrandSpec(
      "bg-orange-500/14",
      "text-orange-600 dark:text-orange-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="12" cy="12" r="7.5" />
        <circle cx="12" cy="12" r="2.8" />
        <path d="M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/codegraph/.test(hay)) {
    return makeBrandSpec(
      "bg-blue-500/12",
      "text-blue-600 dark:text-blue-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="6.5" cy="7" r="2.3" />
        <circle cx="17.5" cy="7" r="2.3" />
        <circle cx="12" cy="17.5" r="2.3" />
        <path d="M8.5 8.5 10.8 15.3M15.5 8.5 13.2 15.3M9 7h6" />
      </svg>,
    );
  }
  if (/github/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path
          d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>,
    );
  }
  if (/replit/.test(hay)) {
    return makeBrandSpec(
      "bg-orange-500/14",
      "text-orange-600 dark:text-orange-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="5" y="4.5" width="6.5" height="5" rx="1.2" />
        <rect x="12.5" y="9.5" width="6.5" height="5" rx="1.2" />
        <rect x="5" y="14.5" width="6.5" height="5" rx="1.2" />
      </svg>,
    );
  }
  if (/lovable/.test(hay)) {
    return makeBrandSpec(
      "bg-rose-500/14",
      "text-rose-600 dark:text-rose-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M12 19.5s-6.8-4.3-6.8-9.3A4.1 4.1 0 0 1 12 7a4.1 4.1 0 0 1 6.8 3.2c0 5-6.8 9.3-6.8 9.3Z" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/entire[-_ ]?review/.test(hay)) {
    return makeBrandSpec(
      "bg-emerald-500/12",
      "text-emerald-600 dark:text-emerald-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="11" cy="11" r="6.5" />
        <path d="m8.8 11 1.6 1.6 3.2-3.2M16 16l4 4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/gflow/.test(hay)) {
    return makeBrandSpec(
      "bg-indigo-500/12",
      "text-indigo-600 dark:text-indigo-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="6.5" cy="6.5" r="2.2" />
        <circle cx="6.5" cy="17.5" r="2.2" />
        <circle cx="17.5" cy="12" r="2.2" />
        <path d="M6.5 8.7v6.6M8.7 6.5c4 0 4 5.5 6.6 5.5" />
      </svg>,
    );
  }
  if (/jam/.test(hay)) {
    return makeBrandSpec(
      "bg-pink-500/14",
      "text-pink-600 dark:text-pink-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="4" y="5" width="16" height="14" rx="4" />
        <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
      </svg>,
    );
  }
  if (/playwright/.test(hay)) {
    return makeBrandSpec(
      "bg-emerald-500/14",
      "text-emerald-600 dark:text-emerald-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path d="M4 7.5c0-1.5 2-2.5 5-2.5s5 1 5 2.5v3.2c0 2.9-2.2 5.3-5 5.3s-5-2.4-5-5.3V7.5Z" />
        <path d="M12.5 9.5c1-.4 2.2-.5 3.5-.5 2.5 0 4 .9 4 2.2v2.6c0 2.5-1.8 4.7-4.3 4.7-1.5 0-2.8-.8-3.6-2" />
      </svg>,
    );
  }
  if (/supabase/.test(hay)) {
    return makeBrandSpec(
      "bg-emerald-500/14",
      "text-emerald-600 dark:text-emerald-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M13 3.5 5.5 13h6.3L11 20.5 18.5 11h-6.3L13 3.5Z" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/railway/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="12" cy="12" r="8" />
        <path d="M7.5 14.5h9M8.5 11.5h7a2 2 0 0 0-2-2h-3a2 2 0 0 0-2 2Z" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/cloudflare/.test(hay)) {
    return makeBrandSpec(
      "bg-amber-500/15",
      "text-amber-600 dark:text-amber-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M6.5 16.5h11a3 3 0 0 0 .4-6A4.8 4.8 0 0 0 8.5 9a3.5 3.5 0 0 0-2 7.5Z" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/sentry/.test(hay)) {
    return makeBrandSpec(
      "bg-violet-500/12",
      "text-violet-600 dark:text-violet-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path
          d="M12 4.5 19.5 18h-3.4a7.5 7.5 0 0 0-7.5-7.5M12 4.5 4.5 18h3.5m3.7 0h1.5a4.5 4.5 0 0 0-4.5-4.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>,
    );
  }
  if (/posthog/.test(hay)) {
    return makeBrandSpec(
      "bg-blue-500/14",
      "text-blue-600 dark:text-blue-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.1" aria-hidden="true">
        <path d="M4.5 17.5V12M9.5 17.5V7M14.5 17.5V10M19.5 17.5V5.5" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/langsmith/.test(hay)) {
    return makeBrandSpec(
      "bg-teal-500/14",
      "text-teal-600 dark:text-teal-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M7 15a4 4 0 0 1 0-6l2-2a4 4 0 0 1 6 0M17 9a4 4 0 0 1 0 6l-2 2a4 4 0 0 1-6 0" strokeLinecap="round" />
      </svg>,
    );
  }
  if (/openrouter/.test(hay)) {
    return makeBrandSpec(
      "bg-purple-500/12",
      "text-purple-600 dark:text-purple-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="6" cy="12" r="2.2" />
        <circle cx="18" cy="7" r="2.2" />
        <circle cx="18" cy="17" r="2.2" />
        <path d="M8.2 11.2 15.8 7.8M8.2 12.8l7.6 3.4" />
      </svg>,
    );
  }
  if (/ploy/.test(hay)) {
    return makeBrandSpec(
      "bg-sky-500/12",
      "text-sky-600 dark:text-sky-400",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M12 4 4.5 8.5 12 13l7.5-4.5L12 4Z" strokeLinejoin="round" />
        <path d="m4.5 13 7.5 4.5L19.5 13" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }
  if (/resend/.test(hay)) {
    return makeBrandSpec(
      "bg-foreground/8",
      "text-foreground",
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="3.5" y="6" width="17" height="12" rx="2.5" />
        <path d="m5 7.8 7 5.2 7-5.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }

  return makeBrandSpec("bg-secondary", "text-foreground/80", <Plug className="size-4" aria-hidden="true" />);
}

/** Crisp vendor mark with silent-normal container and optional corner alert dot only on error/needs_auth. */
export function McpVendorIcon({
  id,
  name,
  alertKind,
  size = "md",
  className,
}: {
  id: string;
  name: string;
  alertKind?: "error" | "warn" | null;
  size?: "sm" | "md";
  className?: string;
}) {
  const spec = resolveKnownMcpIcon(id, name);
  const boxSize = size === "sm" ? "size-7 rounded-lg" : "size-8 rounded-lg";
  return (
    <div
      className={cn(
        "relative flex shrink-0 items-center justify-center border border-border/70",
        boxSize,
        spec.bg,
        spec.fg,
        className,
      )}
    >
      {spec.node}
      {alertKind === "error" && (
        <span
          aria-hidden="true"
          title="连接异常"
          className="absolute -right-0.5 -top-0.5 size-2 rounded-full border border-card bg-destructive"
        />
      )}
      {alertKind === "warn" && (
        <span
          aria-hidden="true"
          title="需要授权"
          className="absolute -right-0.5 -top-0.5 size-2 rounded-full border border-card bg-warn"
        />
      )}
    </div>
  );
}
