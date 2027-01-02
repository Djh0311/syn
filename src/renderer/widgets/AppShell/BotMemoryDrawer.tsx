import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, CheckCircle2, Loader2, RefreshCw, Save, X } from "lucide-react";
import { toast } from "sonner";
import { BOT_MEMORY_MAX_BYTES, type BotDoneEntry, type BotDoneLog, type BotMemoryDoc } from "../../../shared/contracts/botMemory";
import { formatRelativeTime, formatTime } from "../../../shared/format";
import { readBotDoneLog, readBotMemory, updateBotMemory, utf8ByteLength } from "../../store/botMemoryClient";
import { usePersistedState } from "../../store/persistedState";
import { errorLabel } from "../../store/workbenchStore";
import { AlertBanner } from "../../ui";
import { Bar, Btn, EmptyState, Seg, Tag, cn, isWindowsDesktop } from "../../ui";

type BotMemoryTab = "memory" | "done";
const isBotMemoryTab = (v: unknown): v is BotMemoryTab => v === "memory" || v === "done";

const DONE_STATUS_META: Record<BotDoneEntry["status"], { label: string; className: string }> = {
  ok: { label: "已完成", className: "border-ok/35 text-ok" },
  error: { label: "出错", className: "border-destructive/40 text-destructive" },
  cancelled: { label: "已取消", className: "border-warn/40 text-warn" },
};

export interface BotMemoryDrawerProps {
  open: boolean;
  onClose: () => void;
  nodeId: string;
  botId: string;
  botName: string;
}

