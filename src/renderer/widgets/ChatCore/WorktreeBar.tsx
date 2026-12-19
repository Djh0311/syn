import { useCallback, useEffect, useState } from "react";
import type { ConversationThreadRecord, WorktreeMeta } from "../../../shared/protocol";
import {
  errorLabel,
  selectThread,
  governanceClient,
  useNodeRead,
} from "../../store/workbenchStore";
import { Btn, Tag } from "../../ui";

export function worktreeView(thread: ConversationThreadRecord, threads: ConversationThreadRecord[]) {
  const copy = thread.worktree;
  if (copy?.status !== "handed_off") return { worktree: copy };
  // Old records can point to a deleted successor. Keep the original
  // record intact so a restored conversation can be opened again.
  const present = copy.handedOffTo && threads.some(t =>
    t.threadId === copy.handedOffTo && t.projectId === thread.projectId);
  return {
    worktree: present ? copy : { ...copy, handedOffTo: undefined },
    handoffHint: present ? "工作副本已交给后续对话，请去那个对话继续" : "工作副本已交接，此对话仅供查看",
  };
}

export function WorktreeBar({
  nodeId,
  threadId,
  meta,
  status,
  offline,
}: {
  nodeId: string;
  threadId: string;
  meta: WorktreeMeta;
  status: string;
  offline: boolean;
}) {
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [conflicts, setConflicts] = useState<string[]>([]);
  // Re-check the copy whenever you come back to the window, instead of asking you to press 刷新.
  useEffect(() => {
    const again = () => refresh((v) => v + 1);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);
  const read = useNodeRead(
    offline ? "" : threadId,
    revision,
    useCallback(() => {
      return governanceClient(nodeId).getThreadWorktree(threadId);
    }, [nodeId, threadId, status, meta.status, meta.cleanupStatus]),
  );
  const wt = read?.data;
  const state =
    meta.status === "active" ? (wt?.status ?? meta.status) : meta.status;
  const cleanup = wt?.cleanupStatus ?? meta.cleanupStatus;
  const childId = meta.status === "handed_off" ? meta.handedOffTo : wt?.handedOffTo;
  const blocked =
    offline || busy || status === "running" || status === "waiting_approval";
  async function run(action: "cleanup" | "merge" | "abort" | "discard") {
    setBusy(true);
    setMessage("");
    try {
      const api = governanceClient(nodeId);
      if (action === "cleanup") {
        const result = await api.cleanupThreadWorktree(threadId);
        setMessage(
          result.cleanupError ??
            result.message ??
            (result.ok ? "清理完成" : "清理失败"),
        );
      } else if (action === "merge") {
        const result = await api.mergeThreadWorktree(threadId, false);
        setConflicts(result.conflictFiles ?? []);
        setMessage(result.message ?? (result.ok ? "已合并" : "合并未完成"));
      } else if (action === "abort") {
        await api.abortThreadWorktreeMerge(threadId);
        setConflicts([]);
      } else await api.discardThreadWorktree(threadId);
    } catch (e) {
      setMessage(errorLabel(e));
    } finally {
      setBusy(false);
      refresh((v) => v + 1);
    }
  }
  async function discard() {
    await run("discard");
  }
  const stateLabel = {
    active: "进行中",
    merged: "已合并",
    discarded: "已丢弃",
    handed_off: childId ? "工作副本已交给后续对话" :
      meta.discardedAt ? "已丢弃" : meta.mergedAt ? "已合并" : "找不到接手对话",
  }[state];
  return (
    <section className="border-b px-5 py-2 text-xs" aria-label="工作副本">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground" title="在独立的代码副本（单独目录和分支）里改动，不影响主线">工作副本</span>
        <strong className="font-mono text-[11.5px]">{meta.branch}</strong>
        <Tag>{stateLabel}</Tag>
        {state === "merged" &&
          (cleanup === "pending" || cleanup === "failed") && (
            <>
              <span>
                {cleanup === "pending"
                  ? "已合并 · 副本目录还没清理"
                  : "清理失败：" +
                    (wt?.cleanupError ?? meta.cleanupError ?? "请重试")}
              </span>
              <Btn disabled={blocked} loading={busy} onClick={() => run("cleanup")}>
                清理工作副本
              </Btn>
            </>
          )}
        {state === "handed_off" && childId && (
          <Btn disabled={offline} onClick={() => selectThread(nodeId, childId)}>
            去子对话继续
          </Btn>
        )}
        {wt && state === "active" && (
          <span className="text-muted-foreground">
            {wt.dirtyFiles.length} 个未提交文件 · {wt.aheadCount} 个未合并提交
          </span>
        )}
        {state === "active" && (
          <>
            <span className="text-muted-foreground">只在本机合并回 {meta.baseBranch}，不推送远端</span>
            <span className="ml-auto flex items-center gap-1">
              {wt?.conflictInProgress || conflicts.length ? (
                <Btn variant="outline" disabled={blocked} onClick={() => run("abort")}
                  title="放弃这次合并，回到合并前的状态">
                  中止合并
                </Btn>
              ) : (
                <Btn variant="outline" disabled={blocked}
                  title={`把副本里的改动合并回本机的 ${meta.baseBranch}`} onClick={() => run("merge")}>
                  合并回去
                </Btn>
              )}
              <span aria-hidden className="mx-1 h-4 w-px bg-border" />
              <Btn
                variant="danger"
                disabled={blocked || wt?.conflictInProgress}
                title="删除这个工作副本"
                onClick={() => void discard()}
              >
                丢弃副本
              </Btn>
            </span>
          </>
        )}
      </div>
      {(wt?.conflictFiles.length ? wt.conflictFiles : conflicts).length > 0 && (
        <div className="mt-1.5 rounded-md bg-warn/10 px-2 py-1.5 text-warn">
          <p className="mb-0.5">这些文件有冲突，需要先处理或中止合并：</p>
          {(wt?.conflictFiles.length ? wt.conflictFiles : conflicts).map((f) => (
            <p key={f} className="font-mono">{f}</p>
          ))}
        </div>
      )}
      {(message || read?.error) && (
        <p role="status" className="mt-1 text-muted-foreground">{message || read?.error}</p>
      )}
    </section>
  );
}
