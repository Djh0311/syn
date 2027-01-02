import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ArchiveRestore, ArrowLeft, Bot, FileText, MessageSquarePlus, TerminalSquare } from "lucide-react";
import { toast } from "sonner";
import { ProjectImage } from "./MarkdownBody";
import { ThreadImageGalleryTrigger } from "./ThreadImageGallery";
import { routeLabel } from "./RouteMetadata";
import { DEFAULT_OPENING_DOCS } from "../../../shared/openingDocsDefaults";
import { OpeningDocsPopover, ThreadOpeningDocs, type OpeningDocToggleItem } from "./OpeningDocsPopover";
import { Btn, Dot, RightPanelContext, Tag, cn, useLeftTitlebarInset, useTitlebarInset } from "../../ui";
import {
  attachmentDisplayName,
  isImageAttachment,
  type KernelSnapshot,
  type RetryLineage,
  type StartupContextPayload,
  type TranscriptItem,
} from "../../../shared/protocol";
import {
  errorLabel,
  openBotThreadInMain,
  openClaudeTerminalResume,
  queueMessage,
  queueMessageToNode,
  sendMessage,
  sendMessageToNode,
  setThreadDraft,
  setThreadReferences,
  setThreadWorkflows,
  statusColor,
  statusLabel,
  steerMessage,
  steerMessageToNode,
  updateThread,
  uploadAttachment,
  useWorkbench,
  type DocRef,
  type NodeView,
} from "../../store/workbenchStore";
import { getComposerEntry, mergeFailedDraftText, saveComposerDraft } from "../../store/composerEnhancements";
import { addQuote, useQuoteSelection, type QuoteSelection } from "../../store/quoteSelection";

import {
  canAcceptDraftKey, clearDraftAttachments, clearDraftNotice, getDraftAttachments, getDraftNotice,
  MAX_ATTACHMENTS_PER_DRAFT, notifyDraftAttachments, setDraftNotice, subscribeDraftAttachments, writeDraftEntries,
  type DraftAttachmentEntry, type Files,
} from "../../store/draftAttachments";
export { clearDraftAttachments, clearDraftNotice, getDraftAttachments, writeDraftEntries, type DraftAttachmentEntry, type Files };

const uploadedImages = new WeakMap<File, { key: string; attachment: Files[number] }>();
export const enableModelsHint = "这个智能体还没有开启任何模型，请到「用量 → 账号与分流」里开启";
export const noCatalogHint = "这个智能体暂时没有返回模型列表，可稍后再刷新";

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("syn:release-idle-memory", () => {
    // Draft attachments are user-authored, unsent input rather than disposable
    // preview cache. Object URLs are already owned and revoked by their thumbnail
    // components; this event must not delete the only File reference.
    notifyDraftAttachments();
  });
}

function isPreviewableImageFile(file: File): boolean {
  if (file.type && file.type !== "application/octet-stream") {
    return /^image\/(?:png|jpe?g|gif|webp|svg\+xml)$/i.test(file.type);
  }
  return /\.(?:png|jpe?g|gif|webp|svg)$/i.test(file.name);
}

