import { useEffect, useState } from "react";
import { Archive, CheckCircle2, ChevronDown, ChevronUp, Info, RotateCcw, Sparkles } from "lucide-react";
import type {
  MorningCompanionDecision,
  MorningCompanionHighlight,
  MorningDecisionReceipt,
  MorningMemoryChange,
  OverviewMorningDecisionItem,
} from "../../../../shared/protocol";
import { Btn, Card, Tag, cn, formatTime } from "../../../ui";
import { MorningDecisionCard } from "./MorningDecisionCard";
import { MorningCardDetails } from "./MorningCardDetails";
import { formatMorningCardDetails } from "./morningCardContent";
import {
  CHANGE_CATEGORY_LABELS,
  CHANGE_KIND_LABELS,
  COMPANION_HIGHLIGHT_SECTION_LABELS,
  MISSING_SOURCE_KIND_LABELS,
  docDisplayName,
  type AdaptedMorningReport,
  type MorningAskContext,
  type SummarySection,
} from "./morningAdapter";

const MORNING_GROUP_COLLAPSE_STORAGE_KEY = "syn-ui:morning-top-groups-v1";
const MORNING_STALE_OPEN_STORAGE_KEY = "syn-ui:morning-stale-open-v1";

function readPersistedGroupMap(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(MORNING_GROUP_COLLAPSE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "boolean") out[k] = v;
      }
      return out;
    }
  } catch (err) {
    console.warn("[MorningFeaturedSection] 读取分组折叠状态失败:", err);
  }
  return {};
}

function persistGroupMap(next: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(MORNING_GROUP_COLLAPSE_STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    console.warn("[MorningFeaturedSection] 保存分组折叠状态失败:", err);
  }
}

function readPersistedStaleOpen(): boolean {
  try {
    return window.localStorage.getItem(MORNING_STALE_OPEN_STORAGE_KEY) === "1";
  } catch (err) {
    console.warn("[MorningFeaturedSection] 读取老库存展开状态失败:", err);
    return false;
  }
}

function persistStaleOpen(open: boolean): void {
  try {
    window.localStorage.setItem(MORNING_STALE_OPEN_STORAGE_KEY, open ? "1" : "0");
  } catch (err) {
    console.warn("[MorningFeaturedSection] 保存老库存展开状态失败:", err);
  }
}

export interface MorningFeaturedSectionProps {
  reportNodeId: string;
  adapted: AdaptedMorningReport;
  receiptsByDecisionId: Record<string, MorningDecisionReceipt>;
  draftsByKey: Record<string, string>;
  onDraftChange: (draftKey: string, value: string) => void;
  onDecisionSettled?: (decisionId: string, receipt: MorningDecisionReceipt, alreadyDecided?: boolean) => void;
  onBeforeJump?: () => void;
  selectedContextKey: string | null;
  onSelectContext: (ctx: MorningAskContext | null) => void;
  onAskContext?: (ctx: MorningAskContext) => void;
  openKbDoc?: (relPath: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
  stripBriefMarkdown: (raw: string) => string;
  chatBusy: boolean;
  focusDecisionRequest?: { decisionId: string; seq: number } | null;
}

export function buildDecisionContext(
  adapted: AdaptedMorningReport,
  decision: MorningCompanionDecision,
  selectedOptionLabel?: string,
): MorningAskContext {
  const parts: string[] = [
    `【晨报精选待拍板】${adapted.date} · ${decision.locator.projectName}`,
    `标题：${decision.title}`,
    `说明：${decision.summary}`,
  ];
  parts.push(formatMorningCardDetails(decision));
  if (decision.options.length > 0) {
    parts.push(
      "可选方案：\n" +
        decision.options
          .map((o) => `- ${o.label}：${o.decisionText}${o.scopeNote ? `（范围：${o.scopeNote}）` : ""}`)
          .join("\n"),
    );
  }
  if (selectedOptionLabel) parts.push(`当前关注选项：${selectedOptionLabel}`);
  return {
    key: `decision:${decision.decisionId}`,
    label: `${decision.locator.projectName} · ${decision.title}`,
    title: `晨报追问 · ${adapted.date} · ${decision.locator.projectName}`,
    relPath: decision.locator.projectCardPath ?? adapted.relPath ?? "总览.md",
    content: parts.join("\n\n"),
  };
}

function buildHighlightContext(adapted: AdaptedMorningReport, hl: MorningCompanionHighlight): MorningAskContext {
  const projectLabel = hl.locator?.projectName ?? COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section];
  const parts: string[] = [
    `【晨报${COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section]}】${adapted.date}`,
    `标题：${hl.title}`,
    `内容：${hl.summary}`,
  ];
  parts.push(formatMorningCardDetails(hl));
  return {
    key: `highlight:${hl.id}`,
    label: hl.title,
    title: `晨报追问 · ${adapted.date} · ${projectLabel}`,
    relPath: hl.locator?.projectCardPath ?? adapted.relPath ?? "总览.md",
    content: parts.join("\n\n"),
  };
}

