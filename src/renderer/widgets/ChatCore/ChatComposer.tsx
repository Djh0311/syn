import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkbench, setThreadDraft, setThreadWorkflows } from "../../store/workbenchStore";
import { useComposerEnhancements, getComposerEntry, saveComposerDraft, stashComposerDraft, swapComposerStash, removeComposerStash, setComposerFragments, pushComposerFragment, isLongPaste, combinedText, type ComposerDraft } from "../../store/composerEnhancements";
import { foldUserAttachmentMarkers, type TranscriptItem } from "../../../shared/protocol";
import type { ClipboardEventHandler, KeyboardEvent, ReactNode, RefObject } from "react";
import { Loader2, Paperclip, Send, Square } from "lucide-react";
import type { KernelSnapshot, WorkflowItem } from "../../../shared/protocol";
import { ComposerPopover } from "./ComposerPopover";
import { ComposerLayout } from "./ComposerLayout";
import { AttachmentNoticeBar } from "./AttachmentNoticeBar";
import { clearDraftNotice } from "./ContextBadge";
import { insertPathsIntoText, isSameHostNode, normalizePathForTargetOs, partitionLocalPathFiles } from "../../store/localFilePaths";
import { Btn, cn } from "../../ui";

function fileUriToLocalPath(rawLine: string): string | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#") || !/^file:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "file:") return null;
    let decoded = decodeURIComponent(url.pathname);
    if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
      return `\\\\${url.hostname}${decoded.replace(/\//g, "\\")}`;
    }
    if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  } catch {
    return null;
  }
}

function parseFileUriList(raw: string): string[] {
  if (!raw) return [];
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const parsed = fileUriToLocalPath(line);
    if (parsed) paths.push(parsed);
  }
  return paths;
}

/** @-mentions of conversations/files and / commands across chat surfaces. */
export interface ComposerMentions {
  snapshot?: KernelSnapshot;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  refs: string[];
  workflows?: WorkflowItem[];
  workflowIds?: string[];
  onChangeWorkflows?: (ids: string[]) => void;
  changeRefs: (ids: string[]) => void;
  command: (name: string) => void;
  hideThreadLifecycleSlashCommands?: boolean;
  disabledSlashCommands?: readonly string[];
}

export interface ChatComposerProps {
  value: string;
  onChange: (text: string) => void;
  /** Enter (without Shift, outside IME composition) or the send button. `queued` = Ctrl/⌘+Enter. */
  onSend: (options: { queued: boolean; textOverride?: string }) => void;
  draftKey?: string;
  nodeId?: string;
  historyItems?: TranscriptItem[];
  onImages?: (files: File[]) => void;
  onDropFiles?: (files: File[]) => void | Promise<void>;
  draftAttachments?: readonly unknown[];
  onRestoreAttachments?: (entries: any[]) => void;
  /** While running the send button turns into 排队 / 插话 / 停止 in the same spot. */
  onStop?: () => void;
  onQueueSend?: () => void;
  onSteerSend?: () => void;
  canRunAction?: boolean;
  running?: boolean;
  streamingOutput?: boolean;
  backgroundWaiting?: boolean;
  /** Stop is armed shortly after a turn starts so a double-click on Send never stops it. Defaults to true. */
  stopReady?: boolean;
  /** Shows a spinner on the send button (and aria-busy). */
  busy?: boolean;
  /** Send button enabled (when not running). */
  canSend: boolean;
  /** Locks both send and stop (offline, an action in flight…). */
  locked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  sendLabel?: string;
  /** Plain notes have a text action and do not import chat fragments or history. */
  noteAction?: string;
  sendTitle?: string;
  stopTitle?: string;
  rows?: number;
  /** Narrow side-panel sizing (总控助理 / Spotlight). */
  compact?: boolean;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  mentions?: ComposerMentions;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  /** Above the text field: chips such as workflows or a knowledge-base reference. */
  above?: ReactNode;
  /** §1.4 bottom-left slot 1: WorkflowPicker (falls back to leadingTools). */
  workflowSlot?: ReactNode;
  /** §1.4 bottom-left slot 3: ModelPicker (falls back to tools). */
  modelSlot?: ReactNode;
  /** §1.4 bottom-right slot 1: PermissionPicker. */
  permissionSlot?: ReactNode;
  /** Hard gate: once true, below-composer auxiliary area is never rendered. */
  started?: boolean;
  /** Below-composer §1.4 auxiliary area: 项目、工作副本、我是谁、会话选项. */
  auxiliary?: ReactNode;
  /** Legacy compatibility alias for workflowSlot. */
  leadingTools?: ReactNode;
  /** Legacy compatibility alias for modelSlot. */
  tools?: ReactNode;
  /** Absolutely positioned layer anchored to the toolbar row (e.g. a small menu). */
  overlay?: ReactNode;
  /** Right side of the toolbar row, before permission/send. */
  status?: ReactNode;
  hideThreadLifecycleSlashCommands?: boolean;
  disabledSlashCommands?: readonly string[];
}

