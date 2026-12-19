import { toast } from "sonner";
import { setThreadDraft } from "./chatSessionStore";
import { updateDraftChat } from "./draftModelStore";
import { useWorkbench } from "./nodeConnectionStore";

export interface ComposerInsertOptions {
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  mode?: "append" | "newline";
  focus?: boolean;
  toastMessage?: string;
}

export interface ComposerInsertResult {
  inserted: boolean;
  target: "draft_chat" | "thread" | "clipboard" | "none";
}

function joinComposerText(existing: string, snippet: string, mode: "append" | "newline"): string {
  if (!existing.trim()) return snippet;
  if (mode === "newline") {
    return `${existing.replace(/\s+$/, "")}\n${snippet}`;
  }
  const spacer = /\s$/.test(existing) ? "" : " ";
  return `${existing}${spacer}${snippet}`;
}

function focusComposerTextarea() {
  if (typeof document === "undefined") return;
  const focusNow = () => {
    const el = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea");
    if (!el) return;
    el.focus();
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch (err) {
      console.warn("[composerInsert] setSelectionRange failed:", err);
    }
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusNow);
  else focusNow();
}

export function insertTextIntoComposer(text: string, options: ComposerInsertOptions = {}): ComposerInsertResult {
  const snippet = text.trim();
  if (!snippet) return { inserted: false, target: "none" };
  const mode = options.mode ?? "newline";
  const shouldFocus = options.focus !== false;
  const state = useWorkbench.getState();

  if (state.draftChat) {
    const next = joinComposerText(state.draftChat.text ?? "", snippet, mode);
    updateDraftChat({ text: next });
    if (shouldFocus) focusComposerTextarea();
    toast.success(options.toastMessage ?? "已带入当前对话输入框");
    return { inserted: true, target: "draft_chat" };
  }

  const targetNodeId = state.selected?.nodeId ?? options.nodeId;
  const targetThreadId = state.selected?.threadId ?? options.threadId;
  if (targetNodeId && targetThreadId) {
    const draftKey = `${targetNodeId}:${targetThreadId}`;
    const next = joinComposerText(state.draftsByThread[draftKey] ?? "", snippet, mode);
    setThreadDraft(draftKey, next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("syn-composer-focus", { detail: draftKey }));
    }
    if (shouldFocus) focusComposerTextarea();
    toast.success(options.toastMessage ?? "已带入当前对话输入框");
    return { inserted: true, target: "thread" };
  }

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(snippet).then(
      () => toast.success("当前无活跃对话，已复制到剪贴板"),
      (err) => {
        console.warn("[composerInsert] clipboard write failed:", err);
        toast.info(snippet);
      },
    );
    return { inserted: false, target: "clipboard" };
  }

  toast.info(snippet);
  return { inserted: false, target: "none" };
}

export function formatHarnessItemPrompt(item: {
  title: string;
  sourceLabel?: string | null;
  sourceHref?: string | null;
  waitingLabel?: string | null;
}): string {
  const cleanTitle = item.title.trim();
  const extras: string[] = [];
  if (item.waitingLabel?.trim()) extras.push(item.waitingLabel.trim());
  if (item.sourceLabel?.trim()) {
    extras.push(
      item.sourceHref?.trim()
        ? `出处：${item.sourceLabel.trim()}（${item.sourceHref.trim()}）`
        : `出处：${item.sourceLabel.trim()}`,
    );
  }
  const suffix = extras.length > 0 ? ` [${extras.join(" · ")}]` : "";
  return `关于项目条目「${cleanTitle}」${suffix}：`;
}
