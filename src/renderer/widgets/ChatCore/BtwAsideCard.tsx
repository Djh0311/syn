import { useEffect, useId, useRef, useState } from "react";
import { Check, Copy, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import { errorLabel, governanceClient, useWorkbench } from "../../store/workbenchStore";
import { RichText } from "../FileDrawer";
import { Btn } from "../../ui";

export function BtwAsideCard({
  nodeId,
  projectId,
  threadId,
  question,
  close,
  onRestoreQuestion,
  onFailRestore,
}: {
  nodeId: string;
  projectId?: string;
  threadId: string;
  question: string;
  close(): void;
  onRestoreQuestion?: (question: string) => void;
  onFailRestore?: (question: string) => void;
}) {
  const asideId = useId();
  const resolvedProjectId = useWorkbench(
    (s) => projectId ?? s.nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId)?.projectId,
  );
  const [answer, setAnswer] = useState("正在思考…");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [copiedAt, setCopiedAt] = useState(0);
  const onFailRestoreRef = useRef(onFailRestore);
  onFailRestoreRef.current = onFailRestore;
  const userDismissedRef = useRef(false);
  const settledRef = useRef(false);
  const handleUserClose = () => {
    userDismissedRef.current = true;
    close();
  };
  useEffect(() => {
    if (!copiedAt) return;
    const timer = setTimeout(() => setCopiedAt(0), 1800);
    return () => clearTimeout(timer);
  }, [copiedAt]);
  useEffect(() => {
    const controller = new AbortController();
    settledRef.current = false;
    userDismissedRef.current = false;
    setLoading(true);
    setFailed(false);
    setAnswer("正在思考…");
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); handleUserClose(); } };
    window.addEventListener("keydown", key, true);
    void governanceClient(nodeId).request(`/api/threads/${encodeURIComponent(threadId)}/btw`, z.object({ answer: z.string() }), {
      method: "POST", body: JSON.stringify({ question }), signal: controller.signal,
    }).then(r => {
      if (!controller.signal.aborted) {
        settledRef.current = true;
        setFailed(false);
        setAnswer(r.answer);
        setLoading(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        settledRef.current = true;
        setFailed(true);
        setAnswer("旁白暂时不可用，请稍后重试");
        setLoading(false);
        onFailRestoreRef.current?.(question);
      }
    });
    return () => {
      controller.abort();
      window.removeEventListener("keydown", key, true);
      if (!settledRef.current && !userDismissedRef.current) {
        onFailRestoreRef.current?.(question);
      }
    };
  }, [nodeId, threadId, question]);
  return (
    <aside aria-label="旁白快问" className="mb-2 rounded-lg border bg-card p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <strong className="min-w-0 truncate text-xs font-medium">旁白 · {question}</strong>
        <div className="flex shrink-0 items-center gap-1">
          {failed && onRestoreQuestion && (
            <Btn
              size="xs"
              variant="outline"
              data-testid="btw-restore-btn"
              title="将失败的 /btw 问题填回输入框"
              onClick={() => onRestoreQuestion(question)}
            >
              <RotateCcw size={12} />
              <span>填回输入框</span>
            </Btn>
          )}
          <Btn
            size="xs"
            variant="ghost"
            aria-label="复制旁白"
            title="复制旁白"
            disabled={loading || !answer}
            onClick={() =>
              void navigator.clipboard
                .writeText(answer)
                .then(() => setCopiedAt(Date.now()))
                .catch((e) => toast.error(errorLabel(e)))
            }
          >
            {copiedAt ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedAt ? "已复制" : "复制"}</span>
          </Btn>
          <Btn size="xs" variant="ghost" aria-label="关闭旁白" title="关闭旁白（Esc）" onClick={handleUserClose}>
            <X size={12} />
          </Btn>
        </div>
      </div>
      {loading ? (
        <p className="mt-1.5 min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">{answer}</p>
      ) : (
        <div className="markdown mt-1.5 text-xs leading-relaxed text-foreground/90">
          <RichText text={answer} nodeId={nodeId} projectId={resolvedProjectId} threadId={threadId} messageId={`btw:${threadId}:${asideId}`} allowRemoteImages />
        </div>
      )}
      <small className="mt-1.5 block text-[11px] text-muted-foreground">不写入对话记录 · Esc 关闭</small>
    </aside>
  );
}