export function useImageDraft(key: string) {
  const [, bump] = useState(0);
  useEffect(() => subscribeDraftAttachments(() => bump(n => n + 1)), []);
  const entries = getDraftAttachments(key);
  const notice = getDraftNotice(key);

  function add(incoming: File[]) {
    if (!incoming.length) return;
    const oversized = incoming.filter((f) => f.size > 10 * 1024 * 1024);
    const valid = incoming.filter((f) => f.size <= 10 * 1024 * 1024);
    const messages: string[] = [];
    if (oversized.length > 0) {
      const msg = `单个附件不能超过 10 MiB，未加入：${oversized.map((f) => f.name || "附件").join("、")}`;
      messages.push(msg);
      toast.error(msg);
    }
    const current = getDraftAttachments(key);
    const remaining = Math.max(0, MAX_ATTACHMENTS_PER_DRAFT - current.length);
    const accepted = valid.slice(0, remaining);
    const overflow = valid.slice(remaining);
    if (overflow.length > 0) {
      const overflowPreview = overflow.slice(0, 5).map((f) => f.name || "附件").join("、");
      const suffix = overflow.length > 5 ? ` 等 ${overflow.length} 个文件` : "";
      const msg = `单条消息最多添加 ${MAX_ATTACHMENTS_PER_DRAFT} 个附件，未加入：${overflowPreview}${suffix}`;
      messages.push(msg);
      toast.warning(msg);
    }
    const next = [...current, ...accepted.map((file): DraftAttachmentEntry => ({ kind: "file", file }))];
    if (next.length && !canAcceptDraftKey(key)) {
      const msg = "附件草稿较多，本次未加入；请先发送或清理其他对话的附件";
      messages.push(msg);
      toast.warning(msg);
    } else if (next.length) writeDraftEntries(key, next);
    setDraftNotice(key, messages.join("；"));
  }
  function setEntries(nextEntries: DraftAttachmentEntry[]) {
    clearDraftNotice(key);
    writeDraftEntries(key, nextEntries.slice(0, MAX_ATTACHMENTS_PER_DRAFT));
  }
  function setUploaded(attachments?: Files, replacedEntries?: readonly DraftAttachmentEntry[]) {
    clearDraftNotice(key);
    const tail = replacedEntries
      ? (getDraftAttachments(key)).filter((e) => !replacedEntries.includes(e))
      : [];
    writeDraftEntries(
      key,
      [
        ...(attachments ?? []).map((attachment): DraftAttachmentEntry => ({ kind: "uploaded", attachment })),
        ...tail,
      ].slice(0, MAX_ATTACHMENTS_PER_DRAFT),
    );
  }
  function clearSubmitted(sentAttachments?: Files) {
    clearDraftNotice(key);
    if (!sentAttachments?.length) { notifyDraftAttachments(); return; }
    const sentPaths = new Set(sentAttachments.map((a) => a.relPath));
    const remaining = (getDraftAttachments(key)).filter(
      (e) => e.kind !== "uploaded" || !sentPaths.has(e.attachment.relPath),
    );
    writeDraftEntries(key, remaining);
  }
  function removeEntry(target: DraftAttachmentEntry) {
    const current = getDraftAttachments(key);
    clearDraftNotice(key);
    writeDraftEntries(key, current.filter((e) => e !== target));
  }
  function clear() { clearDraftAttachments(key); }
  function clearNotice() { clearDraftNotice(key); }
  return { entries, notice, add, setEntries, setUploaded, clearSubmitted, removeEntry, clear, clearNotice };
}

function DraftThumbnail({ file, remove }: { file: File; remove: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!isPreviewableImageFile(file)) {
      setUrl("");
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    setUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [file]);
  if (!isPreviewableImageFile(file)) {
    return (
      <span data-attachment-capsule={file.name} className="mr-1 mb-1 inline-flex items-center gap-1 rounded-full border bg-accent/60 px-2.5 py-1 text-xs">
        <FileText size={12} className="shrink-0 text-muted-foreground" />
        <span>{file.name || "附件"}</span>
        <button type="button" aria-label={"移除 " + file.name} onClick={remove}>×</button>
      </span>
    );
  }
  return (
    <span className="mr-1 mb-1 inline-flex items-center gap-1 rounded-lg border p-1">
      <img src={url || undefined} alt={file.name} className="size-12 object-contain" />
      <button type="button" aria-label={"移除 " + file.name} onClick={remove}>×</button>
    </span>
  );
}

export function DraftAttachmentChip({
  entry,
  nodeId,
  projectId,
  threadId,
  remove,
}: {
  entry: DraftAttachmentEntry;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  remove: () => void;
}) {
  if (entry.kind === "file") {
    return <DraftThumbnail file={entry.file} remove={remove} />;
  }
  const att = entry.attachment;
  const name = attachmentDisplayName(att);
  if (isImageAttachment(att)) {
    return (
      <span className="mr-1 mb-1 inline-flex items-center gap-1 rounded-lg border p-1">
        <ProjectImage src={att.relPath} alt={name} mimeType={att.mimeType} contextNodeId={nodeId} contextProjectId={projectId} contextThreadId={threadId} sourceOrigin={att.sourceOrigin} />
        <button type="button" aria-label={"移除 " + name} onClick={remove}>×</button>
      </span>
    );
  }
  return (
    <span data-attachment-capsule={name} className="mr-1 mb-1 inline-flex items-center gap-1 rounded-full border bg-accent/60 px-2.5 py-1 text-xs">
      <FileText size={12} className="shrink-0 text-muted-foreground" />
      <span>{name}</span>
      <button type="button" aria-label={"移除 " + name} onClick={remove}>×</button>
    </span>
  );
}

