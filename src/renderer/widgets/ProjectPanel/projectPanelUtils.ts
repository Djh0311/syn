import { toast } from "sonner";
import {
  extractCanonicalDiscussionRef,
  normalizeCanonicalDiscussionRef,
  type ProjectAwaitingDecisionItem,
  type ProjectHarnessPlanResolution,
  type ProjectIdeaItem,
  type ProjectSourceLink,
  type ProjectTodoItem,
} from "../../../shared/contracts/projectHarnessPlan";
import type { ProjectHarnessVerifyState } from "../../../shared/contracts/projectHarnessVerify";
import type { HarnessSliceStatus } from "../../store/projectHarnessStore";
import { openFilePreview } from "../../store/workbenchStore";

export { extractCanonicalDiscussionRef, normalizeCanonicalDiscussionRef };

/**
 * Delegates directly to the shared single-source-of-truth canonicalizer in
 * `shared/contracts/projectHarnessPlan.ts` so frontend and backend stay byte-for-byte aligned.
 */
export function normalizeDiscussionRef(
  ref?: string | null,
  source?: ProjectSourceLink | null,
): string | null {
  return extractCanonicalDiscussionRef({ discussionRef: ref, source });
}

/**
 * Frontend safety deduplication: if an idea shares the exact same canonical
 * `discussionRef` (`<relPath>.md#item-<8hex>`) as any todo item, hide the duplicate idea.
 */
export function deduplicateIdeasAgainstTodos(
  todos: readonly ProjectTodoItem[],
  ideas: readonly ProjectIdeaItem[],
): ProjectIdeaItem[] {
  const todoRefs = new Set<string>();
  for (const todo of todos) {
    const normalized = extractCanonicalDiscussionRef(todo);
    if (normalized) todoRefs.add(normalized);
  }
  if (todoRefs.size === 0) return [...ideas];
  return ideas.filter((idea) => {
    const normalized = extractCanonicalDiscussionRef(idea);
    return !normalized || !todoRefs.has(normalized);
  });
}

export function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso.slice(0, 10);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

