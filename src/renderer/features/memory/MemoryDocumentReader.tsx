import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, FileText, MessageSquare, Pencil, X } from "lucide-react";
import { toast } from "sonner";
import { RemoteHttpError } from "../../../shared/remoteClient";
import type { KbDoc, KbSyncStatus } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";
import { AlertBanner } from "../../ui/AlertBanner";
import { toastKbWriteOutcome } from "../../widgets/kbSyncToast";
import MarkdownBody from "../../widgets/ChatCore/MarkdownBody";
import { Btn, SearchInput, Seg, SplitPane, Tag, formatTime, useUiPersistedState } from "../../ui";
import {
  isKbOfflineReadOnly,
  isProtectedKbDoc,
  loadKbDocBaseline,
  saveKbDocDirect,
  type Ask,
  type KbJumpTarget,
} from "./memoryHelpers";

type KbEditorMode = "plain" | "split";
const isKbEditorMode = (v: unknown): v is KbEditorMode => v === "plain" || v === "split";

function countChars(text: string): number {
  return text.replace(/\s+/g, "").length;
}

function resolveWikiLinkDocPath(
  rawTarget: string,
  docs: readonly { relPath: string; title: string }[],
  currentRelPath?: string,
): string | null {
  const clean = rawTarget
    .split("#")[0]
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/^01-精华层\//, "");
  if (!clean) return null;
  const withExt = /\.[a-z0-9]{1,8}$/i.test(clean) ? clean : `${clean}.md`;
  const lowerClean = clean.toLowerCase();
  const lowerWithExt = withExt.toLowerCase();

  const exact = docs.find((d) => d.relPath === clean || d.relPath === withExt);
  if (exact) return exact.relPath;

  if (currentRelPath?.includes("/")) {
    const dir = currentRelPath.slice(0, currentRelPath.lastIndexOf("/"));
    const rel = docs.find((d) => d.relPath === `${dir}/${clean}` || d.relPath === `${dir}/${withExt}`);
    if (rel) return rel.relPath;
  }

  const byTitle = docs.find(
    (d) =>
      d.title.trim().toLowerCase() === lowerClean ||
      d.title.trim().toLowerCase() === lowerClean.replace(/\.md$/i, ""),
  );
  if (byTitle) return byTitle.relPath;

  const bySuffix = docs.find(
    (d) =>
      d.relPath.toLowerCase() === lowerClean ||
      d.relPath.toLowerCase() === lowerWithExt ||
      d.relPath.toLowerCase().endsWith(`/${lowerWithExt}`) ||
      d.relPath.toLowerCase().endsWith(`/${lowerClean}`),
  );
  if (bySuffix) return bySuffix.relPath;

  return docs.length === 0 ? withExt : null;
}