export async function uploadAttachments(nodeId: string, projectId: string, threadId: string | undefined, entries: DraftAttachmentEntry[]) {
  const attachments: Files = [];
  const key = JSON.stringify([nodeId, projectId, threadId]);
  for (const entry of entries) {
    if (entry.kind === "uploaded") {
      attachments.push(entry.attachment);
      continue;
    }
    const { file } = entry;
    const cached = uploadedImages.get(file);
    if (cached?.key === key) {
      attachments.push(cached.attachment);
      continue;
    }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(Error("读取附件失败"));
      reader.readAsDataURL(file);
    });
    const result = await uploadAttachment(nodeId, projectId, { fileName: file.name, mimeType: file.type, contentBase64: data }, threadId);
    const attachment = { relPath: result.relPath, sizeBytes: result.sizeBytes, mimeType: result.mimeType || file.type || undefined, name: file.name || "attachment" };
    uploadedImages.set(file, { key, attachment });
    attachments.push(attachment);
  }
  return attachments;
}

const attachmentIdentity = (e: DraftAttachmentEntry): File | string => (e.kind === "file" ? e.file : e.attachment.relPath);
function dedupeDraftAttachments(list: readonly DraftAttachmentEntry[]): DraftAttachmentEntry[] {
  const seen = new Set<File | string>();
  return list.filter((item) => { const k = attachmentIdentity(item); return seen.has(k) ? false : (seen.add(k), true); });
}
export function mergeDraftAttachmentEntries(restored: readonly DraftAttachmentEntry[], existing: readonly DraftAttachmentEntry[]): DraftAttachmentEntry[] {
  return mergeDraftAttachmentEntriesDetailed(restored, existing).entries;
}
export function mergeDraftAttachmentEntriesDetailed(
  restored: readonly DraftAttachmentEntry[],
  existing: readonly DraftAttachmentEntry[],
): { entries: DraftAttachmentEntry[]; overflow: DraftAttachmentEntry[] } {
  const all = dedupeDraftAttachments([...restored, ...existing]);
  if (all.length <= MAX_ATTACHMENTS_PER_DRAFT) return { entries: all, overflow: [] };
  const existingDeduped = dedupeDraftAttachments(existing).slice(0, MAX_ATTACHMENTS_PER_DRAFT);
  const existingKeys = new Set(existingDeduped.map(attachmentIdentity));
  const remainingRestored = dedupeDraftAttachments(restored).filter((e) => !existingKeys.has(attachmentIdentity(e)));
  const keepCount = Math.max(0, MAX_ATTACHMENTS_PER_DRAFT - existingDeduped.length);
  return { entries: [...remainingRestored.slice(0, keepCount), ...existingDeduped], overflow: remainingRestored.slice(keepCount) };
}
export function restoreMergedDraftAttachments(key: string, restored: readonly DraftAttachmentEntry[]) {
  if (!restored.length) return;
  const { entries, overflow } = mergeDraftAttachmentEntriesDetailed(restored, getDraftAttachments(key));
  writeDraftEntries(key, entries);
  if (overflow.length > 0) {
    const names = overflow.slice(0, 5).map((e) => (e.kind === "file" ? e.file.name || "附件" : attachmentDisplayName(e.attachment))).join("、");
    const msg = `恢复失败附件时超出单条 ${MAX_ATTACHMENTS_PER_DRAFT} 个上限，已保留当前新加附件，未恢复：${names}${overflow.length > 5 ? ` 等 ${overflow.length} 个` : ""}`;
    setDraftNotice(key, msg);
    toast.warning(msg);
  }
}

