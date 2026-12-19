import type { NodeView } from "./nodeConnectionStore";
import type { P0BlockerItem } from "./unifiedInbox";
import type { UiMeta } from "./uiMetaClient";

export const localShortcutSelector = ".xterm,[data-terminal-pane],.monaco-editor,.cm-editor,.CodeMirror,.ace_editor,[data-code-editor]";
export function shortcutBlocked(e: {isComposing?: boolean; keyCode?: number; defaultPrevented?: boolean}, target: Element | null, active = target) {
  return !!(e.defaultPrevented || e.isComposing || e.keyCode === 229 || target?.closest(localShortcutSelector) || active?.closest(localShortcutSelector));
}
export const nonMainComposerSelector =
  "[data-testid='chat-right-dock'],[data-subagent-drawer],[data-side-drawer],[data-drawer-composer],#work-panel,[role='dialog']";
export function composerPermissionKey(
  e: { key: string; shiftKey: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
  active: Element | null,
) {
  return (
    e.key === "Tab" &&
    e.shiftKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !!active?.matches("[data-chat-composer] textarea") &&
    !active.closest(nonMainComposerSelector)
  );
}
export function nextPermission(mode?: string | null): "ask" | "auto" | "bypass" {
  return mode === "ask" ? "auto" : mode === "auto" ? "bypass" : "ask";
}
export class ConversationHistory {
  entries: string[] = [];
  index = -1;
  visit(key: string) {
    if (this.entries[this.index] === key) return;
    this.entries = [...this.entries.slice(0, this.index + 1), key].slice(-20);
    this.index = this.entries.length - 1;
  }
  move(delta: number) {
    this.index = Math.max(0, Math.min(this.entries.length - 1, this.index + delta));
    return this.entries[this.index];
  }
}
export interface Attention { key: string; nodeId: string; threadId?: string; status: string; approval?: boolean; unread?: boolean }
export function attentionQueue(items: Attention[]) {
  const rank = (t: Attention) => t.approval || t.status === "waiting_approval" ? 0 : ["error","load_error"].includes(t.status) ? 1 : t.status === "idle" && t.unread ? 2 : 3;
  return items.filter(t => rank(t) < 3).sort((a,b) => rank(a)-rank(b));
}
/** Decisions and errors come from the unified inbox. Unread completions remain a UI preference. */
export function workbenchAttention(
  nodes: Record<string, NodeView>, unread: ReadonlySet<string>, meta: Record<string, UiMeta>,
  blockers: readonly Pick<P0BlockerItem, "id" | "nodeId" | "kind" | "threadId">[],
) {
  const targets = new Map<string, Attention>();
  for (const item of blockers) {
    if (!["approval", "thread_error", "gavel"].includes(item.kind)) continue;
    const { nodeId, threadId } = item;
    const key = threadId ? JSON.stringify([nodeId, threadId]) : item.id;
    if (targets.get(key)?.approval) continue;
    targets.set(key, {
      key, nodeId, threadId: nodes[nodeId]?.status === "online" ? threadId : undefined,
      status: item.kind === "thread_error" ? "error" : "waiting_approval", approval: item.kind !== "thread_error",
    });
  }
  for (const node of Object.values(nodes)) {
    if (node.status !== "online") continue;
    const nodeId = node.config.nodeId;
    for (const t of node.snapshot?.threads ?? []) {
      if (t.archived || t.status !== "idle") continue;
      const key = JSON.stringify([nodeId, t.threadId]);
      if (!targets.has(key) && (unread.has(key) || meta[nodeId]?.[t.threadId]?.unread)) {
        targets.set(key, {key, nodeId, threadId: t.threadId, status:t.status, unread:true});
      }
    }
  }
  return attentionQueue([...targets.values()]);
}

export function nextAttention(items: Attention[], current?: string) {
  const queue = attentionQueue(items);
  // Cycle within the highest priority group; lower priority never displaces an approval.
  const top = queue[0];
  if (!top) return;
  const priority = (t: Attention) => t.approval || t.status === "waiting_approval" ? 0 : ["error","load_error"].includes(t.status) ? 1 : 2;
  const group = queue.filter(t => priority(t) === priority(top));
  return group[(group.findIndex(t => t.key === current) + 1) % group.length];
}
export function focusNext(regions: HTMLElement[], active: Element | null) {
  const exact = regions.findIndex(r => r === active);
  const index = exact >= 0 ? exact : regions.findLastIndex(r => r.contains(active));
  const next = regions[(index + 1) % regions.length];
  if (next) { if (!next.matches("input,textarea,button,[tabindex]")) next.tabIndex = -1; next.focus(); }
}
export const shortcutHelp = [
  ["新建草稿对话", "N"], ["下一个待处理", "Shift+U"], ["对话后退 / 前进", "[ / ]"],
  ["前九条活跃对话", "1–9"], ["快捷键速查", "/"],
] as const;

export interface ShortcutItem {
  label: string;
  keys: string | { mac: string; win: string };
}

export interface ShortcutGroup {
  group: string;
  items: readonly ShortcutItem[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    group: "全局与导航",
    items: [
      { label: "全局搜索与跳转", keys: { mac: "⌘K", win: "Ctrl+K" } },
      { label: "新建草稿对话", keys: { mac: "⌘N", win: "Ctrl+N" } },
      { label: "展开 / 收起对话列表", keys: { mac: "⌘B", win: "Ctrl+B" } },
      { label: "展开 / 收起右侧栏", keys: { mac: "⌘\\", win: "Ctrl+\\" } },
      { label: "下一个待处理", keys: { mac: "⌘⇧U", win: "Ctrl+Shift+U" } },
      { label: "对话后退 / 前进", keys: { mac: "⌘[ / ⌘]", win: "Ctrl+[ / Ctrl+]" } },
      { label: "前九条活跃对话", keys: { mac: "⌘1–9", win: "Ctrl+1–9" } },
      { label: "区域焦点轮转", keys: "F6" },
      { label: "标记「这里别扭」", keys: { mac: "⌘⇧.", win: "Ctrl+Shift+." } },
      { label: "快捷键速查", keys: { mac: "⌘/", win: "Ctrl+/" } },
      { label: "关闭弹窗或菜单", keys: "Esc" },
    ],
  },
  {
    group: "对话与输入",
    items: [
      { label: "发送 / 运行中插话", keys: "Enter" },
      { label: "运行中排队发送", keys: { mac: "⌘Enter", win: "Ctrl+Enter" } },
      { label: "换行", keys: "Shift+Enter" },
      { label: "暂存当前草稿", keys: { mac: "⌘⇧S / Ctrl+S", win: "Ctrl+S" } },
      { label: "回溯历史输入", keys: "↑ / ↓" },
      { label: "输入框切换权限", keys: "Shift+Tab" },
    ],
  },
  {
    group: "底部终端",
    items: [
      { label: "展开 / 收起底部终端", keys: "Ctrl+`" },
      { label: "终端内搜索", keys: { mac: "⌘F", win: "Ctrl+F" } },
      { label: "终端选区问 AI", keys: { mac: "⌘⇧L", win: "Ctrl+Shift+L" } },
    ],
  },
];

export function formatShortcutKeys(keys: ShortcutItem["keys"], mac: boolean): string {
  return typeof keys === "string" ? keys : mac ? keys.mac : keys.win;
}

export function projectSubmitKey(e: {key:string; metaKey:boolean; ctrlKey:boolean; altKey:boolean; shiftKey:boolean; isComposing?:boolean; keyCode?:number}) {
  return e.key === "Enter" && e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
}
