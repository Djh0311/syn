import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Check, ExternalLink, FolderKanban, Loader2, RefreshCw, Users, X } from "lucide-react";
import { toast } from "sonner";
import type { BotRecord } from "../../../shared/protocol";
import {
  approveExpertProposal,
  getBotExpertsOverview,
  rejectExpertProposal,
  type ExpertProposalView,
} from "../../store/expertClient";
import { buildSideChatDraftKey } from "../../store/sideChatClient";
import { errorLabel, type NodeView } from "../../store/workbenchStore";
import { AlertBanner, Btn, EmptyState, Tag, cn } from "../../ui";
import { BotMemoryDrawer } from "./BotMemoryDrawer";
import { filterExpertsForParent, filterProposalsForParent, readBindingEpoch } from "./expertHelpers";

export interface ExpertsPanelProps {
  active: boolean;
  nodeId?: string;
  node?: NodeView;
  parentBot?: BotRecord;
  projectName?: string;
  fallbackExperts?: readonly BotRecord[];
  refreshSignal?: string | number | null;
  onOpenThread: (nodeId: string, threadId: string) => void;
}

const STATUS_BADGE: Record<BotRecord["status"], { label: string; className: string }> = {
  idle: { label: "待命", className: "border-border/80 bg-secondary/80 text-foreground/85" },
  running: { label: "运行中", className: "border-ok/60 bg-ok/15 text-ok font-medium" },
  maintaining: { label: "换窗维护", className: "border-warn/60 bg-warn/15 text-warn font-medium" },
  error: { label: "异常", className: "border-destructive/65 bg-destructive/15 text-destructive font-medium" },
};

function isAbortError(cause: unknown): boolean {
  return Boolean(
    cause &&
      typeof cause === "object" &&
      ("name" in cause && (cause as { name?: unknown }).name === "AbortError"),
  );
}