/** Force-refill a failed message draft in front of any newer input and persist to both store and localStorage. */
export function restoreFailedThreadDraft(params: {
  draftKey: string;
  failedText: string;
  workflows?: readonly string[];
  refs?: readonly string[];
  attachments?: readonly DraftAttachmentEntry[];
  uploaded?: Files;
  quotes?: readonly QuoteSelection[];
  docRef?: DocRef | null;
  error?: unknown;
  silentToast?: boolean;
}) {
  const {
    draftKey,
    failedText,
    workflows = [],
    refs = [],
    attachments = [],
    uploaded,
    quotes = [],
    docRef,
    error,
    silentToast = false,
  } = params;
  const st = useWorkbench.getState();
  const storeText = st.draftsByThread[draftKey] ?? "";
  const cachedText = getComposerEntry(draftKey).draft?.text ?? "";
  const currentText = storeText.trim() ? storeText : cachedText;
  const mergedText = mergeFailedDraftText(failedText, currentText);

  const mergedRefs = [...new Set([...refs, ...(st.referencedIdsByKey?.[draftKey] ?? [])])];
  const mergedWorkflows = [...new Set([...workflows, ...(st.selectedWorkflowIdsByKey?.[draftKey] ?? [])])];

  setThreadDraft(draftKey, mergedText);
  if (mergedRefs.length) setThreadReferences(draftKey, mergedRefs);
  if (mergedWorkflows.length) setThreadWorkflows(draftKey, mergedWorkflows);
  if (docRef && !useWorkbench.getState().pendingDocRef) {
    useWorkbench.setState({ pendingDocRef: docRef });
  }
  for (const q of quotes) {
    const existingQuotes = useQuoteSelection.getState().quotes[draftKey] ?? [];
    if (!existingQuotes.includes(q)) addQuote(draftKey, q);
  }

  const restoredAttachments: DraftAttachmentEntry[] = uploaded?.length
    ? uploaded.map((attachment) => ({ kind: "uploaded", attachment }))
    : [...attachments];
  if (restoredAttachments.length) {
    restoreMergedDraftAttachments(draftKey, restoredAttachments);
  }

  if (mergedText) {
    const prevEntry = getComposerEntry(draftKey);
    saveComposerDraft(draftKey, {
      text: mergedText,
      refs: mergedRefs,
      workflows: mergedWorkflows,
      cursor: mergedText.length,
      fragments: prevEntry.fragments,
    });
  }

  if (!silentToast) {
    const detail = error !== undefined ? errorLabel(error) : "";
    toast.error(detail ? `上条消息发送失败，已自动填回输入框：${detail}` : "上条消息发送失败，已自动填回输入框");
  }
}

type ThreadSendTail = [
  workflowIds?: string[],
  refs?: string[],
  attachments?: Files,
  retryOf?: RetryLineage,
  effort?: string | null,
];

export function submitChatMessage(
  running: boolean,
  threadId: string,
  text: string,
  entryId: string,
  modelChoice?: string,
  workflowIds?: string[],
  refs?: string[],
  queued = false,
  attachments?: Files,
  retryOf?: RetryLineage,
  effort?: string | null,
  nodeId?: string,
) {
  const modelId = modelChoice === undefined ? undefined : modelChoice || null;
  const finalMsg = text.trim() ? text : "";
  const tail: ThreadSendTail =
    effort !== undefined
      ? [workflowIds, refs, attachments, retryOf, effort]
      : retryOf
        ? [workflowIds, refs, attachments, retryOf]
        : attachments?.length
          ? [workflowIds, refs, attachments]
          : refs?.length
            ? [workflowIds, refs]
            : workflowIds?.length
              ? [workflowIds]
              : [];
  if (nodeId) {
    const sendToNode = queued ? queueMessageToNode : running ? steerMessageToNode : sendMessageToNode;
    return sendToNode(nodeId, threadId, finalMsg, entryId, modelId, ...tail);
  }
  const send = queued ? queueMessage : running ? steerMessage : sendMessage;
  return send(threadId, finalMsg, entryId, modelId, ...tail);
}

export function composeDocMessage(text: string, relPath?: string) {
  return relPath
    ? `【引用知识库：${relPath}】\n（可用 kb_read 工具或 syn kb read ${JSON.stringify(relPath)} 读取全文）\n${text.trim() || "请基于这篇文档给我梳理结论和下一步建议"}`
    : text.trim();
}

