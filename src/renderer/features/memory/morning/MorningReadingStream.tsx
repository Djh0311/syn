import { useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { formatMorningMissingSource } from "../../../../shared/morningMissingSource";
import type {
  MorningDecisionReceipt,
  MorningMissingSource,
  MorningOpsBriefItem,
} from "../../../../shared/protocol";
import * as wb from "../../../store/workbenchStore";
import { cn } from "../../../ui";
import {
  MISSING_SOURCE_KIND_LABELS,
  resolveTargetProject,
  type MorningReadingItem,
  type MorningShelvedEntry,
  type SummarySection,
} from "./morningAdapter";
import { MorningShelvedRow } from "./MorningShelvedRow";

export interface MorningReadingStreamProps {
  reportNodeId: string;
  reportDate: string;
  p3Items: readonly MorningReadingItem[];
  p4Items: readonly MorningReadingItem[];
  shelvedItems: readonly MorningShelvedEntry[];
  opsAlerts: readonly MorningOpsBriefItem[];
  missingSources: readonly MorningMissingSource[];
  legacySummarySections?: readonly SummarySection[];
  receipts: Record<string, MorningDecisionReceipt>;
  readOnly?: boolean;
  onSettled: (decisionId: string, receipt: MorningDecisionReceipt) => void;
  onAskReading?: (item: MorningReadingItem) => void;
  openKbDoc?: (relPath: string) => void;
}

export function MorningReadingStream({
  reportNodeId,
  reportDate,
  p3Items,
  p4Items,
  shelvedItems,
  opsAlerts,
  missingSources,
  legacySummarySections = [],
  receipts,
  readOnly = false,
  onSettled,
  onAskReading,
  openKbDoc,
}: MorningReadingStreamProps) {
  const [shelvedOpen, setShelvedOpen] = useState(false);

  const openReadingNote = (item: MorningReadingItem) => {
    if (item.sourceUrl && /^https?:\/\//i.test(item.sourceUrl)) {
      window.open(item.sourceUrl, "_blank", "noopener,noreferrer");
      return;
    }
    const targetPath = item.sourceRelPath || item.projectCardPath;
    if (targetPath && openKbDoc) {
      openKbDoc(targetPath);
      return;
    }
    toast.info("该条暂无可直达原件");
  };

  const transferReadingToProject = (item: MorningReadingItem) => {
    const nodes = wb.useWorkbench.getState().nodes;
    const candidateNames = [...item.targetProjects, item.projectName].filter((name) => name.trim().length > 0);
    for (const targetName of candidateNames) {
      const match = resolveTargetProject(nodes, reportNodeId, { projectName: targetName });
      if (match.status === "matched") {
        const lines = [
          `【晨报${item.sourceLabel}转交 · ${reportDate}】${item.title}`,
          item.summary,
          ...(item.sourceUrl ? [`参考链接：${item.sourceUrl}`] : []),
          ...(item.sourceRelPath ? [`原笔记：${item.sourceRelPath}`] : []),
          "请评估这条线索如何落到当前项目，并给我一个可执行建议。",
        ];
        if (wb.startNewChat({ fresh: true, nodeId: reportNodeId, projectId: match.projectId })) {
          wb.updateDraftChat({ text: lines.join("\n\n") });
          wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "draft" }));
          toast.success(`已转给「${targetName}」准备新对话`);
          return;
        }
      }
    }
    if (onAskReading) {
      onAskReading(item);
      return;
    }
    toast.info("暂未找到在线目标项目，可先打开原笔记参考");
  };

  const hasP5 = opsAlerts.length > 0 || missingSources.length > 0 || shelvedItems.length > 0;
  const showLegacyFallback = p3Items.length === 0 && p4Items.length === 0 && legacySummarySections.length > 0;

  return (
    <aside
      data-testid="morning-reading-stream"
      className="min-w-0 border-t border-[#1c1b18]/[0.09] pt-6 min-[980px]:border-l min-[980px]:border-t-0 min-[980px]:pl-7 min-[980px]:pt-0 dark:border-[#edeae3]/[0.09]"
    >
      {/* P3: 灵感、个人收藏与雷达机会 */}
      <section data-testid="morning-section-p3" className="mb-7">
        <div className="mb-3.5 flex items-baseline justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-semibold tracking-wide text-[#8a867d] dark:text-[#78746b]">
            <span className="rounded bg-[#f3f1ec] px-1.5 py-0.5 text-[11px] font-semibold text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]">
              P3
            </span>
            灵感、个人收藏与雷达机会
          </span>
        </div>
        {p3Items.length === 0 ? (
          <p className="text-[13px] text-[#8a867d] dark:text-[#78746b]">今早暂无新的灵感或雷达线索。</p>
        ) : (
          <div className="space-y-4">
            {p3Items.map((item) => (
              <div key={item.id} data-testid="morning-p3-item" className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[11px] font-semibold",
                      item.sourceKind === "mine"
                        ? "bg-[#9a6515]/[0.1] text-[#9a6515] dark:bg-[#e2b05a]/[0.14] dark:text-[#e2b05a]"
                        : "bg-[#f3f1ec] text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]",
                    )}
                  >
                    {item.sourceKind === "mine" ? "个人想法" : "雷达机会"}
                  </span>
                  <span className="break-words text-[14px] font-semibold leading-snug text-[#1c1b18] dark:text-[#edeae3]">
                    {item.title}
                  </span>
                </div>
                <p className="m-0 break-words text-[13.2px] leading-[1.65] text-[#56534c] dark:text-[#aea99f]">
                  {item.summary}
                </p>
                <div className="flex flex-wrap items-center gap-2.5 text-[11.8px] text-[#8a867d] dark:text-[#78746b]">
                  {item.targetProjects.length > 0 && (
                    <span className="break-words">可反哺：{item.targetProjects.join(" · ")}</span>
                  )}
                  {(item.sourceUrl || item.sourceRelPath || item.projectCardPath) && (
                    <button
                      type="button"
                      onClick={() => openReadingNote(item)}
                      className="inline-flex items-center gap-0.5 transition-colors hover:text-[#1c1b18] dark:hover:text-[#edeae3]"
                    >
                      打开笔记 <ArrowUpRight className="size-3" aria-hidden />
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="morning-p3-transfer-btn"
                    onClick={() => transferReadingToProject(item)}
                    className="transition-colors hover:text-[#1c1b18] dark:hover:text-[#edeae3]"
                  >
                    转给项目
                  </button>
                  {onAskReading && (
                    <button
                      type="button"
                      onClick={() => onAskReading(item)}
                      className="transition-colors hover:text-[#1c1b18] dark:hover:text-[#edeae3]"
                    >
                      就这条问 AI
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="my-6 h-px bg-[#1c1b18]/[0.09] dark:bg-[#edeae3]/[0.09]" />

      {/* P4: 其他近期活跃项目动态 */}
      <section data-testid="morning-section-p4" className="mb-7">
        <div className="mb-3.5 flex items-baseline justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-semibold tracking-wide text-[#8a867d] dark:text-[#78746b]">
            <span className="rounded bg-[#f3f1ec] px-1.5 py-0.5 text-[11px] font-semibold text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]">
              P4
            </span>
            其他近期活跃项目动态
          </span>
        </div>
        {p4Items.length > 0 ? (
          <div className="space-y-3">
            {p4Items.map((item) => (
              <div
                key={item.id}
                data-testid="morning-p4-item"
                className="min-w-0 text-[13.2px] leading-[1.65] text-[#56534c] dark:text-[#aea99f]"
              >
                <strong className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">
                  {item.projectCardPath && openKbDoc ? (
                    <button type="button" onClick={() => openKbDoc(item.projectCardPath!)} className="hover:underline">
                      {item.projectName}
                    </button>
                  ) : (
                    item.projectName
                  )}
                  ：
                </strong>
                <span className="break-words">
                  {item.title && !item.summary.includes(item.title)
                    ? `${item.title} — ${item.summary}`
                    : item.summary || item.title}
                </span>
              </div>
            ))}
          </div>
        ) : showLegacyFallback ? (
          <div className="space-y-3">
            {legacySummarySections.slice(0, 4).map((sec) => (
              <div key={sec.heading} className="min-w-0 space-y-1 text-[13px] leading-relaxed text-[#56534c] dark:text-[#aea99f]">
                <div className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">{sec.heading}</div>
                {sec.items.slice(0, 3).map((line, idx) => (
                  <p key={idx} className="m-0 break-words">
                    · {line}
                  </p>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[13px] text-[#8a867d] dark:text-[#78746b]">其余活跃项目近期无额外重大转折。</p>
        )}
      </section>

      <div className="my-6 h-px bg-[#1c1b18]/[0.09] dark:bg-[#edeae3]/[0.09]" />

      {/* P5: 账本、取材缺口与多日未理自动沉底 */}
      <section id="morning-section-p5" data-testid="morning-section-p5">
        <div className="mb-3.5 flex items-baseline justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-semibold tracking-wide text-[#8a867d] dark:text-[#78746b]">
            <span className="rounded bg-[#f3f1ec] px-1.5 py-0.5 text-[11px] font-semibold text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]">
              P5
            </span>
            账本、取材缺口与沉底项
          </span>
        </div>

        {!hasP5 ? (
          <p className="text-[13px] text-[#8a867d] dark:text-[#78746b]">账本无近期告警，取材完整，无沉底项。</p>
        ) : (
          <div className="space-y-3 text-[12.5px] leading-relaxed text-[#8a867d] dark:text-[#78746b]">
            {opsAlerts.length > 0 && (
              <div className="space-y-1">
                <div className="font-semibold text-[#56534c] dark:text-[#aea99f]">续费与运维提醒</div>
                {opsAlerts.map((alert) => (
                  <div key={alert.id} className="break-words">
                    <span
                      className={cn(
                        "mr-1.5 inline-block size-1.5 rounded-full align-middle",
                        alert.severity === "error"
                          ? "bg-[#b5432a] dark:bg-[#e67a63]"
                          : alert.severity === "warn"
                            ? "bg-[#9a6515] dark:bg-[#e2b05a]"
                            : "bg-[#8a867d] dark:bg-[#78746b]",
                      )}
                    />
                    <span className="font-medium text-[#56534c] dark:text-[#aea99f]">{alert.label}：</span>
                    <span>{alert.detail}</span>
                  </div>
                ))}
              </div>
            )}

            {missingSources.length > 0 && (
              <div className="space-y-1">
                <div className="font-semibold text-[#56534c] dark:text-[#aea99f]">取材缺口</div>
                {missingSources.map((src, idx) => {
                  const useFormatted = Boolean(
                    src.nodeId || src.sourceKind === "project_assistant" || src.sourceKind === "remote_node",
                  );
                  const prefixLabel = (src.label || MISSING_SOURCE_KIND_LABELS[src.sourceKind]).trim();
                  const formatted = useFormatted ? formatMorningMissingSource(src) : src.reason;
                  const targetName = (src.machineLabel?.trim() || src.label || "").trim();
                  const bodyText =
                    useFormatted && targetName && prefixLabel === targetName && formatted.startsWith(`${targetName} · `)
                      ? formatted.slice(`${targetName} · `.length)
                      : formatted;
                  return (
                    <div key={`${src.sourceKind}:${src.label}:${idx}`} className="break-words">
                      <span className="font-medium text-[#56534c] dark:text-[#aea99f]">{prefixLabel}：</span>
                      <span>{bodyText}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {shelvedItems.length > 0 && (
              <div className="pt-0.5">
                <button
                  type="button"
                  data-testid="morning-shelved-toggle"
                  aria-expanded={shelvedOpen}
                  onClick={() => setShelvedOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-left font-medium text-[#56534c] underline decoration-[#1c1b18]/20 underline-offset-4 transition-colors hover:text-[#1c1b18] dark:text-[#aea99f] dark:decoration-[#edeae3]/25 dark:hover:text-[#edeae3]"
                >
                  {shelvedOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                  <span>多日未理自动沉底 ({shelvedItems.length})</span>
                </button>
                {shelvedOpen && (
                  <div data-testid="morning-shelved-list" className="mt-2.5 space-y-2.5">
                    {shelvedItems.map((item) => (
                      <MorningShelvedRow
                        key={item.id}
                        reportNodeId={reportNodeId}
                        reportDate={reportDate}
                        item={item}
                        receipt={receipts[item.decisionId]}
                        readOnly={readOnly}
                        onSettled={onSettled}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </aside>
  );
}