export function ExpertsPanel({
  active,
  nodeId,
  node,
  parentBot,
  projectName,
  fallbackExperts = [],
  refreshSignal,
  onOpenThread,
}: ExpertsPanelProps) {
  const botBindingEpoch = readBindingEpoch(parentBot);
  const scopeKey = buildSideChatDraftKey({
    nodeId,
    projectId: parentBot?.projectId ?? null,
    botId: parentBot?.botId,
    bindingEpoch: botBindingEpoch,
  });

  const filteredFallback = useMemo(
    () => filterExpertsForParent(fallbackExperts, parentBot),
    [fallbackExperts, parentBot],
  );
  const fallbackSignature = useMemo(
    () =>
      filteredFallback
        .map(
          (e) =>
            `${e.botId}:${e.projectId ?? ""}:${readBindingEpoch(e) ?? ""}:${e.status}:${e.activeThreadId ?? ""}:${e.updatedAt}`,
        )
        .join("|"),
    [filteredFallback],
  );
  const hasLiveSnapshot = Boolean(node?.status === "online" && node?.snapshot);

  const [fetchedExperts, setFetchedExperts] = useState<BotRecord[] | null>(null);
  const [fetchedFallbackSig, setFetchedFallbackSig] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ExpertProposalView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [actingId, setActingId] = useState<string | null>(null);
  const [memoryTarget, setMemoryTarget] = useState<BotRecord | null>(null);

  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const fallbackSigRef = useRef(fallbackSignature);
  fallbackSigRef.current = fallbackSignature;

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    loadSeqRef.current += 1;
    setFetchedExperts(null);
    setFetchedFallbackSig(null);
    setProposals([]);
    setError("");
    setActingId(null);
    setMemoryTarget(null);
    setLoading(false);
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!nodeId || !parentBot?.botId || node?.status !== "online") return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const capturedScope = scopeKey;
    const capturedParent = parentBot;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await getBotExpertsOverview(nodeId, capturedParent.botId, controller.signal);
      if (activeScopeRef.current !== capturedScope || loadSeqRef.current !== seq) return;
      const scopedExperts = filterExpertsForParent(res.experts, capturedParent);
      const scopedProposals = filterProposalsForParent(res.proposals, capturedParent);
      setFetchedExperts(scopedExperts);
      setFetchedFallbackSig(fallbackSigRef.current);
      setProposals(scopedProposals);
    } catch (cause) {
      if (controller.signal.aborted || isAbortError(cause)) return;
      if (activeScopeRef.current !== capturedScope || loadSeqRef.current !== seq) return;
      setError(errorLabel(cause));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (activeScopeRef.current === capturedScope && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [nodeId, parentBot, node?.status, scopeKey]);

  const overviewTrigger = [
    scopeKey,
    fallbackSignature,
    parentBot?.updatedAt ?? "",
    refreshSignal ?? "",
  ].join("::");

  useEffect(() => {
    if (active && nodeId && parentBot?.botId && node?.status === "online") {
      void loadOverview();
    }
  }, [active, nodeId, parentBot?.botId, node?.status, overviewTrigger, loadOverview]);

  // Never cling to a stale non-empty fetched `experts` array when live snapshot changes (add/delete/rebind).
  const liveExperts = useMemo(() => {
    if (!parentBot) return [];
    const liveById = new Map(filteredFallback.map((b) => [b.botId, b]));
    const snapshotChangedSinceFetch =
      hasLiveSnapshot && fetchedFallbackSig !== null && fetchedFallbackSig !== fallbackSignature;

    if (hasLiveSnapshot && (fetchedExperts === null || snapshotChangedSinceFetch)) {
      return filteredFallback;
    }
    if (fetchedExperts !== null) {
      const filteredFetched = filterExpertsForParent(fetchedExperts, parentBot);
      if (!hasLiveSnapshot) {
        return filteredFetched.map((exp) => {
          const live = liveById.get(exp.botId);
          return live
            ? { ...exp, status: live.status, activeThreadId: live.activeThreadId, lastError: live.lastError }
            : exp;
        });
      }
      // Snapshot matches the fetch point: merge latest status fields without resurrecting deleted experts.
      return filteredFetched.map((exp) => {
        const live = liveById.get(exp.botId);
        return live
          ? { ...exp, status: live.status, activeThreadId: live.activeThreadId, lastError: live.lastError }
          : exp;
      });
    }
    return filteredFallback;
  }, [parentBot, filteredFallback, hasLiveSnapshot, fetchedExperts, fetchedFallbackSig, fallbackSignature]);

  const pendingProposals = useMemo(
    () => (parentBot ? filterProposalsForParent(proposals, parentBot).filter((p) => p.status === "pending") : []),
    [proposals, parentBot],
  );
  const approvedProposalByBotId = useMemo(() => {
    const map = new Map<string, ExpertProposalView>();
    if (!parentBot) return map;
    for (const p of filterProposalsForParent(proposals, parentBot)) {
      if (p.status === "approved" && p.createdBotId) map.set(p.createdBotId, p);
    }
    return map;
  }, [proposals, parentBot]);

  async function handleApprove(proposal: ExpertProposalView) {
    if (!nodeId || !parentBot || actingId) return;
    const capturedScope = scopeKey;
    setActingId(proposal.proposalId);
    setError("");
    try {
      const res = await approveExpertProposal(nodeId, parentBot.botId, proposal.proposalId);
      if (activeScopeRef.current !== capturedScope) return;
      toast.success(`已创建常驻专家「${res.bot.name}」`);
      await loadOverview();
    } catch (cause) {
      if (activeScopeRef.current === capturedScope) setError(errorLabel(cause));
    } finally {
      if (activeScopeRef.current === capturedScope) setActingId(null);
    }
  }

  async function handleReject(proposal: ExpertProposalView) {
    if (!nodeId || !parentBot || actingId) return;
    const capturedScope = scopeKey;
    setActingId(proposal.proposalId);
    setError("");
    try {
      await rejectExpertProposal(nodeId, parentBot.botId, proposal.proposalId);
      if (activeScopeRef.current !== capturedScope) return;
      toast("已拒绝该新建专家提议（零副作用）");
      await loadOverview();
    } catch (cause) {
      if (activeScopeRef.current === capturedScope) setError(errorLabel(cause));
    } finally {
      if (activeScopeRef.current === capturedScope) setActingId(null);
    }
  }

  if (!nodeId || !parentBot) {
    return (
      <div data-testid="experts-panel" className="flex min-h-0 flex-1 flex-col p-4">
        <EmptyState
          icon={<Users className="size-7 opacity-60" />}
          title="未选中项目主助手"
          hint="打开任意项目助手对话后，可在此查看该助手名下的常驻专家与待确认提议。临时一次性子代理请从上方展开行的「子代理」查看。"
        />
      </div>
    );
  }

  const snapshotProjectName = parentBot.projectId
    ? node?.snapshot?.projects.find((p) => p.projectId === parentBot.projectId)?.name
    : undefined;
  const effectiveProjectName =
    projectName?.trim() ||
    snapshotProjectName?.trim() ||
    (parentBot.projectId ? parentBot.projectId : "全局 / 总控");
  const online = node?.status === "online";

  return (
    <div data-testid="experts-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 space-y-1 border-b border-border/70 bg-secondary/20 px-3 py-2 text-[11.5px]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              data-testid="experts-target-project"
              title={`所属项目：${effectiveProjectName}`}
              className="inline-flex max-w-[56%] shrink items-center gap-1 rounded-md border border-border/80 bg-background/90 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
            >
              <FolderKanban size={11} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{effectiveProjectName}</span>
            </span>
            <span className="shrink-0 text-muted-foreground/70" aria-hidden="true">·</span>
            <span
              data-testid="experts-target-bot"
              className="min-w-0 flex-1 truncate font-medium text-foreground"
              title={`主助手：${parentBot.name}`}
            >
              {parentBot.name}
            </span>
          </div>
          <Btn
            size="xs"
            variant="ghost"
            aria-label="刷新专家列表"
            title="刷新常驻专家与提议"
            disabled={loading || !online}
            onClick={() => void loadOverview()}
            className="size-6 shrink-0 justify-center px-0"
          >
            <RefreshCw size={12} className={cn(loading && "animate-spin")} />
          </Btn>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
          <span>常驻专家 {liveExperts.length} 位 · 与一次性子代理独立隔离</span>
          {!online && (
            <span className="rounded border border-destructive/50 bg-destructive/12 px-1 py-0 text-[10px] font-medium text-destructive">
              节点离线
            </span>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
        {error && (
          <AlertBanner
            data-testid="experts-error-banner"
            variant="error"
            compact
            action={
              online ? (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="experts-retry-btn"
                  disabled={loading}
                  onClick={() => void loadOverview()}
                  className="shrink-0 border-destructive/50 text-destructive hover:bg-destructive/10"
                >
                  重试
                </Btn>
              ) : undefined
            }
          >
            {error}
          </AlertBanner>
        )}

        {pendingProposals.length > 0 && (
          <section data-testid="expert-proposals-section" className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-foreground">
              <span>待你确认的新建专家提议</span>
              <Tag className="border border-warn/55 bg-warn/15 font-medium text-warn">{pendingProposals.length}</Tag>
            </div>
            {pendingProposals.map((proposal) => {
              const busy = actingId === proposal.proposalId;
              return (
                <article
                  key={proposal.proposalId}
                  data-testid={`expert-proposal-card-${proposal.proposalId}`}
                  className="space-y-2 rounded-xl border border-warn/50 bg-warn/8 p-3 dark:bg-warn/12"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-medium text-foreground">{proposal.name}</div>
                      <div className="truncate text-[11px] text-muted-foreground">{proposal.role}</div>
                    </div>
                    <Tag className="max-w-full shrink-0 truncate font-mono text-[10px] text-foreground/85">
                      {proposal.modelId && proposal.modelId !== proposal.entryId
                        ? `${proposal.entryId} · ${proposal.modelId}`
                        : proposal.entryId}
                    </Tag>
                  </div>
                  <div className="space-y-1 text-[11.5px] leading-relaxed text-foreground/90">
                    <p><span className="text-muted-foreground">职责：</span>{proposal.responsibilities}</p>
                    <p><span className="text-muted-foreground">反复出现依据：</span>{proposal.rationale}</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                    <Btn
                      size="xs"
                      variant="outline"
                      data-testid={`expert-proposal-reject-${proposal.proposalId}`}
                      disabled={Boolean(actingId) || !online}
                      onClick={() => void handleReject(proposal)}
                    >
                      <X size={12} />
                      拒绝
                    </Btn>
                    <Btn
                      size="xs"
                      variant="solid"
                      data-testid={`expert-proposal-approve-${proposal.proposalId}`}
                      loading={busy}
                      disabled={(Boolean(actingId) && !busy) || !online}
                      onClick={() => void handleApprove(proposal)}
                    >
                      <Check size={12} />
                      同意创建
                    </Btn>
                  </div>
                </article>
              );
            })}
          </section>
        )}

        <section data-testid="expert-list-section" className="space-y-2">
          {loading && liveExperts.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>正在读取常驻专家…</span>
            </div>
          ) : liveExperts.length === 0 ? (
            <EmptyState
              icon={<Users className="size-6 opacity-55" />}
              title="暂无常驻专家"
              hint="当某类专项在项目中反复出现时，项目助手会在此提交新建专家轻卡，经你点头后创建；每位专家自带独立 8 KiB 记忆本与自主分工能力。"
            />
          ) : (
            <ul className="space-y-2">
              {liveExperts.map((expert) => {
                const badge = STATUS_BADGE[expert.status] ?? STATUS_BADGE.idle;
                const activeThreadId = expert.activeThreadId;
                const metaProposal = approvedProposalByBotId.get(expert.botId);
                const modelBadge =
                  expert.modelId && expert.modelId !== expert.entryId
                    ? `${expert.entryId} · ${expert.modelId}`
                    : expert.entryId;
                return (
                  <li
                    key={expert.botId}
                    data-testid={`expert-card-${expert.botId}`}
                    className="space-y-2 rounded-xl bg-background/85 p-3 ring-1 ring-border/80 dark:bg-card/85"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium text-foreground" title={expert.name}>
                          {expert.name}
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-muted-foreground" title={modelBadge}>
                          {modelBadge}
                        </div>
                      </div>
                      <Tag className={cn("shrink-0 border", badge.className)}>
                        {badge.label}
                      </Tag>
                    </div>
                    {metaProposal && (
                      <div className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
                        <div className="truncate text-foreground/85" title={metaProposal.role}>
                          {metaProposal.role}
                        </div>
                        <p className="line-clamp-2" title={metaProposal.responsibilities}>
                          {metaProposal.responsibilities}
                        </p>
                      </div>
                    )}
                    {expert.lastError && (
                      <p className="line-clamp-2 text-[11px] font-medium text-destructive">{expert.lastError}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <Btn
                        size="xs"
                        variant="outline"
                        data-testid={`expert-memory-btn-${expert.botId}`}
                        onClick={() => setMemoryTarget(expert)}
                      >
                        <BookOpen size={11} />
                        记忆本
                      </Btn>
                      <Btn
                        size="xs"
                        variant="ghost"
                        data-testid={`expert-open-thread-btn-${expert.botId}`}
                        disabled={!activeThreadId}
                        title={activeThreadId ? "打开该专家当前活动会话" : "尚未产生对话记录"}
                        onClick={() => {
                          if (activeThreadId) onOpenThread(nodeId, activeThreadId);
                        }}
                      >
                        <ExternalLink size={11} />
                        {activeThreadId ? "查看会话" : "待接单"}
                      </Btn>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {memoryTarget && (
        <BotMemoryDrawer
          open={Boolean(memoryTarget)}
          onClose={() => setMemoryTarget(null)}
          nodeId={nodeId}
          botId={memoryTarget.botId}
          botName={memoryTarget.name}
        />
      )}
    </div>
  );
}