export function deriveThreadTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  if (!firstLine) return "新对话";
  return firstLine.length > 26 ? firstLine.slice(0, 26) + "…" : firstLine;
}

export { OpeningDocsPopover, type OpeningDocToggleItem };

export function ContextBadge({
  ctx,
  enabled = DEFAULT_OPENING_DOCS.whoamiEnabled,
  applied = false,
  attempted = false,
  locked = false,
  busy = false,
  toggle,
  whoami,
  agentsMd,
  firstTurnSent = false,
  placement = "top",
  align = "end",
  compact = false,
  onToggleWhoami,
  onToggleAgentsMd,
}: {
  ctx: StartupContextPayload;
  enabled?: boolean;
  applied?: boolean;
  attempted?: boolean;
  locked?: boolean;
  busy?: boolean;
  toggle?: () => Promise<void> | void;
  whoami?: OpeningDocToggleItem;
  agentsMd?: OpeningDocToggleItem;
  firstTurnSent?: boolean;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  compact?: boolean;
  onToggleWhoami?: (next: boolean) => Promise<void> | void;
  onToggleAgentsMd?: (next: boolean) => Promise<void> | void;
}) {
  const resolvedWhoami: OpeningDocToggleItem = whoami ?? {
    enabled,
    applied,
    attempted,
    available: ctx.available,
  };
  const resolvedAgents: OpeningDocToggleItem = agentsMd ?? {
    enabled: true,
    applied: false,
    available: ctx.agentsMd?.available ?? false,
  };
  return (
    <OpeningDocsPopover
      ctx={ctx}
      whoami={resolvedWhoami}
      agentsMd={resolvedAgents}
      firstTurnSent={firstTurnSent}
      locked={locked}
      busy={busy}
      placement={placement}
      align={align}
      compact={compact}
      onToggleWhoami={onToggleWhoami ?? (toggle ? () => toggle() : undefined)}
      onToggleAgentsMd={onToggleAgentsMd}
    />
  );
}

export const ThreadContext = ThreadOpeningDocs;

export function floatingBodyReserve(_state: "expanded" | "collapsed" | "hidden" | undefined) {
  return "";
}

export function floatingDockReserve(_state: "expanded" | "collapsed" | "hidden" | undefined) {
  return "";
}

export function floatingStickyRightClass(_state: "expanded" | "collapsed" | "hidden" | undefined) {
  return "";
}

export function ComposerWithSideAction({
  composer,
  sideAction,
}: {
  composer: ReactNode;
  sideAction: ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [bottomMargin, setBottomMargin] = useState(6);

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const sync = () => {
      const layout = row.querySelector<HTMLElement>('[data-testid="composer-layout"]');
      const box = row.querySelector<HTMLElement>("[data-chat-composer]");
      if (!layout || !box) return;
      const diff = Math.round(layout.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom);
      setBottomMargin(Math.max(0, diff) + 6);
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    if (ro) {
      ro.observe(row);
      const aux = row.querySelector<HTMLElement>('[data-testid="composer-auxiliary-bar"]');
      if (aux) ro.observe(aux);
    } else {
      sync();
    }
    return () => ro?.disconnect();
  }, []);

  return (
    <div ref={rowRef} className="flex w-full items-end gap-2.5">
      <div className="min-w-0 flex-1">{composer}</div>
      <div
        data-testid="composer-side-actions"
        style={{ paddingBottom: bottomMargin }}
        className="flex shrink-0 flex-col items-center gap-1.5"
      >
        {sideAction}
      </div>
    </div>
  );
}

export function ChatHeaderShell({
  leftInset,
  titlebarInset,
  children,
  status,
  movableMeta,
  actions,
  padding = "px-5",
  container = false,
}: {
  leftInset?: boolean;
  titlebarInset?: boolean;
  children: ReactNode;
  status?: ReactNode;
  movableMeta?: ReactNode;
  actions?: ReactNode;
  padding?: "px-4" | "px-5";
  container?: boolean;
  relative?: boolean;
}) {
  const panel = useContext(RightPanelContext);
  const end = (status || movableMeta || actions) ? (
    <div className="app-no-drag flex shrink-0 items-center gap-1">
      {movableMeta}
      {status}
      {actions}
    </div>
  ) : null;
  const dragClass = cn(
    "app-drag relative z-40 flex h-10 shrink-0 items-center gap-2 bg-chat",
    padding,
    container && "@container",
    leftInset && "pl-7",
    titlebarInset && "pr-[138px]",
  );
  return (
    <header className={dragClass}>
      {panel?.collapsedTray && <div className="app-no-drag flex shrink-0 items-center">{panel.collapsedTray}</div>}
      {children}
      {end}
    </header>
  );
}

