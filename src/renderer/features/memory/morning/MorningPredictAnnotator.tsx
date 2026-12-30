import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ShieldAlert, Sparkles } from "lucide-react";
import { cn } from "../../../ui";

export interface MorningPredictAnnotatorProps {
  predictedText: string;
  initialValue?: string;
  draftValue?: string;
  onDraftChange?: (value: string) => void;
  mode?: "instruct" | "amend";
  deferLabel?: string;
  readOnly?: boolean;
  submitting?: boolean;
  compact?: boolean;
  highRiskReason?: string | null;
  errorMessage?: string;
  onSubmit: (text: string, opts?: { highRiskConfirmed?: boolean }) => void | Promise<void>;
  onDefer?: () => void | Promise<void>;
  onCancel: () => void;
  onDismissHighRisk?: () => void;
}

export function MorningPredictAnnotator({
  predictedText,
  initialValue,
  draftValue,
  onDraftChange,
  mode = "instruct",
  deferLabel = "先放放，过几天再说",
  readOnly = false,
  submitting = false,
  compact = false,
  highRiskReason,
  errorMessage,
  onSubmit,
  onDefer,
  onCancel,
  onDismissHighRisk,
}: MorningPredictAnnotatorProps) {
  const hasExplicitInitial = Boolean(initialValue?.trim() || draftValue?.trim());
  const seedText = (initialValue?.trim() || draftValue?.trim() || predictedText || "").trim();

  const [value, setValue] = useState(seedText);
  const [isPredicted, setIsPredicted] = useState(!hasExplicitInitial && mode === "instruct" && Boolean(predictedText));
  const composingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || readOnly) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [readOnly]);

  const updateValue = (next: string, nextPredicted: boolean) => {
    setValue(next);
    setIsPredicted(nextPredicted);
    onDraftChange?.(nextPredicted ? "" : next);
  };

  const acceptPredictionForEdit = () => {
    setIsPredicted(false);
    onDraftChange?.(value);
    const el = textareaRef.current;
    if (el) {
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  };

  const clearForManualInput = () => {
    updateValue("", false);
    onDismissHighRisk?.();
    textareaRef.current?.focus();
  };

  const handleSubmit = (highRiskConfirmed = false) => {
    if (readOnly || submitting) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    void onSubmit(trimmed, { highRiskConfirmed });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) {
      return;
    }
    if (e.key === "Tab") {
      if (isPredicted && !e.shiftKey) {
        e.preventDefault();
        acceptPredictionForEdit();
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(false);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  if (readOnly) {
    return (
      <div
        data-testid="morning-predict-annotator"
        className="mt-3 rounded-lg border border-[#1c1b18]/[0.12] bg-[#f3f1ec] px-3.5 py-2.5 text-xs text-[#56534c] dark:border-[#edeae3]/[0.14] dark:bg-[#24231f] dark:text-[#aea99f]"
      >
        正在只读查看历史晨报，切回最新日期即可批示。
      </div>
    );
  }

  return (
    <div
      data-testid="morning-predict-annotator"
      className={cn(
        "mt-3 rounded-lg border border-[#1c1b18]/[0.16] bg-[#f3f1ec] dark:border-[#edeae3]/[0.18] dark:bg-[#24231f]",
        compact ? "p-2.5" : "p-3.5",
      )}
      onClick={(ev) => ev.stopPropagation()}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#8a867d] dark:text-[#78746b]">
        <span className="inline-flex items-center gap-1.5 font-medium text-[#2f5d50] dark:text-[#68b29b]">
          <Sparkles className="size-3.5 shrink-0" aria-hidden />
          {mode === "amend"
            ? "修改已发批示 · 改完按 Enter 重新派发"
            : isPredicted
              ? "预测批示 · 可直接发、点进去改字，或清空重写"
              : "编辑批示 · Enter 直接发，Shift+Enter 换行"}
        </span>
        {!compact && (
          <span className="hidden items-center gap-1.5 text-[11px] sm:inline-flex">
            <kbd className="rounded border border-[#1c1b18]/[0.16] bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-[#56534c] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f]">
              Tab
            </kbd>
            <span>采纳</span>
            <span>·</span>
            <kbd className="rounded border border-[#1c1b18]/[0.16] bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-[#56534c] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f]">
              Enter
            </kbd>
            <span>直接发</span>
          </span>
        )}
      </div>

      <textarea
        ref={textareaRef}
        data-testid="morning-predict-textarea"
        data-predicted={isPredicted ? "1" : "0"}
        aria-label="批示内容"
        rows={compact ? 2 : 3}
        disabled={submitting}
        value={value}
        placeholder="直接用大白话写下你的想法，回车发送…"
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onChange={(e) => {
          updateValue(e.target.value, false);
          if (highRiskReason) onDismissHighRisk?.();
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          "w-full min-w-0 resize-y rounded-lg border border-[#1c1b18]/[0.12] bg-white px-3 py-2 text-[14px] leading-relaxed outline-none transition-colors focus:border-[#2f5d50] dark:border-[#edeae3]/[0.12] dark:bg-[#1c1b18] dark:focus:border-[#68b29b]",
          isPredicted
            ? "italic text-[#7b776d] dark:text-[#8c887e]"
            : "not-italic text-[#1c1b18] dark:text-[#edeae3]",
          compact && "text-[13px]",
        )}
      />

      {highRiskReason && (
        <div
          data-testid="morning-high-risk-confirm"
          role="alert"
          className="mt-2.5 space-y-2 rounded-lg border border-[#b5432a]/35 bg-[#b5432a]/[0.08] px-3 py-2.5 text-xs text-[#1c1b18] dark:border-[#e67a63]/40 dark:bg-[#e67a63]/[0.12] dark:text-[#edeae3]"
        >
          <div className="flex items-start gap-2 text-[#b5432a] dark:text-[#e67a63]">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1 leading-relaxed">
              <div className="font-semibold">高危操作需二次落槌确认</div>
              <p className="mt-0.5 break-words opacity-90">{highRiskReason}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="morning-high-risk-confirm-btn"
              disabled={submitting}
              onClick={() => handleSubmit(true)}
              className="rounded-md bg-[#b5432a] px-3 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-[#e67a63] dark:text-[#141412]"
            >
              {submitting ? "正在执行…" : "确认执行本次操作"}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => onDismissHighRisk?.()}
              className="rounded-md border border-[#1c1b18]/[0.16] bg-white px-2.5 py-1 text-xs text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
            >
              暂不执行
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="mt-2 break-words text-xs text-[#b5432a] dark:text-[#e67a63]">
          {errorMessage}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {isPredicted && (
            <button
              type="button"
              data-testid="morning-predict-edit-btn"
              disabled={submitting}
              onClick={acceptPredictionForEdit}
              className="rounded-md border border-[#1c1b18]/[0.16] bg-white px-2.5 py-1 text-xs text-[#56534c] transition-colors hover:border-[#8a867d] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
            >
              在此基础上改
            </button>
          )}
          <button
            type="button"
            data-testid="morning-predict-clear-btn"
            disabled={submitting}
            onClick={clearForManualInput}
            className="rounded-md border border-[#1c1b18]/[0.16] bg-white px-2.5 py-1 text-xs text-[#56534c] transition-colors hover:border-[#8a867d] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
          >
            清空自己写
          </button>
          {onDefer && mode === "instruct" && (
            <button
              type="button"
              data-testid="morning-predict-defer-btn"
              disabled={submitting}
              onClick={() => void onDefer()}
              className="px-1.5 py-1 text-xs text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              {deferLabel}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="px-1.5 py-1 text-xs text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="morning-predict-submit-btn"
            disabled={submitting || !value.trim()}
            onClick={() => handleSubmit(false)}
            className="rounded-md bg-[#2f5d50] px-3.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:bg-[#68b29b] dark:text-[#141412]"
          >
            {submitting ? "发送中…" : mode === "amend" ? "更新批示" : "确认发送"}
          </button>
        </div>
      </div>
    </div>
  );
}
