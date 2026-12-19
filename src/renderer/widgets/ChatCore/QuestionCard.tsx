import { useEffect, useRef, useState } from "react";
import { HelpCircle, Send, X } from "lucide-react";
import type { QuestionCardAnswerEntry } from "../../../shared/protocol";
import { markThreadQuestionToolCallHandled } from "../../store/chatSessionStore";
import {
  answerQuestion,
  errorLabel,
  setThreadQuestionCard,
  syncThreadQuestionCard,
  useThreadQuestionCard,
  useWorkbench,
} from "../../store/workbenchStore";
import { Btn, cn } from "../../ui";

export function QuestionCard({
  nodeId,
  threadId,
  online,
  disabled = false,
  expectedToolCallId,
}: {
  nodeId: string;
  threadId: string;
  online: boolean;
  disabled?: boolean;
  expectedToolCallId?: string;
}) {
  const card = useThreadQuestionCard(nodeId, threadId);
  const tailReadRevision = useWorkbench((s) => s.tailReadRevision);
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [customTexts, setCustomTexts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeToolCallIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    void syncThreadQuestionCard(nodeId, threadId, controller.signal);
    return () => controller.abort();
  }, [nodeId, threadId, online, tailReadRevision]);

  const currentToolCallId = card?.toolCallId ?? null;
  useEffect(() => {
    if (activeToolCallIdRef.current === currentToolCallId) return;
    activeToolCallIdRef.current = currentToolCallId;
    setSelections({});
    setCustomTexts({});
    setSubmitting(false);
    setError(null);
  }, [currentToolCallId]);

  if (!card || card.status === "answered" || (expectedToolCallId && card.toolCallId !== expectedToolCallId)) return null;

  if (card.status === "expired" || card.status === "dismissed") {
    return (
      <section
        data-testid="question-card"
        data-question-status={card.status}
        data-tool-call-id={card.toolCallId}
        aria-label="问答卡已过期"
        className="mb-2 rounded-xl border border-border/70 bg-card/95 px-3 py-2 text-xs shadow-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <span data-testid="question-card-expired" className="text-muted-foreground">
            该问答卡已过期或对话已取消，请继续对话。
          </span>
          <Btn
            size="xs"
            variant="ghost"
            aria-label="收起过期问答卡"
            onClick={() => {
              markThreadQuestionToolCallHandled(nodeId, threadId, card.toolCallId);
              setThreadQuestionCard(nodeId, threadId, null);
            }}
          >
            <X size={12} />
            <span>收起</span>
          </Btn>
        </div>
      </section>
    );
  }

  const toggleOption = (questionId: string, label: string, multiSelect: boolean) => {
    setError(null);
    setSelections((prev) => {
      const current = prev[questionId] ?? [];
      if (!multiSelect) {
        return { ...prev, [questionId]: [label] };
      }
      const next = current.includes(label)
        ? current.filter((item) => item !== label)
        : [...current, label];
      return { ...prev, [questionId]: next };
    });
  };

  const updateCustomText = (questionId: string, value: string) => {
    setError(null);
    setCustomTexts((prev) => ({ ...prev, [questionId]: value }));
  };

  const allAnswered = card.questions.every(
    (q) => (selections[q.id]?.length ?? 0) > 0 || Boolean(customTexts[q.id]?.trim()),
  );

  const handleSubmit = async () => {
    if (submitting || disabled || !online) return;
    if (!allAnswered) {
      setError("请先为每个问题选择选项或填写补充说明");
      return;
    }
    const answers: QuestionCardAnswerEntry[] = card.questions.map((q) => {
      const picked = selections[q.id] ?? [];
      const custom = customTexts[q.id]?.trim();
      return {
        questionId: q.id,
        selectedOptions: picked,
        ...(custom ? { customText: custom } : {}),
      };
    });
    setSubmitting(true);
    setError(null);
    try {
      await answerQuestion(nodeId, threadId, {
        toolCallId: card.toolCallId,
        answers,
      });
    } catch (err) {
      setError(errorLabel(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      data-testid="question-card"
      data-question-status={card.status ?? "pending"}
      data-tool-call-id={card.toolCallId}
      aria-label={card.title || "待确认问题"}
      className="mb-2.5 rounded-2xl border border-border/80 bg-card p-3.5 shadow-[0_2px_10px_rgba(0,0,0,0.04)] dark:shadow-none"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <HelpCircle size={15} className="shrink-0 text-primary" />
          <strong className="truncate text-xs font-semibold text-foreground">
            {card.title || "需要你确认的问题"}
          </strong>
          <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10px] text-muted-foreground">
            {card.questions.length} 题
          </span>
        </div>
      </div>

      <div
        data-testid="question-card-body"
        className="mt-2.5 max-h-60 space-y-3 overflow-y-auto pr-1"
      >
        {card.questions.map((q, index) => {
          const selected = selections[q.id] ?? [];
          const customValue = customTexts[q.id] ?? "";
          return (
            <fieldset
              key={q.id}
              data-testid={`question-item-${q.id}`}
              className="rounded-xl border border-border/60 bg-background/60 p-2.5"
            >
              <legend className="sr-only">{q.question}</legend>
              <div className="flex items-start justify-between gap-2 text-xs font-medium text-foreground">
                <span>
                  {card.questions.length > 1 ? `${index + 1}. ` : ""}
                  {q.header ? <span className="mr-1.5 text-muted-foreground">[{q.header}]</span> : null}
                  {q.question}
                </span>
                <span className="shrink-0 text-[10px] font-normal text-muted-foreground">
                  {q.multiSelect ? "多选" : "单选"}
                </span>
              </div>

              <div className="mt-2 space-y-1.5">
                {q.options.map((opt, optIdx) => {
                  const checked = selected.includes(opt.label);
                  const inputId = `q-${card.toolCallId}-${q.id}-${optIdx}`;
                  return (
                    <label
                      key={opt.label}
                      htmlFor={inputId}
                      data-testid={`question-option-${q.id}-${optIdx}`}
                      className={cn(
                        "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                        checked
                          ? "border-primary/60 bg-primary/8 text-foreground"
                          : "border-border/50 bg-card/70 text-foreground/90 hover:bg-accent/60",
                        (submitting || disabled) && "cursor-not-allowed opacity-60",
                      )}
                    >
                      <input
                        id={inputId}
                        type={q.multiSelect ? "checkbox" : "radio"}
                        name={`question-${card.toolCallId}-${q.id}`}
                        checked={checked}
                        disabled={submitting || disabled}
                        onChange={() => toggleOption(q.id, opt.label, q.multiSelect)}
                        className="mt-0.5 shrink-0 accent-primary"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">{opt.label}</span>
                        {opt.description && (
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>

              {q.allowCustomText !== false && (
                <div className="mt-2">
                  <input
                    type="text"
                    data-testid={`question-custom-input-${q.id}`}
                    value={customValue}
                    disabled={submitting || disabled}
                    onChange={(e) => updateCustomText(q.id, e.target.value)}
                    placeholder="补充说明（可选）"
                    className="w-full rounded-lg border border-border/60 bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none"
                  />
                </div>
              )}
            </fieldset>
          );
        })}
      </div>

      {error && (
        <div
          role="alert"
          data-testid="question-card-error"
          className="mt-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      <div className={cn("mt-2.5 flex items-center gap-2", online ? "justify-end" : "justify-between")}>
        {!online && <span className="text-[11px] text-muted-foreground">离线中，连上后可提交</span>}
        <Btn
          size="sm"
          variant="solid"
          data-testid="question-card-submit"
          loading={submitting}
          disabled={disabled || !online || submitting || !allAnswered}
          onClick={() => void handleSubmit()}
        >
          <Send size={12} />
          <span>{submitting ? "提交中…" : "提交回答"}</span>
        </Btn>
      </div>
    </section>
  );
}