/** Side-chat quick toggle placed directly above TerminalToggle inside `composer-side-actions`. */
export function SideChatToggle({
  open,
  toggle,
  disabled,
}: {
  open?: boolean;
  toggle?: () => void;
  disabled?: boolean;
}) {
  const panel = useContext(RightPanelContext);
  const resolvedOpen = open ?? panel?.sideChatOpen ?? false;
  const resolvedToggle = toggle ?? panel?.toggleSideChat;
  if (open === undefined && toggle === undefined && !panel?.sideChatAvailable) return null;
  return (
    <button
      type="button"
      data-testid="composer-side-chat-btn"
      disabled={disabled || !resolvedToggle}
      aria-pressed={resolvedOpen}
      aria-label={resolvedOpen ? "收起侧边对话" : "侧边对话"}
      title={resolvedOpen ? "收起侧边对话" : "侧边对话 · 并行问答或派活，不打断主线"}
      onClick={resolvedToggle}
      className={cn(
        "relative grid size-9 shrink-0 place-items-center rounded-2xl shadow-[0_1px_3px_rgba(0,0,0,0.05)] transition-colors disabled:opacity-40 dark:shadow-none",
        resolvedOpen
          ? "bg-primary text-primary-foreground"
          : "bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      <MessageSquarePlus size={16} />
    </button>
  );
}

/** Terminal toggle placed outside the right edge of the composer box (or compact fallback). */
export function TerminalToggle({ open, toggle, running, disabled, external }: { open?: boolean; toggle?: () => void; running: number; disabled?: boolean; external?: boolean }) {
  return (
    <button
      type="button"
      data-testid={external ? "composer-external-terminal-btn" : "composer-terminal-btn"}
      disabled={disabled}
      aria-pressed={open}
      aria-label={open ? "收起终端" : "打开终端"}
      title={(open ? "收起终端" : "打开终端") + "（Ctrl+`）" + (running ? ` · ${running} 个正在运行` : "")}
      onClick={toggle}
      className={cn(
        "relative grid shrink-0 place-items-center transition-colors disabled:opacity-40",
        external
          ? cn(
              "size-9 rounded-2xl shadow-[0_1px_3px_rgba(0,0,0,0.05)] dark:shadow-none",
              open ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
            )
          : cn(
              "size-7 rounded-md",
              open ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
            ),
      )}
    >
      <TerminalSquare size={external ? 16 : 13} />
      {running > 0 && (
        <span className="num absolute -right-1 -top-1 grid min-w-4 place-items-center rounded-full bg-ok px-1 text-[9px] font-medium leading-4 text-background">
          {running}
        </span>
      )}
    </button>
  );
}

export function ActiveThreadHeader({
  node,
  thread,
  items,
  bot,
  parentId,
  runtime,
  livePermissionActive,
  busy,
  running,
  online,
  showOpeningDocs = false,
  openingDocsLocked = false,
  act,
  onBackArchived,
  onOpenBotMemory,
}: {
  node: NodeView;
  thread: KernelSnapshot["threads"][number];
  bot?: KernelSnapshot["bots"][number];
  parentId?: string;
  items?: TranscriptItem[];
  runtime?: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string];
  livePermissionActive: boolean;
  busy: boolean;
  running: boolean;
  online: boolean;
  showOpeningDocs?: boolean;
  openingDocsLocked?: boolean;
  act: (task: () => Promise<unknown>) => Promise<void>;
  onBackArchived?: () => void;
  onOpenBotMemory?: () => void;
}) {
  const { threadId } = thread;
  const titlebarInset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();
  const modeLabel = (runtime?.mode?.currentModeName || runtime?.mode?.currentModeId || "").trim();
  const showModeBadge = Boolean(modeLabel && modeLabel.toLowerCase() !== "default" && !(livePermissionActive && modeLabel.toLowerCase() !== "plan"));
  const modeBadge = showModeBadge ? (
    <span className="rounded-full bg-accent px-2 py-0.5 text-[11px]" title="智能体当前的工作模式">{modeLabel}</span>
  ) : null;
  const statusBadge = !online ? (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
      <Dot c={statusColor[node.status]} />
      {statusLabel[node.status]}
    </span>
  ) : null;
  const actionButtons = (
    <>
      <ThreadImageGalleryTrigger node={node} thread={thread} items={items} />
      {showOpeningDocs && online && (
        <ThreadOpeningDocs
          nodeId={node.config.nodeId}
          threadId={threadId}
          threadStatus={thread.status}
          threadUpdatedAt={thread.updatedAt}
          locked={openingDocsLocked}
          placement="bottom"
          align="end"
          compact
        />
      )}
      {thread.archived && <span className="rounded-full bg-accent px-2 py-0.5 text-[11px] text-muted-foreground">已归档</span>}
      {bot && onOpenBotMemory && (
        <Btn size="xs" variant="ghost" data-testid="bot-memory-trigger" title="查看与编辑助手薄记忆本和完工单" onClick={onOpenBotMemory}>
          记忆本
        </Btn>
      )}
      {bot?.previousThreadId && bot.previousThreadId !== threadId && bot.previousThreadId !== parentId && (
        <Btn size="xs" variant="ghost" className="hidden @[620px]:inline-flex" title="查看助手上一段对话记录" onClick={() => void openBotThreadInMain(node.config.nodeId, bot.previousThreadId!)}>
          上一段对话
        </Btn>
      )}
      {thread.entryId === "claude" && (
        <Btn size="xs" title="在终端里接着这个 Claude 对话" disabled={busy || running || !online} className="size-7 justify-center px-0 @[540px]:w-auto @[540px]:px-2" onClick={() => act(() => openClaudeTerminalResume(node.config.nodeId, { projectId: thread.projectId, threadId, sessionId: thread.acpSessionId ?? undefined }))}>
          <TerminalSquare size={13} />
          <span className="hidden @[540px]:inline">终端继续</span>
        </Btn>
      )}
      {thread.archived && (
        <Btn size="xs" title="取消归档：对话回到侧栏列表，可以继续聊" disabled={busy || !online} onClick={() => act(async () => { await updateThread(node.config.nodeId, threadId, { archived: false }); toast.success("已取消归档"); })} className="size-7 justify-center px-0 @[540px]:w-auto @[540px]:px-2">
          <ArchiveRestore size={13} />
          <span className="hidden @[540px]:inline">取消归档</span>
        </Btn>
      )}
    </>
  );

  return (
    <ChatHeaderShell leftInset={leftInset} titlebarInset={titlebarInset} padding="px-4" container relative status={statusBadge} movableMeta={modeBadge} actions={actionButtons}>
      {thread.archived && onBackArchived && (
        <Btn size="xs" variant="ghost" className="app-no-drag shrink-0 gap-1 px-1.5 text-muted-foreground hover:text-foreground" title="返回已归档列表" onClick={onBackArchived}>
          <ArrowLeft size={13} />
          <span className="hidden @[480px]:inline">已归档</span>
        </Btn>
      )}
      <h1 className="flex min-w-[72px] flex-1 items-center gap-1.5 truncate text-[14px] font-medium" title={thread.title}>
        {bot && <Bot size={15} className="shrink-0 text-muted-foreground" />}
        <span className="truncate">{thread.title}</span>
        {bot && <Tag className="shrink-0 font-normal">助手</Tag>}
        {thread.lastRouteAttribution && (
          <small className="ml-1 shrink-0 text-xs font-normal text-muted-foreground" title={"最近一轮用的账号" + (thread.lastRouteAttribution.why ? "：" + thread.lastRouteAttribution.why : "")}>
            {routeLabel(thread.lastRouteAttribution)}
          </small>
        )}
      </h1>
    </ChatHeaderShell>
  );
}