export function formatCompactTimestamp(iso?: string | null, now = Date.now()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const diffMs = Math.max(0, now - d.getTime());
  if (diffMs < 60_000) return "刚刚";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function appendNodeIdQuery(rawUrl: string, nodeId: string): string {
  const [withoutHash, hash] = rawUrl.split("#");
  const [base, existingQuery] = withoutHash.split("?");
  const params = new URLSearchParams(existingQuery ?? "");
  params.set("nodeId", nodeId);
  const query = params.toString();
  return `${base}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`;
}

function splitPathAndAnchor(raw: string): { path: string; anchor: string | null } {
  const idx = raw.indexOf("#");
  if (idx < 0) return { path: raw.trim(), anchor: null };
  const path = raw.slice(0, idx).trim();
  const anchor = raw.slice(idx + 1).trim() || null;
  return { path, anchor };
}

export function openProjectSourceLink(
  source: ProjectSourceLink,
  ctx: {
    nodeId: string;
    projectId: string;
    onOpenThread: (nodeId: string, threadId: string) => void;
  },
): void {
  const href = source.href.trim();
  if (!href) return;

  if (/^kb:\/\//i.test(href)) {
    const { path, anchor } = splitPathAndAnchor(href.replace(/^kb:\/\//i, "").replace(/^\/+/, ""));
    if (!path) return;
    openFilePreview({
      nodeId: ctx.nodeId,
      projectId: ctx.projectId,
      relPath: path,
      kbRelPath: path,
      anchor: source.anchor ?? anchor,
      preserveMainSelection: true,
    });
    return;
  }

  if (/^thread:\/\//i.test(href)) {
    const threadId = href.replace(/^thread:\/\//i, "").replace(/^\/+/, "").split(/[?#]/)[0]?.trim();
    if (threadId) ctx.onOpenThread(ctx.nodeId, threadId);
    return;
  }

  if (/^syn:\/\/\/?rooms\//i.test(href) || /^syn:\/\/\/?inbox\b/i.test(href)) {
    const urlWithNode = appendNodeIdQuery(href, ctx.nodeId);
    window.dispatchEvent(
      new CustomEvent("syn:deep-link", { detail: { url: urlWithNode, nodeId: ctx.nodeId } }),
    );
    return;
  }

  if (/^https?:\/\//i.test(href)) {
    if (window.synDesktop?.openExternal) {
      void window.synDesktop.openExternal(href).catch((err) => {
        console.warn("[ProjectPanel] openExternal failed:", err);
        toast.error("无法打开外部链接");
      });
    } else {
      window.open(href, "_blank", "noopener,noreferrer");
    }
    return;
  }

  const parsed = splitPathAndAnchor(source.resolvedRelPath?.trim() || href);
  const relPath = parsed.path.replace(/^\.\//, "");
  if (!relPath) return;
  openFilePreview({
    nodeId: ctx.nodeId,
    projectId: ctx.projectId,
    threadId: null,
    relPath,
    anchor: source.anchor ?? parsed.anchor,
    preserveMainSelection: true,
  });
}

export function openAwaitingDecisionTarget(
  item: ProjectAwaitingDecisionItem,
  plan: ProjectHarnessPlanResolution | null,
  ctx: {
    nodeId: string;
    projectId: string;
    onOpenThread: (nodeId: string, threadId: string) => void;
  },
): void {
  if (item.inboxItemId) {
    const url = `syn://inbox?itemId=${encodeURIComponent(item.inboxItemId)}&nodeId=${encodeURIComponent(ctx.nodeId)}`;
    window.dispatchEvent(new CustomEvent("syn:deep-link", { detail: { url, nodeId: ctx.nodeId } }));
    return;
  }
  if (item.source) {
    openProjectSourceLink(item.source, ctx);
    return;
  }
  const relPath = plan?.entryPlanRelPath ?? "docs/harness/plan.md";
  openFilePreview({
    nodeId: ctx.nodeId,
    projectId: ctx.projectId,
    threadId: null,
    relPath,
    anchor: item.decisionId ? item.decisionId : null,
    preserveMainSelection: true,
  });
}

export interface VerifyBadgePresentation {
  tone: "ok" | "warn" | "danger" | "info" | "muted";
  label: string;
  title: string;
}

export function resolveVerifyBadgeMeta(
  verify: ProjectHarnessVerifyState | null,
  verifyStatus: HarnessSliceStatus,
  verifyError?: string | null,
): VerifyBadgePresentation {
  if (verifyStatus === "offline") {
    return { tone: "muted", label: "验收 · 设备离线", title: "设备离线，无法读取实时验收状态" };
  }
  if (verifyStatus === "error" || Boolean(verifyError)) {
    const prevDate = formatShortDate(verify?.summary.latestRanAt);
    return {
      tone: "warn",
      label: prevDate ? `⚠ 验收状态读取失败 · 上次记录 ${prevDate}` : "⚠ 验收状态读取失败",
      title: verifyError || "读取项目验收状态失败，点击展开重试",
    };
  }
  if (verifyStatus === "loading" && !verify) {
    return { tone: "muted", label: "验收读取中…", title: "正在读取项目验收记录" };
  }
  if (!verify) {
    return { tone: "muted", label: "未读取验收", title: "点击展开验收详情" };
  }

  const s = verify.summary;
  const datePart = formatShortDate(s.latestRanAt);

  switch (s.overallStatus) {
    case "pass": {
      const counts =
        s.totalPassedTests != null
          ? `${s.totalPassedTests.toLocaleString()} 过 / ${s.totalFailedTests ?? 0} 败`
          : `${s.passedCommands} 项通过`;
      return {
        tone: "ok",
        label: `✓ 验收${datePart ? ` ${datePart}` : ""} · ${counts}`,
        title: s.statusLabel || "全量验收已通过",
      };
    }
    case "stale":
      return {
        tone: "warn",
        label: "待复验 · 上次通过后代码有改动",
        title: s.gaps.join("；") || s.statusLabel,
      };
    case "fail":
      return {
        tone: "danger",
        label:
          s.failedCommands > 0
            ? `✕ 验收失败（${s.failedCommands} 项未过）`
            : "✕ 验收失败",
        title: s.gaps.join("；") || s.statusLabel,
      };
    case "zero_tests_fail":
      return {
        tone: "danger",
        label: "✕ 0 用例假绿已拦截",
        title: s.gaps.join("；") || s.statusLabel,
      };
    case "running":
      return {
        tone: "info",
        label: `验收运行中（${verify.activeRuns.length || 1}）`,
        title: s.statusLabel || "正在运行验收命令",
      };
    case "partial_missing":
    case "partial_scope":
    case "checks_only":
    case "incomplete_evidence":
      return {
        tone: "warn",
        label: s.statusLabel || "验收证据不完整",
        title: s.gaps.join("；") || s.statusLabel,
      };
    case "unconfigured":
      return {
        tone: "muted",
        label: s.statusLabel || "未配置验收命令",
        title: "项目尚未登记验收命令",
      };
    case "never_run":
      return {
        tone: "muted",
        label: s.statusLabel || "尚未运行验收",
        title: "已登记验收命令，尚未运行过",
      };
  }
}