/** One multi-line composer for every chat surface: Enter sends, Shift+Enter adds a line, IME composition never sends. */
export function ChatComposer({
  value, onChange, onSend, onStop, onQueueSend, onSteerSend, canRunAction, running = false, streamingOutput = false, backgroundWaiting = false, stopReady = true, busy = false, canSend, locked = false,
  disabled, readOnly, placeholder, ariaLabel, noteAction, sendLabel = "发送", sendTitle = "发送（Enter）",
  stopTitle = "停止这一轮（已经输出的内容会保留）", rows = 2, compact = false, inputRef, mentions, onPaste,
  above, workflowSlot, modelSlot, permissionSlot, started, auxiliary, leadingTools, tools, overlay, status,
  draftKey: explicitKey, nodeId: explicitNodeId, historyItems, onDropFiles, onImages,
  draftAttachments, onRestoreAttachments, hideThreadLifecycleSlashCommands, disabledSlashCommands,
}: ChatComposerProps) {
  const localRef = useRef<HTMLTextAreaElement>(null);
  const imagesInput = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  const [manualHeight, setManualHeight] = useState<number | null>(() => {
    try {
      const height = Number(localStorage.getItem("syn-composer-height"));
      return height >= 48 && height <= 480 ? height : null;
    } catch { return null; }
  });
  const drag = useRef<{ y: number; height: number } | null>(null);
  const lastSized = useRef<{ value: string; compact: boolean; manualHeight: number | null } | null>(null);
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    const prev = lastSized.current;
    if (prev && prev.value === value && prev.compact === compact && prev.manualHeight === manualHeight && input.style.height) {
      return;
    }
    lastSized.current = { value, compact, manualHeight };
    if (!value) {
      const height = !compact && manualHeight !== null ? manualHeight : 48;
      input.style.height = height + "px";
      input.style.overflowY = "hidden";
      return;
    }
    const dock = input.closest<HTMLElement>("[data-chat-composer]");
    const previousMinHeight = dock?.style.minHeight;
    if (dock) dock.style.minHeight = dock.getBoundingClientRect().height + "px";
    try {
      input.style.height = "0px";
      const scrollHeight = input.scrollHeight;
      const height = !compact && manualHeight !== null ? manualHeight : Math.max(48, Math.min(scrollHeight, compact ? 140 : 240));
      input.style.height = height + "px";
      input.style.overflowY = scrollHeight > height ? "auto" : "hidden";
    } finally {
      if (dock) dock.style.minHeight = previousMinHeight ?? "";
    }
  }, [value, compact, manualHeight, ref]);
  function persistHeight(heightValue: number | null) {
    try {
      if (heightValue === null) localStorage.removeItem("syn-composer-height");
      else localStorage.setItem("syn-composer-height", String(heightValue));
    } catch { /* storage may be unavailable */ }
  }
  const selected = useWorkbench(s => s.selected);
  const nodeId = explicitNodeId ?? mentions?.nodeId ?? selected?.nodeId ?? mentions?.snapshot?.machine?.machineId;
  const key = explicitKey ?? (nodeId && mentions?.threadId ? `${nodeId}:${mentions.threadId}` : undefined);
  const ephemeralKey = useRef(`ephemeral:${crypto.randomUUID()}`);
  const stateKey = key ?? ephemeralKey.current;
  const workflowIds = useWorkbench(s => s.selectedWorkflowIdsByKey[stateKey]);
  const entry = useComposerEnhancements(s => s.entries[stateKey]);
  const fragments = entry?.fragments ?? [];
  const [dropError, setDropError] = useState("");
  const pendingCursor = useRef<{ text: string; cursor: number } | null>(null);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const history = useRef<{ index: number; draft: ComposerDraft; attachments: unknown[] } | null>(null);
  const activeKey = useRef(stateKey);
  const hydratedKey = useRef<string | null>(null);
  const skipSave = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const acceptFiles = onDropFiles ?? onImages;
  const combined = combinedText(value, fragments);
  function snapshot(): ComposerDraft {
    return { text: value, refs: [...(mentions?.refs ?? [])], workflows: [...(useWorkbench.getState().selectedWorkflowIdsByKey[stateKey] ?? [])], cursor: ref.current?.selectionStart ?? value.length, fragments };
  }
  function restore(d: ComposerDraft) {
    pendingCursor.current = { text: d.text, cursor: d.cursor };
    onChange(d.text); mentions?.changeRefs(d.refs); setThreadWorkflows(stateKey, d.workflows);
    setComposerFragments(stateKey, d.fragments);
  }
  useLayoutEffect(() => {
    const changed = activeKey.current !== stateKey;
    activeKey.current = stateKey;
    hydratedKey.current = stateKey;
    history.current = null;
    const saved = getComposerEntry(stateKey).draft;
    if (saved && (changed || value === "")) {
      skipSave.current = true;
      restore(saved);
    } else if (saved && saved.fragments.length > 0 && fragments.length === 0) {
      skipSave.current = true;
      setComposerFragments(stateKey, saved.fragments);
    } else if (changed) {
      skipSave.current = true;
      onChange("");
    }
  }, [stateKey]);
  useLayoutEffect(() => {
    if (pendingCursor.current !== null && value === pendingCursor.current.text) {
      ref.current?.focus(); ref.current?.setSelectionRange(pendingCursor.current.cursor, pendingCursor.current.cursor);
      pendingCursor.current = null;
    }
  });
  useEffect(() => {
    if (skipSave.current || hydratedKey.current !== stateKey) {
      skipSave.current = false;
      return;
    }
    const liveEntry = useComposerEnhancements.getState().entries[stateKey];
    if (entry === undefined && liveEntry && liveEntry.fragments.length > 0) return;
    if (key) saveComposerDraft(stateKey, snapshot());
  }, [value, stateKey, mentions?.refs, fragments, workflowIds]);
  useEffect(() => {
    const focus = (e: Event) => { if ((e as CustomEvent).detail === stateKey) ref.current?.focus(); };
    window.addEventListener("syn-composer-focus", focus);
    return () => window.removeEventListener("syn-composer-focus", focus);
  }, [stateKey]);
  function send(override = false) {
    if (locked || disabled || readOnly || busy || (!canSend && !fragments.length)) return;
    setDropError("");
    clearDraftNotice(stateKey);
    const finalText = combined;
    const hasOverrideText = fragments.length > 0;
    if (hasOverrideText) onChange(finalText);
    const queued = running ? (override ? !streamingOutput : Boolean(streamingOutput)) : override;
    onSend(hasOverrideText ? { queued, textOverride: finalText } : { queued });
    if (fragments.length) setComposerFragments(stateKey, []);
    history.current = null;
  }
  function resolveNormalizedClipboardPaths(rawPaths: string[], targetNodeId?: string): { normalized?: string[]; error?: string } {
    const targetNode = targetNodeId ? useWorkbench.getState().nodes[targetNodeId] : undefined;
    if (!isSameHostNode(targetNode)) {
      return { error: "跨机对话暂不支持直接粘贴本机文件路径，请使用回形针按钮或拖拽文件上传" };
    }
    const targetOs = targetNode?.snapshot?.machine?.osKind;
    const targetWslDistro = targetNode?.snapshot?.machine?.wslDistro;
    const normalized = rawPaths
      .map((p) => normalizePathForTargetOs(p, targetOs, targetWslDistro))
      .filter(Boolean);
    if (!normalized.length) {
      return { error: "剪贴板中的文件路径与当前运行环境不兼容，无法直接引用" };
    }
    return { normalized };
  }
  function insertClipboardPaths(rawPaths: string[], cursorOverride?: number, explicitTargetNodeId?: string) {
    if (!rawPaths.length) return;
    setDropError("");
    const targetNodeId = explicitTargetNodeId ?? mentions?.nodeId ?? nodeId;
    const { normalized, error } = resolveNormalizedClipboardPaths(rawPaths, targetNodeId);
    if (!normalized?.length) {
      if (error) setDropError(error);
      return;
    }
    const currentText = latestValueRef.current;
    const cursor = cursorOverride ?? ref.current?.selectionStart ?? currentText.length;
    const inserted = insertPathsIntoText(currentText, normalized, cursor);
    pendingCursor.current = inserted;
    clearDraftNotice(stateKey);
    onChange(inserted.text);
    ref.current?.focus();
  }
  async function dropFiles(files: File[]) {
    const capturedStateKey = stateKey;
    setDropError("");
    const targetNodeId = mentions?.nodeId ?? nodeId;
    const targetNode = targetNodeId ? useWorkbench.getState().nodes[targetNodeId] : undefined;
    const { localPaths, uploadFiles } = partitionLocalPathFiles(files, targetNode);
    if (localPaths.length > 0) {
      const currentText = latestValueRef.current;
      const inserted = insertPathsIntoText(currentText, localPaths, ref.current?.selectionStart ?? currentText.length);
      pendingCursor.current = inserted;
      clearDraftNotice(stateKey);
      onChange(inserted.text);
      ref.current?.focus();
    }
    if (!uploadFiles.length) return;
    if (!acceptFiles) {
      const thread = mentions?.snapshot?.threads.find(t => t.threadId === mentions.threadId);
      if (mentions?.threadId && (!nodeId || !thread || useWorkbench.getState().nodes[nodeId]?.status !== "online")) {
        setDropError("请先连接当前项目的节点，再拖入文件");
        return;
      }
      setDropError("当前输入框不支持添加文件附件");
      return;
    }
    try {
      await acceptFiles(uploadFiles);
    } catch {
      if (mountedRef.current && activeKey.current === capturedStateKey) {
        setDropError("文件处理失败，请重试");
      }
    }
  }
  const resolvedPlaceholder = placeholder ?? (
    running
      ? streamingOutput
        ? "正在输出回答：回车排队等说完发，点「立刻打断」立即插话"
        : backgroundWaiting
          ? "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」"
          : "正在思考/执行工具：回车直接插话，点「改为排队」排到本轮后"
      : undefined
  );
  const field = {
    ref,
    "aria-label": ariaLabel,
    rows,
    value,
    disabled,
    readOnly,
    placeholder: resolvedPlaceholder,
    onPaste: ((e) => {
      if (noteAction) {
        onPaste?.(e);
        return;
      }
      if ((e.clipboardData?.files?.length ?? 0) > 0) {
        e.preventDefault();
        void dropFiles(Array.from(e.clipboardData.files));
        return;
      }
      const uriPaths = parseFileUriList(e.clipboardData?.getData?.("text/uri-list") ?? "");
      if (uriPaths.length > 0) {
        e.preventDefault();
        insertClipboardPaths(uriPaths);
        return;
      }
      const pasted = e.clipboardData?.getData?.("text/plain") ?? "";
      const readClipboardFiles = (
        window as { synDesktop?: { readClipboardFiles?: () => Promise<string[]> } }
      ).synDesktop?.readClipboardFiles;
      if (!pasted && typeof readClipboardFiles === "function") {
        e.preventDefault();
        const capturedStateKey = stateKey;
        const capturedPersistable = Boolean(key);
        const capturedNodeId = mentions?.nodeId ?? nodeId;
        const capturedText = latestValueRef.current;
        const capturedCursor = ref.current?.selectionStart ?? capturedText.length;
        const capturedRefs = [...(mentions?.refs ?? [])];
        const capturedWorkflows = [...(useWorkbench.getState().selectedWorkflowIdsByKey[capturedStateKey] ?? [])];
        const capturedFragments = [...fragments];
        void Promise.resolve(readClipboardFiles())
          .then((paths) => {
            const valid = Array.isArray(paths)
              ? paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              : [];
            if (!valid.length) return;
            if (mountedRef.current && activeKey.current === capturedStateKey) {
              const cursor =
                latestValueRef.current === capturedText
                  ? capturedCursor
                  : (ref.current?.selectionStart ?? latestValueRef.current.length);
              insertClipboardPaths(valid, cursor, capturedNodeId);
              return;
            }
            if (!capturedPersistable) return;
            const { normalized } = resolveNormalizedClipboardPaths(valid, capturedNodeId);
            if (!normalized?.length) return;
            const prevEntry = getComposerEntry(capturedStateKey);
            const baseText =
              prevEntry.draft?.text ??
              useWorkbench.getState().draftsByThread[capturedStateKey] ??
              capturedText;
            const cursor = baseText === capturedText ? capturedCursor : baseText.length;
            const inserted = insertPathsIntoText(baseText, normalized, cursor);
            saveComposerDraft(capturedStateKey, {
              text: inserted.text,
              refs: prevEntry.draft?.refs ?? capturedRefs,
              workflows: prevEntry.draft?.workflows ?? capturedWorkflows,
              cursor: inserted.cursor,
              fragments: prevEntry.fragments.length ? prevEntry.fragments : capturedFragments,
            });
            setThreadDraft(capturedStateKey, inserted.text);
            clearDraftNotice(capturedStateKey);
          })
          .catch(() => {
            if (mountedRef.current && activeKey.current === capturedStateKey) {
              setDropError("读取剪贴板文件失败，请重试");
            }
          });
        return;
      }
      if (isLongPaste(pasted)) {
        e.preventDefault();
        pushComposerFragment(stateKey, pasted, "paste");
        return;
      }
      onPaste?.(e);
    }) as ClipboardEventHandler<HTMLTextAreaElement>,
    onDragOver: (e: React.DragEvent<HTMLTextAreaElement>) => e.preventDefault(),
    onDrop: (e: React.DragEvent<HTMLTextAreaElement>) => {
      e.preventDefault();
      const raw = e.dataTransfer.getData("application/x-syn-thread");
      if (raw) {
        try { const parsed = JSON.parse(raw); if (typeof parsed.threadId === "string" && parsed.threadId) mentions?.changeRefs([...new Set([...mentions.refs, parsed.threadId])]); } catch { setDropError("无法读取拖入的对话"); }
      } else if (e.dataTransfer.files.length) void dropFiles(Array.from(e.dataTransfer.files));
    },
    className: cn("w-full resize-none bg-transparent px-1 outline-none placeholder:text-muted-foreground",
      compact ? "text-xs leading-5" : "text-[14px] leading-relaxed"),
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (!noteAction && e.key.toLowerCase() === "s" && (e.ctrlKey || (e.metaKey && e.shiftKey))) {
        e.preventDefault();
        if (stashComposerDraft(stateKey, snapshot())) { onChange(""); mentions?.changeRefs([]); setThreadWorkflows(stateKey, []); }
        return;
      }
      if (!noteAction && ["ArrowUp", "ArrowDown"].includes(e.key) && (value === "" || (e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0))) {
        const st = useWorkbench.getState();
        const items = (historyItems ?? (st.selected?.threadId === mentions?.threadId ? st.items : [])).filter((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user" && !i.hidden && (!mentions?.threadId || i.threadId === mentions.threadId));
        if (items.length && (e.key === "ArrowUp" || history.current)) {
          e.preventDefault();
          const h = history.current ?? { index: items.length, draft: snapshot(), attachments: [...(draftAttachments ?? [])] };
          h.index = Math.max(0, Math.min(items.length, h.index + (e.key === "ArrowUp" ? -1 : 1)));
          history.current = h;
          const item = items[h.index];
          if (item) {
            restore({
              text: foldUserAttachmentMarkers(item.text, item.attachments, {
                userTextAuthoritative: item.userTextAuthoritative,
                createdBy: item.createdBy,
              }),
              refs: item.referencedThreads?.map(r => r.threadId) ?? [],
              workflows: item.workflows?.map(w => w.id) ?? [],
              cursor: 0,
              fragments: [],
            });
            onRestoreAttachments?.((item.attachments ?? []).map((attachment) => ({ kind: "uploaded", attachment })));
          } else {
            restore(h.draft);
            onRestoreAttachments?.(h.attachments);
            history.current = null;
          }
          return;
        }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        send(e.ctrlKey || e.metaKey);
      }
    },
  };
  const stopping = running && !!onStop;
  const attachButton = acceptFiles ? (
    <>
      <input
        hidden
        type="file"
        multiple
        data-testid="composer-file-input"
        ref={imagesInput}
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) void dropFiles(files);
        }}
      />
      <button
        type="button"
        aria-label="添加文件或图片"
        title="添加文件或图片"
        disabled={disabled || readOnly || locked}
        className="grid size-7 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground disabled:opacity-40"
        onClick={() => imagesInput.current?.click()}
      >
        <Paperclip size={14} />
      </button>
    </>
  ) : null;

  const resizeHandle = !compact ? (
    <button
      type="button"
      title="拖动调整输入框高度，双击恢复自动高度"
      aria-label="调整输入框高度"
      className="mx-auto block h-2 w-12 cursor-ns-resize touch-none rounded-full border-t"
      onDoubleClick={() => { setManualHeight(null); persistHeight(null); }}
      onPointerDown={e => { if (ref.current) { drag.current = { y: e.clientY, height: ref.current.offsetHeight }; e.currentTarget.setPointerCapture(e.pointerId); } }}
      onPointerMove={e => { if (drag.current) setManualHeight(Math.min(480, Math.max(48, drag.current.height + drag.current.y - e.clientY))); }}
      onLostPointerCapture={() => { drag.current = null; persistHeight(manualHeight); }}
    />
  ) : null;

  const aboveContent = (
    <>
      {above}
      {entry?.stashes.map((d, i) => (
        <span key={i} className="mr-1 inline-flex rounded-full bg-accent px-2 text-xs">
          <button type="button" onClick={() => { const saved = swapComposerStash(stateKey, i, snapshot()); if (saved) restore(saved); }}>草稿 {i + 1} · {d.text.slice(0, 20) || (d.fragments.length ? "片段" : "附件或引用")}</button>
          <button type="button" aria-label={`删除草稿 ${i + 1}`} onClick={() => removeComposerStash(stateKey, i)}>×</button>
        </span>
      ))}
      {fragments.map(f => (
        <span key={f.id} data-fragment-kind={f.kind} className="mr-1 inline-flex rounded-full bg-accent px-2 text-xs">
          <button type="button" onClick={() => { onChange(value + f.text); setComposerFragments(stateKey, fragments.filter(x => x.id !== f.id)); ref.current?.focus(); }}>{f.kind === "terminal" ? "终端片段" : f.kind === "subagent" ? "子代理摘要" : `📋 粘贴内容（${f.text.split(/\r?\n/).length} 行 / ${f.text.length} 字）`}</button>
          <button type="button" aria-label="删除片段" onClick={() => setComposerFragments(stateKey, fragments.filter(x => x.id !== f.id))}>×</button>
        </span>
      ))}
      {dropError && <AttachmentNoticeBar notice={dropError} onDismiss={() => setDropError("")} testAttr={false} />}
    </>
  );

  const editor = mentions ? (
    <ComposerPopover
      {...field}
      {...mentions}
      hideThreadLifecycleSlashCommands={hideThreadLifecycleSlashCommands ?? mentions.hideThreadLifecycleSlashCommands}
      disabledSlashCommands={disabledSlashCommands ?? mentions.disabledSlashCommands}
      workflowIds={mentions.workflowIds ?? workflowIds}
      onChangeWorkflows={mentions.onChangeWorkflows ?? ((ids) => setThreadWorkflows(stateKey, ids))}
      changeText={onChange}
    />
  ) : (
    <textarea {...field} onChange={(e) => onChange(e.target.value)} />
  );

  const runActionEnabled =
    (canRunAction ?? Boolean((combined.trim() || canSend) && !locked && !busy)) ||
    Boolean(fragments.length > 0 && !locked && !busy && !disabled && !readOnly);
  const triggerQueue = () => { setDropError(""); clearDraftNotice(stateKey); if (onQueueSend) onQueueSend(); else send(running ? !streamingOutput : true); };
  const triggerSteer = () => { setDropError(""); clearDraftNotice(stateKey); if (onSteerSend) onSteerSend(); else send(running ? Boolean(streamingOutput) : false); };
  const actionSlot = stopping ? (
    <div data-testid="running-send-actions" className="inline-flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1 whitespace-nowrap">
      {streamingOutput ? (
        <>
          <Btn
            size="xs"
            variant="outline"
            title="立刻打断（Ctrl+Enter）"
            className="h-7 shrink-0 px-2 whitespace-nowrap text-muted-foreground hover:text-foreground"
            disabled={!runActionEnabled}
            onClick={triggerSteer}
          >
            立刻打断
          </Btn>
          <Btn
            size="xs"
            variant="solid"
            title="排队等说完发（Enter）"
            className="h-7 shrink-0 px-2 whitespace-nowrap font-medium shadow-xs"
            disabled={!runActionEnabled}
            onClick={triggerQueue}
          >
            排队等说完发
          </Btn>
        </>
      ) : (
        <>
          <Btn
            size="xs"
            variant="outline"
            title="排队：改为排到本轮后发送（Ctrl+Enter）"
            className="h-7 shrink-0 px-2 whitespace-nowrap text-muted-foreground hover:text-foreground"
            disabled={!runActionEnabled}
            onClick={triggerQueue}
          >
            改为排队
          </Btn>
          <Btn
            size="xs"
            variant="solid"
            title="直接插话：马上把这句话告诉正在干活的智能体（Enter）"
            className="h-7 shrink-0 px-2 whitespace-nowrap font-medium shadow-xs"
            disabled={!runActionEnabled}
            onClick={triggerSteer}
          >
            直接插话
          </Btn>
        </>
      )}
      <div data-testid="composer-stop-group" className="ml-0.5 shrink-0 border-l border-border/70 pl-1.5">
        <button
          type="button"
          title={stopTitle}
          aria-label="停止"
          aria-busy={busy || undefined}
          className={cn(
            "grid shrink-0 place-items-center rounded-full border border-destructive/40 text-destructive transition-opacity hover:opacity-90 disabled:opacity-35",
            compact ? "size-7" : "size-8",
          )}
          disabled={locked || !stopReady}
          onClick={() => onStop!()}
        >
          <Square size={12} fill="currentColor" />
        </button>
      </div>
    </div>
  ) : (
    <button
      type="button"
      title={sendTitle}
      aria-label={sendLabel}
      aria-busy={busy || undefined}
      className={cn(
        "grid shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35",
        noteAction ? "h-8 min-w-16 px-3 text-xs" : compact ? "size-7" : "size-8",
      )}
      disabled={busy || locked || (!canSend && !fragments.length)}
      onClick={() => send(false)}
    >
      {busy ? <Loader2 size={14} className="animate-spin" /> : noteAction ?? <Send size={compact ? 13 : 14} />}
    </button>
  );

  return (
    <ComposerLayout
      compact={compact}
      resizeHandle={resizeHandle}
      above={aboveContent}
      editor={editor}
      workflowSlot={workflowSlot ?? leadingTools}
      attachSlot={attachButton}
      modelSlot={modelSlot ?? tools}
      overlay={overlay}
      permissionSlot={permissionSlot}
      statusSlot={status}
      actionSlot={actionSlot}
      started={started}
      auxiliary={auxiliary}
    />
  );
}