export function DocumentReader({
  doc,
  ask,
  highlight,
  onClearHighlight,
  nodeId,
  kbSyncStatus,
  onSaved,
  kbPaths,
  onOpenKbDoc,
  onOpenWikiLink,
}: {
  doc: KbDoc;
  ask: () => Promise<void>;
  highlight?: { line?: number; query?: string; snippet?: string; seq?: number };
  onClearHighlight?: () => void;
  nodeId?: string;
  kbSyncStatus?: KbSyncStatus;
  onSaved?: () => void;
  kbPaths?: readonly string[];
  onOpenKbDoc?: (relPath: string) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const defaultProjectId = wb.useWorkbench((s) => {
    const ps = nodeId ? s.nodes[nodeId]?.snapshot?.projects ?? [] : [];
    return ps.find((p) => !p.isSystem && !p.archived)?.projectId ?? ps[0]?.projectId;
  });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editorMode, setEditorMode] = useUiPersistedState<KbEditorMode>(
    "syn-ui:kb-editor-mode",
    "plain",
    isKbEditorMode,
  );
  const [draft, setDraft] = useState(doc.content);
  const [fileHash, setFileHash] = useState<string | undefined>((doc as KbDoc & { fileHash?: string }).fileHash);
  const [baselineDegraded, setBaselineDegraded] = useState(false);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [dismissedSeq, setDismissedSeq] = useState<number | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const prevDocKeyRef = useRef(`${nodeId ?? ""}::${doc.relPath}`);

  useEffect(() => {
    const docKey = `${nodeId ?? ""}::${doc.relPath}`;
    const incomingHash = (doc as KbDoc & { fileHash?: string }).fileHash;
    if (prevDocKeyRef.current !== docKey) {
      prevDocKeyRef.current = docKey;
      setEditing(false);
      setDraft(doc.content);
      setFileHash(incomingHash);
      setBaselineDegraded(false);
      setSaveError("");
      return;
    }
    if (editing || loadingEdit || saving) return;
    setDraft(doc.content);
    setFileHash(incomingHash);
    setBaselineDegraded(false);
    setSaveError("");
  }, [nodeId, doc.relPath, doc.updatedAt, doc.content, (doc as KbDoc & { fileHash?: string }).fileHash]);

  useEffect(() => {
    setDismissedSeq(null);
  }, [highlight?.seq, highlight?.query, highlight?.line, doc.relPath]);

  const activeHighlight =
    highlight && (highlight.line != null || highlight.query?.trim()) && dismissedSeq !== (highlight.seq ?? 0)
      ? highlight
      : undefined;

  useEffect(() => {
    const container = bodyRef.current;
    if (!container || editing) return;
    try {
      for (const existing of [...container.querySelectorAll("mark[data-kb-highlight]")]) {
        const parent = existing.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(existing.textContent ?? ""), existing);
        parent.normalize();
      }
      let term = activeHighlight?.query?.trim() ?? "";
      if (!term && activeHighlight?.line && activeHighlight.line > 0) {
        const lineRaw = (doc.content.split(/\r?\n/)[activeHighlight.line - 1] ?? "")
          .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)/, "")
          .trim();
        if (lineRaw.length >= 2) term = lineRaw.slice(0, 40);
      }
      if (!term) return;
      const termLower = term.toLowerCase();
      const matches: { node: Text; index: number }[] = [];
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let current: Node | null;
      while ((current = walker.nextNode())) {
        const parentEl = current.parentElement;
        if (!parentEl || parentEl.closest("script, style, mark[data-kb-highlight]")) continue;
        const text = current.nodeValue ?? "";
        const index = text.toLowerCase().indexOf(termLower);
        if (index >= 0) matches.push({ node: current as Text, index });
      }
      let firstMark: HTMLElement | undefined;
      for (const { node, index } of matches) {
        if (!node.isConnected) continue;
        const parent = node.parentNode;
        if (!parent) continue;
        const text = node.nodeValue ?? "";
        const endIndex = Math.min(index + term.length, text.length);
        const mark = document.createElement("mark");
        mark.setAttribute("data-kb-highlight", "true");
        mark.className = "kb-hit-highlight rounded bg-warn/30 px-0.5 text-foreground";
        try {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, endIndex);
          range.surroundContents(mark);
          if (!firstMark) firstMark = mark;
        } catch {
          try {
            if (!node.isConnected || node.parentNode !== parent) continue;
            const before = text.slice(0, index);
            const matched = text.slice(index, endIndex);
            const after = text.slice(endIndex);
            const frag = document.createDocumentFragment();
            if (before) frag.appendChild(document.createTextNode(before));
            mark.textContent = matched;
            frag.appendChild(mark);
            if (after) frag.appendChild(document.createTextNode(after));
            parent.replaceChild(frag, node);
            if (!firstMark) firstMark = mark;
          } catch {
            // Ignore detached DOM nodes safely to prevent NotFoundError.
          }
        }
      }
      firstMark?.scrollIntoView?.({ block: "center" });
    } catch {
      // Guard against transient DOM mutations during highlight pass.
    }
  }, [doc.relPath, doc.updatedAt, doc.content, editing, activeHighlight?.seq, activeHighlight?.query, activeHighlight?.line]);

  async function open() {
    setBusy(true);
    try {
      await ask();
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  const inboxLike =
    /^(?:沉淀|本机沉淀(?:-本机)?|每日总结|情报雷达收件箱|每日任务记录|工具\/每日任务记录)\//.test(doc.relPath) ||
    doc.shelf === "每日任务记录";
  const protectedDoc = isProtectedKbDoc(doc.relPath);
  const docReadOnly = Boolean(doc.readOnly || protectedDoc || inboxLike);
  const offlineReadOnly = isKbOfflineReadOnly(kbSyncStatus);
  const syncUnhealthy = Boolean(kbSyncStatus && !kbSyncStatus.healthy);
  const readOnlyLabel =
    doc.relPath === "体检.md" || doc.relPath.endsWith("/体检.md")
      ? "仅周日体检可写"
      : doc.relPath === "想法台账.md" || doc.relPath.endsWith("/想法台账.md")
        ? "已废止 · 只读残留"
        : inboxLike
          ? "只读收件箱"
          : "受保护只读";
  const canEdit = Boolean(nodeId && !docReadOnly);

  async function beginEditDoc() {
    if (!nodeId || docReadOnly || offlineReadOnly || loadingEdit) return;
    setLoadingEdit(true);
    setSaveError("");
    try {
      const currentHash = fileHash ?? (doc as KbDoc & { fileHash?: string }).fileHash;
      const baseline = await loadKbDocBaseline(nodeId, doc.relPath, doc.content, currentHash);
      setDraft(baseline.content);
      setFileHash(baseline.fileHash);
      setBaselineDegraded(baseline.degraded);
      setEditing(true);
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setLoadingEdit(false);
    }
  }

  async function saveDoc() {
    if (!nodeId || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const res = await saveKbDocDirect(nodeId, doc.relPath, draft, fileHash);
      if (res.kbSync?.status === "failed") {
        setSaveError(`未写入远端知识主本：${res.kbSync.detail || "同步失败"}`);
        return;
      }
      setEditing(false);
      setBaselineDegraded(false);
      setFileHash(res.fileHash);
      toastKbWriteOutcome(res, `已保存「${doc.title}」`);
      onSaved?.();
    } catch (e) {
      if (e instanceof RemoteHttpError && e.status === 409) {
        setSaveError("文档刚被其他写入更新，请点「重新读取」后再保存");
      } else {
        setSaveError(wb.errorLabel(e));
      }
    } finally {
      setSaving(false);
    }
  }

  function handleDismissHitBanner() {
    setDismissedSeq(highlight?.seq ?? 0);
    onClearHighlight?.();
  }

  const lineCount = draft.split(/\r?\n/).length;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-7 py-3.5">
        <div className="min-w-0 break-words">
          <h2 className="flex flex-wrap items-center gap-2 font-medium">
            <span>{doc.title}</span>
            {docReadOnly ? (
              <span title="这篇文档受保护不可直接修改，你可以阅读和引用">
                <Tag>{readOnlyLabel}</Tag>
              </span>
            ) : (
              <Tag
                data-testid="kb-doc-write-mode"
                className={offlineReadOnly || syncUnhealthy ? "border-warn/40 text-warn" : "border-ok/40 text-ok"}
              >
                {offlineReadOnly
                  ? "离线只读降级"
                  : syncUnhealthy
                    ? "同步异常"
                    : kbSyncStatus
                      ? "远端知识主本直写"
                      : "可直接编辑"}
              </Tag>
            )}
          </h2>
          <p className="text-xs text-muted-foreground">
            {doc.relPath} · {formatTime(doc.updatedAt)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && !editing && (
            <Btn
              variant="outline"
              data-testid="kb-doc-edit-btn"
              loading={loadingEdit}
              disabled={offlineReadOnly}
              title={offlineReadOnly ? "离线只读降级状态下不可直写" : "直接编辑并一步保存"}
              onClick={() => void beginEditDoc()}
            >
              {!loadingEdit && <Pencil size={13} aria-hidden />}
              编辑
            </Btn>
          )}
          <Btn loading={busy} variant="solid" title="新建一个对话，并把这篇文档作为参考资料带上" onClick={open}>
            {!busy && <MessageSquare size={13} />}
            就这篇问 AI
          </Btn>
        </div>
      </header>

      {!editing && activeHighlight && (
        <div
          data-testid="kb-hit-banner"
          role="status"
          className="mx-7 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs"
        >
          <span className="font-medium text-foreground">
            {activeHighlight.line != null ? `命中第 ${activeHighlight.line} 行` : "搜索定位"}
            {activeHighlight.query?.trim() ? ` · ${activeHighlight.query.trim()}` : ""}
          </span>
          {activeHighlight.snippet && (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{activeHighlight.snippet}</span>
          )}
          <button
            type="button"
            data-testid="kb-hit-dismiss-btn"
            aria-label="关闭搜索命中条"
            title="关闭命中提示并清除高亮"
            onClick={handleDismissHitBanner}
            className="ml-auto grid size-5 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-warn/20 hover:text-foreground"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {editing ? (
        <div data-testid="kb-full-editor" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {baselineDegraded && (
            <div className="shrink-0 px-6 pt-3">
              <AlertBanner variant="warning" compact showIcon data-testid="kb-doc-baseline-degraded">
                当前离线/远端新鲜度拉取失败，将按本地已载入版本并发校验
              </AlertBanner>
            </div>
          )}
          {saveError && (
            <div className="shrink-0 px-6 pt-3">
              <AlertBanner
                variant="error"
                action={
                  <Btn size="xs" variant="outline" onClick={() => void beginEditDoc()}>
                    重新读取
                  </Btn>
                }
              >
                {saveError}
              </AlertBanner>
            </div>
          )}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-secondary/35 px-6 py-2">
            <Seg
              value={editorMode}
              onChange={setEditorMode}
              options={[
                { v: "plain", l: "纯文本" },
                { v: "split", l: "分屏预览" },
              ]}
            />
            <div className="flex items-center gap-2.5">
              <span className="num text-[11.5px] text-muted-foreground">
                {countChars(draft)} 字 · {lineCount} 行
              </span>
              <Btn
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setBaselineDegraded(false);
                  setSaveError("");
                }}
              >
                取消
              </Btn>
              <Btn size="xs" variant="solid" data-testid="kb-doc-save-btn" loading={saving} onClick={() => void saveDoc()}>
                ⌘S 保存
              </Btn>
            </div>
          </div>
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <textarea
                data-testid="kb-doc-editor"
                aria-label={`编辑 ${doc.title}`}
                value={draft}
                disabled={saving}
                spellCheck={false}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void saveDoc();
                  } else if (e.key === "Escape" && !saving) {
                    e.preventDefault();
                    setEditing(false);
                    setBaselineDegraded(false);
                    setSaveError("");
                  }
                }}
                className="h-full min-h-0 w-full flex-1 resize-none overflow-y-auto bg-background px-7 py-5 font-mono text-xs leading-6 outline-none"
              />
            </div>
            {editorMode === "split" && (
              <div
                data-testid="kb-doc-split-preview"
                className="min-h-0 min-w-0 flex-1 overflow-y-auto border-l bg-card/40 px-7 py-5"
              >
                <MarkdownBody
                  text={draft}
                  nodeId={nodeId}
                  projectId={defaultProjectId}
                  messageId={`kb-preview:${doc.relPath}`}
                  kbDocPath={doc.relPath}
                  kbPaths={kbPaths}
                  onOpenKbDoc={onOpenKbDoc}
                  onOpenWikiLink={onOpenWikiLink}
                />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
          <article className="mx-auto w-full max-w-[860px]">
            <div key={`${doc.relPath}::${doc.updatedAt}::${activeHighlight?.seq ?? 0}`} ref={bodyRef}>
              <MarkdownBody
                text={doc.content}
                nodeId={nodeId}
                projectId={defaultProjectId}
                messageId={`kb:${doc.relPath}`}
                kbDocPath={doc.relPath}
                kbPaths={kbPaths}
                onOpenKbDoc={onOpenKbDoc}
                onOpenWikiLink={onOpenWikiLink}
              />
            </div>
          </article>
        </div>
      )}
    </div>
  );
}

