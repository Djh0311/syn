import { useState } from "react";
import { Btn } from "../../../ui";

interface MorningReworkFeedbackBarProps {
  optionLabel: string;
  submitting: boolean;
  onConfirm: (feedback: string) => void;
  onCancel: () => void;
}

export function MorningReworkFeedbackBar({
  optionLabel, submitting, onConfirm, onCancel,
}: MorningReworkFeedbackBarProps) {
  const [feedback, setFeedback] = useState("");
  return (
    <div
      data-testid="morning-rework-feedback-bar"
      className="cursor-default space-y-2 rounded-lg hairline bg-card px-3 py-2.5 text-xs"
      onClick={(ev) => ev.stopPropagation()}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing || submitting) return;
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          onCancel();
        }
      }}
    >
      <label className="block space-y-1.5 text-foreground">
        <span className="block font-medium">{optionLabel} · 告诉项目助手哪里要改</span>
        <input
          autoFocus
          data-testid="morning-rework-feedback-input"
          className="w-full min-w-0 rounded-md hairline bg-background px-2.5 py-1.5 text-foreground outline-none focus:border-ring"
          placeholder="随手写一句哪里要改（可留空直接退回）"
          disabled={submitting}
          value={feedback}
          onChange={(ev) => setFeedback(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key !== "Enter" || ev.nativeEvent.isComposing || submitting) return;
            ev.preventDefault();
            ev.stopPropagation();
            onConfirm(feedback);
          }}
        />
      </label>
      <div className="flex flex-wrap items-center gap-1.5">
        <Btn size="xs" variant="solid" data-testid="morning-rework-feedback-confirm" loading={submitting} onClick={() => onConfirm(feedback)}>
          确认退回返工
        </Btn>
        <Btn size="xs" variant="ghost" data-testid="morning-rework-feedback-cancel" disabled={submitting} onClick={onCancel}>
          取消
        </Btn>
      </div>
    </div>
  );
}
