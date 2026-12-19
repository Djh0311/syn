export type ThreadGavelAction = "archive" | "delete" | "discard_worktree";

export interface ThreadSummaryLookup {
  thread(id: string): { title?: string | null; projectId?: string | null };
  project(id: string): { name?: string | null };
}

const MAX_TITLE_CHARS = 60;
const MAX_PROJECT_CHARS = 40;

function compactText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

function shortThreadId(threadId: unknown): string | undefined {
  if (typeof threadId !== "string") return undefined;
  const trimmed = threadId.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 12 ? trimmed.slice(0, 8) : trimmed;
}

export function formatThreadGavelSummary(
  db: ThreadSummaryLookup,
  action: ThreadGavelAction,
  threadId?: unknown,
): string {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  let title: string | undefined;
  let projectName: string | undefined;

  if (id) {
    let projectId: string | undefined;
    try {
      const thread = db.thread(id);
      title = compactText(thread?.title, MAX_TITLE_CHARS);
      if (typeof thread?.projectId === "string" && thread.projectId.trim()) {
        projectId = thread.projectId.trim();
      }
    } catch {
      /* thread lookup fallback */
    }
    if (projectId) {
      try {
        projectName = compactText(db.project(projectId)?.name, MAX_PROJECT_CHARS);
      } catch {
        /* project lookup fallback */
      }
    }
  }

  if (title) {
    if (action === "discard_worktree") {
      return `丢弃对话「${title}」的未合并工作副本`;
    }
    const prefix = action === "delete" ? "永久删除对话" : "归档对话";
    return projectName ? `${prefix}「${title}」（项目：${projectName}）` : `${prefix}「${title}」`;
  }

  const fallbackId = shortThreadId(threadId);
  if (action === "discard_worktree") {
    return fallbackId ? `丢弃对话（${fallbackId}）的未合并工作副本` : "丢弃工作副本";
  }
  const prefix = action === "delete" ? "永久删除对话" : "归档对话";
  return fallbackId ? `${prefix}（${fallbackId}）` : prefix;
}