export function BotMemoryDrawer({ open, onClose, nodeId, botId, botName }: BotMemoryDrawerProps) {
  const [tab, setTab] = usePersistedState<BotMemoryTab>("syn-ui:bot-memory-tab", "memory", isBotMemoryTab);
  const [memoryDoc, setMemoryDoc] = useState<BotMemoryDoc | null>(null);
  const [doneLog, setDoneLog] = useState<BotDoneLog | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const drawerRef = useRef<HTMLDivElement>(null);
  const backdropDown = useRef(false);
  const requestSeq = useRef(0);

  const loadAll = useCallback(async () => {
    if (!nodeId || !botId) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError("");
    try {
      const [mem, log] = await Promise.all([
        readBotMemory(nodeId, botId),
        readBotDoneLog(nodeId, botId, { limit: 100 }),
      ]);
      if (requestSeq.current !== seq) return;
      setMemoryDoc(mem);
      setDoneLog(log);
      setDraft(mem.content);
    } catch (cause) {
      if (requestSeq.current === seq) setError(errorLabel(cause));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, [nodeId, botId]);

  useEffect(() => {
    if (open) void loadAll();
  }, [open, loadAll]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented || dialogs[dialogs.length - 1] !== drawerRef.current) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const currentBytes = useMemo(() => utf8ByteLength(draft), [draft]);
  const overLimit = currentBytes > BOT_MEMORY_MAX_BYTES;
  const pct = Math.min(100, Math.round((currentBytes / BOT_MEMORY_MAX_BYTES) * 100));
  const barColor = overLimit ? "bg-destructive" : currentBytes >= BOT_MEMORY_MAX_BYTES * 0.85 ? "bg-warn" : "bg-ok";
  const isDirty = draft !== (memoryDoc?.content ?? "");
  const sortedEntries = useMemo(() => (doneLog?.entries ? [...doneLog.entries].reverse() : []), [doneLog]);

  async function handleSave() {
    if (overLimit || saving || !nodeId || !botId) return;
    setSaving(true);
    setError("");
    try {
      const updated = await updateBotMemory(nodeId, botId, draft, {
        expectedUpdatedAt: memoryDoc?.updatedAt ?? null,
      });
      setMemoryDoc(updated);
      setDraft(updated.content);
      toast.success("已保存助手薄记忆本");
    } catch (cause) {
      setError(errorLabel(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;
  const isWin = isWindowsDesktop();
  const displayName = botName.trim() || botId;

  return (
    <div className="pointer-events-none fixed inset-0 z-40">
      <div
        data-testid="bot-memory-backdrop"
        className={cn("pointer-events-auto absolute inset-x-0 bottom-0 bg-background/40 syn-backdrop-in", isWin ? "top-10" : "top-0")}
        onPointerDown={(e) => { backdropDown.current = e.target === e.currentTarget; }}
        onClick={(e) => { if (backdropDown.current && e.target === e.currentTarget) onClose(); }}
      />
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${displayName} · 记忆本`}
        data-testid="bot-memory-drawer"
        className={cn(
          "pointer-events-auto absolute right-0 flex w-[500px] max-w-[94vw] flex-col hairline border-y-0 border-r-0 bg-card shadow-2xl syn-drawer-in",
          isWin ? "bottom-0 top-10 rounded-tl-2xl" : "inset-y-0",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="shrink-0 space-y-2.5 border-b bg-sidebar/60 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <BookOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <h2 className="min-w-0 truncate text-sm font-medium text-foreground" title={displayName}>
                {displayName} · 记忆本
              </h2>
              <Tag title={botId} className="max-w-[140px] truncate font-mono">{botId}</Tag>
            </div>
            <button
              type="button"
              aria-label="关闭"
              title="关闭（Esc）"
              onClick={onClose}
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Seg
              value={tab}
              onChange={setTab}
              options={[
                { v: "memory", l: "薄记忆本 (memory.md)" },
                { v: "done", l: "完工单 (done.md)" },
              ]}
            />
            <div
              data-testid="bot-memory-byte-meter"
              className="flex min-w-[130px] flex-col items-end gap-1"
              title={`当前 UTF-8 字节数：${currentBytes} / ${BOT_MEMORY_MAX_BYTES} B`}
            >
              <span className={cn("num text-[11px]", overLimit ? "font-medium text-destructive" : "text-muted-foreground")}>
                {currentBytes} / {BOT_MEMORY_MAX_BYTES} B
              </span>
              <Bar pct={pct} c={barColor} />
            </div>
          </div>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-[13px]">
          {error && <AlertBanner variant="error" compact data-testid="bot-memory-error">{error}</AlertBanner>}

          {loading && !memoryDoc && !doneLog ? (
            <div data-testid="bot-memory-loading" className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              <span>正在读取记忆本与完工单…</span>
            </div>
          ) : tab === "memory" ? (
            <div className="flex h-full min-h-[260px] flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
                <span>助手永久薄记忆本（上限 8KB），随系统自动加密备份</span>
                {memoryDoc?.updatedAt && (
                  <time className="num text-[11px]" title={formatTime(memoryDoc.updatedAt, "—")}>
                    更新于 {formatRelativeTime(memoryDoc.updatedAt)}
                  </time>
                )}
              </div>
              <textarea
                data-testid="bot-memory-textarea"
                aria-label="薄记忆本内容"
                className={cn(
                  "field min-h-[260px] flex-1 resize-y font-mono text-xs leading-5",
                  overLimit && "border-destructive/60 focus-visible:border-destructive",
                )}
                placeholder="记录助手的长期关注主线、偏好约定与关键上下文…"
                value={draft}
                disabled={saving}
                onChange={(e) => setDraft(e.target.value)}
              />
              {overLimit && (
                <p data-testid="bot-memory-overlimit" role="alert" className="text-xs font-medium text-destructive">
                  薄记忆本超出 8KB 上限（当前 {currentBytes} / {BOT_MEMORY_MAX_BYTES} B），请精简{" "}
                  {currentBytes - BOT_MEMORY_MAX_BYTES} 字节后再保存
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
                <span>共 {sortedEntries.length} 条客观完工记录</span>
                {doneLog?.updatedAt && (
                  <time className="num text-[11px]" title={formatTime(doneLog.updatedAt, "—")}>
                    更新于 {formatRelativeTime(doneLog.updatedAt)}
                  </time>
                )}
              </div>
              {sortedEntries.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle2 className="size-7 opacity-60" />}
                  title="暂无完工记录"
                  hint="该助手或子代理完成任务后，宿主会自动零成本追加结构化完工单到此。"
                />
              ) : (
                <ul data-testid="bot-done-list" className="space-y-2.5">
                  {sortedEntries.map((entry, idx) => {
                    const statusMeta = DONE_STATUS_META[entry.status];
                    const titleText = entry.title.trim() || entry.threadId;
                    return (
                      <li key={`${entry.threadId}-${entry.timestamp}-${idx}`} className="space-y-1.5 rounded-xl hairline bg-background/60 p-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Tag>{entry.source === "subagent" ? "子代理" : "助手"}</Tag>
                          <Tag className={cn("bg-transparent hairline", statusMeta.className)}>{statusMeta.label}</Tag>
                          <Tag>{entry.touchedFilesCount} 个文件</Tag>
                          <time className="num ml-auto text-[11px] text-muted-foreground" title={formatTime(entry.timestamp, entry.timestamp)}>
                            {formatRelativeTime(entry.timestamp)}
                          </time>
                        </div>
                        <div className="truncate text-[13px] font-medium text-foreground" title={titleText}>{titleText}</div>
                        {entry.conclusion && (
                          <p className="whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{entry.conclusion}</p>
                        )}
                        <div className="truncate font-mono text-[10.5px] text-muted-foreground/80" title={entry.threadId}>
                          thread: {entry.threadId}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t bg-sidebar/40 px-4 py-3">
          <Btn size="sm" variant="outline" data-testid="bot-memory-refresh-btn" loading={loading} disabled={saving} onClick={() => void loadAll()}>
            <RefreshCw size={12} />
            刷新
          </Btn>
          {tab === "memory" ? (
            <div className="flex items-center gap-2.5">
              <span className="text-[11px] text-muted-foreground">{isDirty ? "有未保存修改" : "已保存"}</span>
              <Btn size="sm" variant="solid" data-testid="bot-memory-save-btn" loading={saving} disabled={loading || saving || overLimit || !isDirty} onClick={() => void handleSave()}>
                <Save size={12} />
                保存记忆本
              </Btn>
            </div>
          ) : (
            <Btn size="sm" variant="outline" onClick={onClose}>关闭</Btn>
          )}
        </footer>
      </div>
    </div>
  );
}