export function Library({
  nodeId,
  version,
  ask,
  initialTarget,
  onActivePathChange,
  kbSyncStatus,
  onSaved,
}: {
  nodeId: string;
  version: number;
  ask: Ask;
  initialTarget?: KbJumpTarget;
  onActivePathChange?: (path: string) => void;
  kbSyncStatus?: KbSyncStatus;
  onSaved?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [chosen, choose] = useUiPersistedState<string>(
    "syn-ui:memory-kb-path",
    initialTarget?.relPath ?? "",
    (v): v is string => typeof v === "string",
  );
  const [highlight, setHighlight] = useState<KbJumpTarget | undefined>(initialTarget);

  useEffect(() => {
    if (!initialTarget) return;
    choose(initialTarget.relPath);
    setHighlight(initialTarget);
  }, [initialTarget?.seq]);

  const q = query.trim();
  const shelves = wb.useNodeRead(
    nodeId,
    version,
    useCallback((s: AbortSignal) => wb.listKbShelves(nodeId, s), [nodeId]),
  );
  const hits = wb.useNodeRead(
    q,
    version,
    useCallback((s: AbortSignal) => wb.searchKb(nodeId, q, s), [nodeId, q]),
  );
  const allDocs = shelves?.data?.flatMap((s) => s.docs) ?? [];
  const firstShelf = shelves?.data?.find((s) => s.docs.length);
  const path =
    chosen ||
    ["我的想法.md", "总览.md", "我是谁.md"].find((p) => allDocs.some((d) => d.relPath === p)) ||
    firstShelf?.docs[0]?.relPath ||
    "";
  useEffect(() => {
    onActivePathChange?.(path);
  }, [path, onActivePathChange]);
  const doc = wb.useNodeRead(
    path,
    version,
    useCallback((s: AbortSignal) => wb.readKbDoc(nodeId, path, s), [nodeId, path]),
  );

  const shelfSidebar = (
    <aside className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
      <SearchInput
        value={query}
        onChange={setQuery}
        placeholder="搜索知识库"
        aria-label="搜索知识库"
        size="sm"
      />
      {allDocs.some((d) => ["我的想法.md", "总览.md"].includes(d.relPath)) && !q && (
        <div className="flex flex-wrap gap-1">
          {["我的想法.md", "总览.md"]
            .filter((p) => allDocs.some((d) => d.relPath === p))
            .map((p) => (
              <Btn
                key={p}
                size="xs"
                pressed={path === p}
                onClick={() => {
                  choose(p);
                  setHighlight(undefined);
                }}
              >
                {p.replace(/\.md$/, "")}
              </Btn>
            ))}
        </div>
      )}
      {q ? (
        hits?.data?.length ? (
          hits.data.map((h, i) => (
            <button
              key={h.relPath + h.line + i}
              className="block w-full rounded-md p-2 text-left transition-colors hover:bg-accent"
              onClick={() => {
                choose(h.relPath);
                setHighlight({ relPath: h.relPath, line: h.line, query: q, snippet: h.snippet, seq: Date.now() });
              }}
            >
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <FileText size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate" title={h.title}>
                  {h.title}
                </span>
                <span className="num shrink-0 text-[10.5px] font-normal text-muted-foreground">第 {h.line} 行</span>
              </div>
              <p className="mt-0.5 line-clamp-2 break-words text-muted-foreground">{h.snippet}</p>
            </button>
          ))
        ) : (
          <p className="text-muted-foreground">{hits?.error ?? (hits ? "没有匹配的文档" : "正在搜索…")}</p>
        )
      ) : shelves?.data && !shelves.data.some((s) => s.docs.length) ? (
        <p className="text-muted-foreground">知识库里还没有文档。</p>
      ) : (
        shelves?.data?.map((s, i) => {
          const visibleDocs = s.docs.filter((d) => d.relPath !== "想法台账.md");
          return (
            <details key={s.name} open={i === 0} className="group">
              <summary
                data-testid={`kb-shelf-summary-${s.name}`}
                className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-muted-foreground select-none transition-colors hover:bg-accent/60 hover:text-foreground [&::-webkit-details-marker]:hidden"
              >
                <ChevronRight
                  size={12}
                  className="shrink-0 transition-transform group-open:rotate-90"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate" title={s.name}>
                  {s.name}
                </span>
                {s.docs.length > 0 && s.docs.every((d) => d.readOnly) && (
                  <Tag className="shrink-0">只读收件箱</Tag>
                )}
                <span
                  data-testid={`kb-shelf-count-${s.name}`}
                  className="num shrink-0 rounded-full bg-secondary px-1.5 py-px text-[10px] text-muted-foreground"
                >
                  {visibleDocs.length}
                </span>
              </summary>
              <div className="mt-0.5 space-y-0.5 pl-1">
                {visibleDocs.map((d) => (
                  <button
                    key={d.relPath}
                    aria-current={d.relPath === path}
                    data-kb-doc-item={d.relPath}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-current:bg-accent aria-current:font-medium aria-current:text-foreground"
                    onClick={() => {
                      choose(d.relPath);
                      setHighlight(undefined);
                    }}
                  >
                    <FileText size={13} className="shrink-0 opacity-75" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate" title={d.title}>
                      {d.title}
                    </span>
                    {d.relPath === "体检.md" && <Tag className="shrink-0">仅周日体检可写</Tag>}
                  </button>
                ))}
              </div>
            </details>
          );
        })
      )}
      {shelves?.error && <AlertBanner variant="error">{shelves.error}</AlertBanner>}
    </aside>
  );

  const readerPane = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {doc?.data ? (
        <DocumentReader
          doc={doc.data}
          nodeId={nodeId}
          kbSyncStatus={kbSyncStatus}
          onSaved={onSaved}
          kbPaths={allDocs.map((d) => d.relPath)}
          onOpenKbDoc={(rel) => {
            choose(rel);
            setHighlight(undefined);
          }}
          onOpenWikiLink={(target) => {
            const resolved = resolveWikiLinkDocPath(target, allDocs, path);
            if (!resolved) {
              toast.info(`知识库中未找到「${target}」`);
              return;
            }
            choose(resolved);
            setHighlight(undefined);
          }}
          ask={() => ask(nodeId, doc.data!)}
          highlight={highlight && highlight.relPath === path ? highlight : undefined}
          onClearHighlight={() => setHighlight(undefined)}
        />
      ) : (
        <p className="p-6 text-xs text-muted-foreground">
          {doc?.error ?? (path ? "正在读取文档…" : shelves?.data ? "从左侧选择一篇文档阅读" : "正在读取知识库…")}
        </p>
      )}
    </div>
  );

  return (
    <SplitPane
      storageKey="syn-library-shelf-width"
      initialWidth={240}
      minWidth={160}
      maxWidth={420}
      side="left"
      label="调整知识库书架宽度"
      primary={shelfSidebar}
      primaryClassName="border-r"
      secondary={readerPane}
    />
  );
}