function buildSectionContext(adapted: AdaptedMorningReport, sec: SummarySection): MorningAskContext {
  return {
    key: `section:${sec.heading}`,
    label: sec.heading,
    title: `晨报追问 · ${adapted.date} · ${sec.heading}`,
    relPath: adapted.relPath ?? "总览.md",
    content: `## ${sec.heading}\n${sec.items.map((item) => `- ${item}`).join("\n")}`,
  };
}

export function MorningSourcesCoverageCard({
  adapted,
  compact = false,
}: {
  adapted: AdaptedMorningReport;
  compact?: boolean;
}) {
  const hasCompanion = adapted.companion !== null;
  if (!hasCompanion && !adapted.relPath) return null;

  return (
    <Card
      data-testid="morning-sources-coverage"
      className={cn("space-y-2.5 rounded-2xl hairline", compact ? "p-3.5" : "p-4")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Info className="size-3.5 text-muted-foreground" aria-hidden />
          <span>来源与覆盖</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {adapted.projectBriefCount > 0 && (
            <Tag className="bg-secondary text-foreground">项目简报 {adapted.projectBriefCount} 份</Tag>
          )}
          {adapted.editorModel && <Tag>{adapted.editorModel}</Tag>}
          {adapted.finalizedAt && <span className="num">定稿于 {formatTime(adapted.finalizedAt)}</span>}
        </div>
      </div>

      {adapted.coverageNote && (
        <p className="text-xs leading-5 text-muted-foreground">{adapted.coverageNote}</p>
      )}

      {adapted.missingSources.length > 0 ? (
        <ul className="space-y-1.5" data-testid="morning-missing-sources-list">
          {adapted.missingSources.map((src, idx) => (
            <li
              key={`${src.sourceKind}:${src.label}:${idx}`}
              className="rounded-xl border border-warn/25 bg-warn/8 px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Tag className="bg-warn/15 text-warn">{MISSING_SOURCE_KIND_LABELS[src.sourceKind]}</Tag>
                <span className="font-medium text-foreground">{src.label}</span>
                {src.coveredUntil && (
                  <span className="num ml-auto text-[11px] text-muted-foreground">
                    读到 {src.coveredUntil}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11.5px] leading-5 text-muted-foreground">{src.reason}</p>
            </li>
          ))}
        </ul>
      ) : hasCompanion ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckCircle2 className="size-3.5 text-ok" aria-hidden />
          <span>已登记来源均已覆盖，无缺稿项。</span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          当前展示 {adapted.relPath} 原稿定稿内容（无结构化伴生索引）。
        </p>
      )}
    </Card>
  );
}

export function MorningFeaturedSection({
  reportNodeId,
  adapted,
  receiptsByDecisionId,
  draftsByKey,
  onDraftChange,
  onDecisionSettled,
  onBeforeJump,
  selectedContextKey,
  onSelectContext,
  onAskContext,
  openKbDoc,
  openThread,
  stripBriefMarkdown,
  chatBusy,
  focusDecisionRequest,
}: MorningFeaturedSectionProps) {
  const [sourceOpen, setSourceOpen] = useState(false);
  const [groupExpandedMap, setGroupExpandedMap] = useState<Record<string, boolean>>(readPersistedGroupMap);
  const [staleOpen, setStaleOpen] = useState<boolean>(readPersistedStaleOpen);

  useEffect(() => {
    const decisionId = focusDecisionRequest?.decisionId;
    if (!decisionId) return;
    const ownerGroup = adapted.topProjectGroups.find((g) =>
      g.decisions.some((d) => d.decisionId === decisionId),
    );
    if (ownerGroup) {
      setGroupExpandedMap((prev) => {
        if (prev[ownerGroup.groupId] !== false) return prev;
        const next = { ...prev, [ownerGroup.groupId]: true };
        persistGroupMap(next);
        return next;
      });
    }
    if (adapted.staleDecisions.some((d) => d.decisionId === decisionId)) {
      setStaleOpen((prev) => {
        if (prev) return prev;
        persistStaleOpen(true);
        return true;
      });
    }
  }, [adapted.staleDecisions, adapted.topProjectGroups, focusDecisionRequest]);

  const toggleContext = (ctx: MorningAskContext) => {
    onSelectContext(selectedContextKey === ctx.key ? null : ctx);
  };

  const toggleGroup = (groupId: string) => {
    setGroupExpandedMap((prev) => {
      const current = prev[groupId] ?? true;
      const next = { ...prev, [groupId]: !current };
      persistGroupMap(next);
      return next;
    });
  };

  const toggleStaleSection = () => {
    setStaleOpen((prev) => {
      const next = !prev;
      persistStaleOpen(next);
      return next;
    });
  };

  const renderDecisionCard = (decision: MorningCompanionDecision) => {
    const ctx = buildDecisionContext(adapted, decision);
    const selected = selectedContextKey === ctx.key;
    const draftKey = `decision:${decision.decisionId}`;
    return (
      <MorningDecisionCard
        key={decision.decisionId}
        reportNodeId={reportNodeId}
        reportDate={adapted.date}
        decision={decision}
        receipt={receiptsByDecisionId[decision.decisionId]}
        selected={selected}
        onSelect={() => toggleContext(ctx)}
        onAskContext={onAskContext ? (optLabel) => onAskContext(buildDecisionContext(adapted, decision, optLabel)) : undefined}
        openKbDoc={openKbDoc}
        openThread={openThread}
        onDecisionSettled={onDecisionSettled}
        stripBriefMarkdown={stripBriefMarkdown}
        chatBusy={chatBusy}
        draftValue={draftsByKey[draftKey] ?? ""}
        onDraftChange={(val) => onDraftChange(draftKey, val)}
        onBeforeJump={onBeforeJump}
      />
    );
  };

  const renderHighlightCard = (hl: MorningCompanionHighlight) => {
    const ctx = buildHighlightContext(adapted, hl);
    const selected = selectedContextKey === ctx.key;
    return (
      <article
        key={hl.id}
        onClick={() => toggleContext(ctx)}
        className={cn(
          "cursor-pointer rounded-xl hairline bg-secondary/40 px-3 py-2.5 transition-colors hover:bg-secondary/65",
          selected && "ring-2 ring-ring/60 bg-secondary/75",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Tag className="bg-card text-foreground">
              {COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section]}
            </Tag>
            {hl.locator?.projectName && <Tag>{hl.locator.projectName}</Tag>}
          </div>
          {onAskContext && (
            <button
              type="button"
              disabled={chatBusy}
              onClick={(ev) => {
                ev.stopPropagation();
                onAskContext(ctx);
              }}
              className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
            >
              问 AI
            </button>
          )}
        </div>
        <div className="mt-1 break-words text-xs font-medium text-foreground">{stripBriefMarkdown(hl.title)}</div>
        <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{stripBriefMarkdown(hl.summary)}</p>
        <MorningCardDetails card={hl} stripBriefMarkdown={stripBriefMarkdown} />
      </article>
    );
  };

  const staleTotal = adapted.staleDecisions.length + adapted.staleHighlights.length;

  return (
    <div className="space-y-3.5">
      {adapted.decisionSourceMode === "companion" && (
        <Card data-testid="morning-companion-featured-card" className="space-y-3 rounded-2xl hairline p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Sparkles className="size-3.5 text-warn" aria-hidden />
              <h3 className="text-xs font-semibold text-foreground">
                今日精选待拍板与项目动态（{adapted.featuredDecisions.length} 项待拍板）
              </h3>
            </div>
            <span className="text-[11px] text-muted-foreground">按项目打包 · 只读定稿</span>
          </div>

          {adapted.featuredDecisions.length === 0 && (
            <div
              data-testid="morning-companion-no-decisions"
              className="flex items-center gap-2 rounded-xl bg-ok/10 px-3.5 py-2.5 text-xs text-ok"
            >
              <CheckCircle2 className="size-4 shrink-0" aria-hidden />
              <span>今日精选无需你拍板的事，优先查看下方成果与变化。</span>
            </div>
          )}

          {adapted.topProjectGroups.length > 0 && (
            <div className="space-y-2.5" data-testid="morning-top-project-groups">
              {adapted.topProjectGroups.map((group) => {
                const isExpanded = groupExpandedMap[group.groupId] ?? true;
                const pendingCount = group.decisions.filter((d) => {
                  const r = receiptsByDecisionId[d.decisionId];
                  return !r || r.status === "revoked" || r.status === "deferred";
                }).length;
                const awaitingFollowUpCount = group.decisions.filter(
                  (d) => receiptsByDecisionId[d.decisionId]?.followUp?.phase === "awaiting_confirmation",
                ).length;
                return (
                  <section
                    key={group.groupId}
                    data-testid="morning-top-project-group"
                    data-group-id={group.groupId}
                    className="min-w-0 rounded-xl hairline bg-card/85"
                  >
                    <button
                      type="button"
                      data-testid="morning-top-project-group-toggle"
                      aria-expanded={isExpanded}
                      onClick={() => toggleGroup(group.groupId)}
                      className="flex w-full min-w-0 items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/50"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">{group.title}</span>
                        {group.decisions.length > 0 && (
                          <Tag
                            className={cn(
                              pendingCount > 0 ? "bg-warn/15 text-warn" : "bg-ok/15 text-ok",
                            )}
                          >
                            {pendingCount > 0 ? `待拍板 ${pendingCount}/${group.decisions.length}` : `已拍板 ${group.decisions.length}`}
                          </Tag>
                        )}
                        {awaitingFollowUpCount > 0 && (
                          <Tag className="bg-warn/20 text-warn">开工前待确认 {awaitingFollowUpCount}</Tag>
                        )}
                        {group.highlights.length > 0 && (
                          <Tag className="bg-secondary text-foreground">重点 {group.highlights.length}</Tag>
                        )}
                      </div>
                      {isExpanded ? (
                        <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      )}
                    </button>
                    {isExpanded && (
                      <div className="space-y-2.5 border-t px-3 py-3">
                        {group.decisions.length > 0 && (
                          <div className="space-y-2.5">
                            {group.decisions.map(renderDecisionCard)}
                          </div>
                        )}
                        {group.highlights.length > 0 && (
                          <div className="space-y-2" data-testid="morning-companion-highlights">
                            {group.decisions.length > 0 && (
                              <div className="text-[11px] font-medium text-muted-foreground">重点成果与变化</div>
                            )}
                            {group.highlights.map(renderHighlightCard)}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {staleTotal > 0 && (
            <section
              data-testid="morning-stale-inventory-section"
              className="min-w-0 rounded-xl border border-dashed border-border bg-secondary/25"
            >
              <button
                type="button"
                data-testid="morning-stale-inventory-toggle"
                aria-expanded={staleOpen}
                onClick={toggleStaleSection}
                className="flex w-full min-w-0 items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-secondary/50"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                  <Archive className="size-3.5 shrink-0" aria-hidden />
                  <span className="font-medium text-foreground">
                    历史/老库存（超过 {adapted.staleThresholdDays} 天未更新）
                  </span>
                  <Tag>{staleTotal} 项</Tag>
                </div>
                {staleOpen ? (
                  <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                )}
              </button>
              {staleOpen && (
                <div className="space-y-2.5 border-t px-3 py-3">
                  {adapted.staleDecisions.map(renderDecisionCard)}
                  {adapted.staleHighlights.map(renderHighlightCard)}
                </div>
              )}
            </section>
          )}
        </Card>
      )}

      {adapted.decisionSourceMode !== "companion" && adapted.companionHighlights.length > 0 && (
        <Card data-testid="morning-companion-highlights" className="space-y-2.5 rounded-2xl hairline p-4">
          <h3 className="text-xs font-semibold text-foreground">今日重点成果与变化</h3>
          <div className="space-y-2">
            {adapted.companionHighlights.map(renderHighlightCard)}
          </div>
        </Card>
      )}

      {adapted.summarySections.length > 0 && (
        <Card data-testid="morning-markdown-sections" className="space-y-3 rounded-2xl hairline p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              晨报原稿正文（{adapted.summarySections.length} 节）
            </h3>
            <div className="flex items-center gap-1.5">
              <Btn size="xs" variant="ghost" data-testid="morning-markdown-toggle" aria-expanded={sourceOpen} onClick={() => setSourceOpen((open) => !open)}>
                {sourceOpen ? <ChevronUp className="size-3" aria-hidden /> : <ChevronDown className="size-3" aria-hidden />}
                {sourceOpen ? "收起原稿" : "展开原稿"}
              </Btn>
              {openKbDoc && adapted.relPath && (
                <Btn size="xs" variant="ghost" onClick={() => openKbDoc(adapted.relPath!)}>
                  打开原稿 ›
                </Btn>
              )}
            </div>
          </div>
          {sourceOpen && (
            <div className="space-y-2.5">
              {adapted.summarySections.map((sec) => {
                const ctx = buildSectionContext(adapted, sec);
                const selected = selectedContextKey === ctx.key;
                return (
                  <section
                    key={sec.heading}
                    data-testid="morning-markdown-section-card"
                    onClick={() => toggleContext(ctx)}
                    className={cn(
                      "cursor-pointer rounded-xl hairline bg-secondary/35 px-3 py-2.5 transition-colors hover:bg-secondary/60",
                      selected && "ring-2 ring-ring/60 bg-secondary/75",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-foreground">{sec.heading}</h4>
                      {onAskContext && (
                        <button
                          type="button"
                          disabled={chatBusy}
                          data-testid="morning-section-ask-ai"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            onAskContext(ctx);
                          }}
                          className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                        >
                          问 AI
                        </button>
                      )}
                    </div>
                    <ul className="mt-1.5 space-y-1">
                      {sec.items.map((item, idx) => (
                        <li key={idx} className="text-xs leading-5 text-foreground/90">
                          • {stripBriefMarkdown(item)}
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </Card>
      )}

      <MorningSourcesCoverageCard adapted={adapted} compact />
    </div>
  );
}

export interface MorningLegacyDecisionsCardProps {
  visibleDecisions: readonly OverviewMorningDecisionItem[];
  inlineDecisionId: string;
  decisionDraft: string;
  busy: boolean;
  openKbDoc?: (relPath: string) => void;
  stripBriefMarkdown: (raw: string) => string;
  onStartInline: (decisionId: string) => void;
  onChangeDraft: (value: string) => void;
  onCancelInline: () => void;
  onSubmitDecision: (item: OverviewMorningDecisionItem, draft: string) => Promise<void> | void;
}

export function MorningLegacyDecisionsCard({
  visibleDecisions,
  inlineDecisionId,
  decisionDraft,
  busy,
  openKbDoc,
  stripBriefMarkdown,
  onStartInline,
  onChangeDraft,
  onCancelInline,
  onSubmitDecision,
}: MorningLegacyDecisionsCardProps) {
  return (
    <Card className="space-y-3 rounded-2xl hairline p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">紧急待拍板速览（{visibleDecisions.length}）</h3>
        {openKbDoc && (
          <Btn size="xs" variant="ghost" onClick={() => openKbDoc("总览.md")}>
            查看 总览.md ›
          </Btn>
        )}
      </div>
      {visibleDecisions.length === 0 ? (
        <div className="flex items-center gap-2 rounded-xl bg-ok/10 px-3.5 py-2.5 text-xs text-ok">
          <CheckCircle2 className="size-4 shrink-0" aria-hidden />
          <span>今天没有卡住等你拍板的事。</span>
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleDecisions.map((item) => {
            const isInline = inlineDecisionId === item.decisionId;
            return (
              <article
                key={item.decisionId}
                data-testid="morning-overview-decision-card"
                className="rounded-xl hairline bg-secondary/40 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Tag className="border border-warn/30 bg-warn/12 text-warn">{item.projectName}</Tag>
                    <span className="text-[11px] text-muted-foreground">
                      写入 {item.projectCardPath || "总览.md 该项目下"}
                    </span>
                  </div>
                  {!isInline && (
                    <Btn size="xs" variant="outline" disabled={busy} onClick={() => onStartInline(item.decisionId)}>
                      直接拍板
                    </Btn>
                  )}
                </div>
                <p
                  title={stripBriefMarkdown(item.text)}
                  className="mt-2 text-[12.5px] font-medium leading-snug text-foreground"
                >
                  {stripBriefMarkdown(item.text)}
                </p>
                {isInline && (
                  <form
                    className="mt-2.5 flex flex-wrap items-center gap-2"
                    onSubmit={(ev) => {
                      ev.preventDefault();
                      void onSubmitDecision(item, decisionDraft);
                    }}
                  >
                    <input
                      autoFocus
                      aria-label="你的决定"
                      value={decisionDraft}
                      disabled={busy}
                      placeholder="写下你的决定"
                      onChange={(ev) => onChangeDraft(ev.target.value)}
                      className="min-w-0 flex-1 rounded-md hairline bg-background px-2.5 py-1 text-xs text-foreground outline-none focus:border-ring"
                    />
                    <Btn type="submit" size="xs" variant="solid" loading={busy} disabled={!decisionDraft.trim()}>
                      记下决定
                    </Btn>
                    <Btn size="xs" disabled={busy} onClick={onCancelInline}>
                      取消
                    </Btn>
                  </form>
                )}
              </article>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function MorningChangeRow({
  change,
  reverted,
  busy,
  onUndo,
  onOpenDoc,
  displaySummary,
}: {
  change: MorningMemoryChange;
  reverted: boolean;
  busy: boolean;
  onUndo: (change: MorningMemoryChange) => void;
  onOpenDoc?: (relPath: string) => void;
  displaySummary: string;
}) {
  const hasDiff = change.beforeLines.length > 0 || change.afterLines.length > 0;
  return (
    <article
      data-testid="morning-briefing-change-row"
      className={cn(
        "rounded-xl hairline bg-card px-3.5 py-2.5 transition-colors hover:bg-secondary/45",
        reverted && "opacity-60",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Tag className="bg-secondary text-foreground">{CHANGE_CATEGORY_LABELS[change.category]}</Tag>
        {onOpenDoc ? (
          <button
            type="button"
            onClick={() => onOpenDoc(change.relPath)}
            className="text-xs font-medium text-foreground hover:underline"
            title={`在知识库打开 ${change.relPath}`}
          >
            {docDisplayName(change.relPath)}
          </button>
        ) : (
          <span className="text-xs font-medium text-foreground">{docDisplayName(change.relPath)}</span>
        )}
        {change.section && <span className="text-[11px] text-muted-foreground">· {change.section}</span>}
        <Tag
          className={cn(
            reverted
              ? "text-muted-foreground"
              : change.kind === "added"
                ? "bg-ok/12 text-ok"
                : change.kind === "removed"
                  ? "bg-destructive/12 text-destructive"
                  : "bg-secondary text-muted-foreground",
          )}
        >
          {reverted ? "已撤销" : CHANGE_KIND_LABELS[change.kind]}
        </Tag>
        <span className="ml-auto flex items-center gap-1.5">
          {change.canUndo && !reverted ? (
            <Btn
              size="xs"
              variant="outline"
              data-testid="morning-briefing-change-undo"
              disabled={busy}
              onClick={() => onUndo(change)}
            >
              <RotateCcw className="size-3" aria-hidden />
              撤销
            </Btn>
          ) : !reverted && change.undoBlockedReason ? (
            <span className="text-[11px] text-muted-foreground">{change.undoBlockedReason}</span>
          ) : null}
        </span>
      </div>
      <p
        title={displaySummary}
        className={cn("mt-1.5 line-clamp-3 text-xs leading-5 text-foreground/90", reverted && "line-through")}
      >
        {displaySummary}
      </p>
      {hasDiff && (
        <details className="mt-2 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">查看变更细节</summary>
          <div className="mt-1.5 space-y-1">
            {change.beforeLines.length > 0 && (
              <pre className="whitespace-pre-wrap break-words rounded-md border-l-2 border-destructive/50 bg-destructive/10 px-2 py-1 font-mono text-[11px] text-foreground/85">
                {change.beforeLines.map((l) => `− ${l}`).join("\n")}
              </pre>
            )}
            {change.afterLines.length > 0 && (
              <pre className="whitespace-pre-wrap break-words rounded-md border-l-2 border-ok/50 bg-ok/10 px-2 py-1 font-mono text-[11px] text-foreground/90">
                {change.afterLines.map((l) => `+ ${l}`).join("\n")}
              </pre>
            )}
          </div>
        </details>
      )}
    </article>
  );
}


