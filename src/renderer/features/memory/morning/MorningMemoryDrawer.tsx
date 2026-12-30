import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FileText, RotateCcw } from "lucide-react";
import type { MorningMemoryChange } from "../../../../shared/protocol";
import { SideDrawer, cn } from "../../../ui";
import {
  CHANGE_CATEGORY_LABELS,
  CHANGE_KIND_LABELS,
  docDisplayName,
  resolveChangeDisplayText,
} from "./morningAdapter";

type ChangeFilterKey = "all" | "whoami" | "ideas" | "projects";

function matchChangeFilter(change: MorningMemoryChange, key: ChangeFilterKey): boolean {
  if (key === "all") return true;
  if (key === "whoami") return change.category === "whoami";
  if (key === "ideas") return change.category === "idea";
  return change.category === "key_decision" || change.category === "workflow" || change.category === "lesson";
}

export interface MorningMemoryDrawerProps {
  open: boolean;
  onClose: () => void;
  changes: readonly MorningMemoryChange[];
  revertedEntryIds: readonly string[];
  busy: boolean;
  readOnly?: boolean;
  onUndo: (change: MorningMemoryChange) => void;
  openKbDoc?: (relPath: string) => void;
}

export function MorningMemoryDrawer({
  open,
  onClose,
  changes,
  revertedEntryIds,
  busy,
  readOnly = false,
  onUndo,
  openKbDoc,
}: MorningMemoryDrawerProps) {
  const [filter, setFilter] = useState<ChangeFilterKey>("all");
  const [expandedDiffIds, setExpandedDiffIds] = useState<Record<string, boolean>>({});

  const activeCount = useMemo(
    () => changes.filter((c) => !c.reverted && !revertedEntryIds.includes(c.entryId)).length,
    [changes, revertedEntryIds],
  );

  const counts = useMemo(
    () => ({
      all: changes.length,
      whoami: changes.filter((c) => matchChangeFilter(c, "whoami")).length,
      ideas: changes.filter((c) => matchChangeFilter(c, "ideas")).length,
      projects: changes.filter((c) => matchChangeFilter(c, "projects")).length,
    }),
    [changes],
  );

  const visibleChanges = useMemo(
    () => changes.filter((c) => matchChangeFilter(c, filter)),
    [changes, filter],
  );

  const toggleDiff = (entryId: string) => {
    setExpandedDiffIds((prev) => ({ ...prev, [entryId]: !prev[entryId] }));
  };

  return (
    <SideDrawer
      open={open}
      onClose={onClose}
      title={`昨晚长期记忆变动（${activeCount} 处）`}
      className="w-[420px] bg-white xl:w-[460px] dark:bg-[#1c1b18]"
    >
      <div data-testid="morning-memory-drawer" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="shrink-0 space-y-3 border-b border-[#1c1b18]/[0.09] px-4 py-3 dark:border-[#edeae3]/[0.09]">
          {readOnly ? (
            <p
              data-testid="morning-memory-readonly-notice"
              className="m-0 rounded-lg bg-[#f3f1ec] px-2.5 py-2 text-xs leading-relaxed text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]"
            >
              正在只读查看历史晨报，已禁用撤销操作，避免误改当前知识库。
            </p>
          ) : (
            <p className="m-0 text-xs leading-relaxed text-[#8a867d] dark:text-[#78746b]">
              自动整理仅做事实记账；若觉得记偏了，可展开对照前后行并单条撤销，不影响其余内容。
            </p>
          )}
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="记忆变动分类筛选">
            {(
              [
                ["all", `全部 (${counts.all})`],
                ["whoami", `我是谁 (${counts.whoami})`],
                ["ideas", `我的想法 (${counts.ideas})`],
                ["projects", `项目卡 (${counts.projects})`],
              ] as const
            ).map(([key, label]) => {
              const active = filter === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(key)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                    active
                      ? "bg-[#1c1b18] text-[#faf9f6] dark:bg-[#edeae3] dark:text-[#141412]"
                      : "bg-[#f3f1ec] text-[#56534c] hover:text-[#1c1b18] dark:bg-[#24231f] dark:text-[#aea99f] dark:hover:text-[#edeae3]",
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {visibleChanges.length === 0 ? (
            <p className="py-10 text-center text-xs text-[#8a867d] dark:text-[#78746b]">当前分类下没有记忆变动。</p>
          ) : (
            visibleChanges.map((ch) => {
              const reverted = ch.reverted || revertedEntryIds.includes(ch.entryId);
              const diffOpen = Boolean(expandedDiffIds[ch.entryId]);
              const hasDiff = ch.beforeLines.length > 0 || ch.afterLines.length > 0;
              return (
                <article
                  key={ch.entryId}
                  data-testid="morning-memory-diff-card"
                  className={cn(
                    "rounded-xl border border-[#1c1b18]/[0.09] bg-[#f3f1ec]/70 p-3.5 text-xs transition-opacity dark:border-[#edeae3]/[0.09] dark:bg-[#24231f]",
                    reverted && "opacity-55",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">
                        {docDisplayName(ch.relPath)}
                      </span>
                      <span className="rounded bg-white px-1.5 py-0.5 text-[10.5px] text-[#56534c] dark:bg-[#1c1b18] dark:text-[#aea99f]">
                        {CHANGE_CATEGORY_LABELS[ch.category] ?? ch.categoryLabel}
                      </span>
                      <span className="rounded bg-white px-1.5 py-0.5 text-[10.5px] text-[#8a867d] dark:bg-[#1c1b18] dark:text-[#78746b]">
                        {CHANGE_KIND_LABELS[ch.kind] ?? ch.kind}
                      </span>
                    </div>
                    {reverted && (
                      <span className="text-[11px] font-medium text-[#8a867d] dark:text-[#78746b]">已撤销</span>
                    )}
                  </div>

                  {ch.section && (
                    <div className="mt-1 text-[11px] text-[#8a867d] dark:text-[#78746b]">章节：{ch.section}</div>
                  )}

                  <p className="mt-1.5 break-words leading-relaxed text-[#56534c] dark:text-[#aea99f]">
                    {resolveChangeDisplayText(ch)}
                  </p>

                  {hasDiff && (
                    <div className="mt-2">
                      <button
                        type="button"
                        onClick={() => toggleDiff(ch.entryId)}
                        className="inline-flex items-center gap-1 text-[11.5px] text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
                      >
                        {diffOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                        {diffOpen ? "收起前后对比" : "展开前后对比"}
                      </button>
                      {diffOpen && (
                        <div className="mt-1.5 space-y-1 rounded-lg border border-[#1c1b18]/[0.09] bg-white p-2.5 font-mono text-[11px] leading-relaxed dark:border-[#edeae3]/[0.09] dark:bg-[#1c1b18]">
                          {ch.beforeLines.map((line, idx) => (
                            <div
                              key={`b:${idx}`}
                              className="break-words rounded bg-[#b5432a]/[0.09] px-1.5 py-0.5 text-[#b5432a] line-through dark:bg-[#e67a63]/[0.14] dark:text-[#e67a63]"
                            >
                              - {line}
                            </div>
                          ))}
                          {ch.afterLines.map((line, idx) => (
                            <div
                              key={`a:${idx}`}
                              className="break-words rounded bg-[#256847]/[0.09] px-1.5 py-0.5 text-[#256847] dark:bg-[#6cc293]/[0.13] dark:text-[#6cc293]"
                            >
                              + {line}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#1c1b18]/[0.08] pt-2 dark:border-[#edeae3]/[0.08]">
                    {openKbDoc ? (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          openKbDoc(ch.relPath);
                        }}
                        className="inline-flex items-center gap-1 text-[11.5px] text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
                      >
                        <FileText className="size-3" aria-hidden />
                        打开原文档
                      </button>
                    ) : (
                      <span className="truncate text-[11px] text-[#8a867d] dark:text-[#78746b]">{ch.relPath}</span>
                    )}

                    <button
                      type="button"
                      data-testid="morning-memory-undo-btn"
                      disabled={readOnly || busy || reverted || !ch.canUndo}
                      title={
                        readOnly
                          ? "历史晨报只读，不可撤销"
                          : !ch.canUndo
                            ? ch.undoBlockedReason || "当前不支持撤销"
                            : "撤销这条记忆改动"
                      }
                      onClick={() => {
                        if (!readOnly) onUndo(ch);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[#1c1b18]/[0.16] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#56534c] transition-colors hover:border-[#8a867d] hover:text-[#1c1b18] disabled:opacity-45 dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
                    >
                      <RotateCcw className="size-3" aria-hidden />
                      {reverted ? "已撤销" : readOnly ? "只读不可撤销" : "撤销这条改动"}
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>
    </SideDrawer>
  );
}
