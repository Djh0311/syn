import type { TranscriptItem } from "../../shared/protocol";

type Action = Extract<TranscriptItem, { type: "thought" | "tool_call" }>;
type Step = Action | Extract<TranscriptItem, {type:"approval"}>;
export type ProcessGroup = { type: "process"; steps: Step[]; durationMs?: number };
export function processGroupKey(group: ProcessGroup) {
  return "process-" + (group.steps[0]?.itemId ?? "empty");
}

function autoApproved(item: TranscriptItem) {
  return item.type === "approval" && item.decidedBy === "mode" && !!item.optionId && !item.cancelled;
}

export function groupTranscriptTurns(items: TranscriptItem[]) {
  const result: Array<Exclude<TranscriptItem, Action> | ProcessGroup> = [];
  let turn: TranscriptItem[] = [];
  function renderTurn() {
    const steps = turn.filter((item): item is Step => item.type === "thought" || item.type === "tool_call" || autoApproved(item));
    const anchor = turn.find(item => item.type === "assistant") ?? steps[0];
    for (const item of turn) {
      if (item === anchor && steps.length)
        result.push({ type: "process", steps, durationMs: turn.findLast(i => i.type === "assistant")?.durationMs });
      if (item.type !== "thought" && item.type !== "tool_call" && !autoApproved(item)) result.push(item);
    }
    turn = [];
  }
  for (const item of items) {
    if (item.type === "user" && item.hidden) continue;
    if (
      item.type === "user" ||
      item.type === "system_error" ||
      item.type === "subagent_notice" ||
      (item.type === "approval" && !autoApproved(item))
    ) {
      renderTurn();
      result.push(item);
    } else turn.push(item);
  }
  renderTurn();
  return result;
}
