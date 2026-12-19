import { useCallback, useEffect, useRef, useState } from "react";
import { BookUser, ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import type { StartupContextPayload, ThreadContextState } from "../../../shared/protocol";
import { DEFAULT_OPENING_DOCS } from "../../../shared/openingDocsDefaults";
import { AnchoredPopover, Btn, cn } from "../../ui";
import {
  errorLabel,
  getThreadContextState,
  loadMemoryState,
  setThreadContextEnabled,
  useNodeRead,
  useWorkbench,
} from "../../store/workbenchStore";

export interface OpeningDocToggleItem {
  enabled: boolean;
  applied?: boolean;
  attempted?: boolean;
  available?: boolean;
}

export interface OpeningDocsPopoverProps {
  ctx: StartupContextPayload;
  whoami: OpeningDocToggleItem;
  agentsMd: OpeningDocToggleItem;
  firstTurnSent?: boolean;
  locked?: boolean;
  busy?: boolean;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  compact?: boolean;
  onToggleWhoami?: (next: boolean) => Promise<void> | void;
  onToggleAgentsMd?: (next: boolean) => Promise<void> | void;
  onSetAll?: (enabled: boolean) => Promise<void> | void;
}

function docStatusLabel(item: OpeningDocToggleItem, available: boolean, readOnly: boolean): {
  text: string;
  tone: "ok" | "muted" | "warn";
} {
  if (item.applied) return { text: "已带入", tone: "ok" };
  if (item.attempted) return { text: "发送中 / 送达待确认（暂不可改）", tone: "warn" };
  if (!available) return { text: "未配置/暂无正本", tone: "warn" };
  if (readOnly) return { text: "未带入", tone: "muted" };
  return item.enabled ? { text: "将带入", tone: "ok" } : { text: "已关闭", tone: "muted" };
}

export function OpeningDocsPopover({
  ctx,
  whoami,
  agentsMd,
  firstTurnSent = false,
  locked = false,
  busy = false,
  placement = "top",
  align = "end",
  compact = false,
  onToggleWhoami,
  onToggleAgentsMd,
  onSetAll,
}: OpeningDocsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<"whoami" | "agentsMd" | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const readOnly = Boolean(locked || firstTurnSent);
  const whoamiAvailable = whoami.available ?? ctx.available ?? Boolean(ctx.content.trim());
  const agentsAvailable = agentsMd.available ?? ctx.agentsMd?.available ?? false;
  const whoamiApplied = Boolean(whoami.applied);
  const whoamiAttempted = Boolean(whoami.attempted && !whoamiApplied);
  const agentsApplied = Boolean(agentsMd.applied);
  const agentsAttempted = Boolean(agentsMd.attempted && !agentsApplied);
  const anyAttempted = whoamiAttempted || agentsAttempted;
  const whoamiChecked = whoamiApplied || whoamiAttempted ? true : whoami.enabled;
  const agentsChecked = agentsApplied || agentsAttempted ? true : agentsMd.enabled;

  const whoamiStatus = docStatusLabel(whoami, whoamiAvailable, readOnly);
  const agentsStatus = docStatusLabel(agentsMd, agentsAvailable, readOnly);

  const anyActive =
    whoamiApplied ||
    whoamiAttempted ||
    agentsApplied ||
    agentsAttempted ||
    (!readOnly && ((whoami.enabled && whoamiAvailable) || (agentsMd.enabled && agentsAvailable)));

  const canToggleWhoami = !busy && !readOnly && !whoamiApplied && !whoamiAttempted && Boolean(onToggleWhoami);
  const canToggleAgents = !busy && !readOnly && !agentsApplied && !agentsAttempted && Boolean(onToggleAgentsMd);
  const canSetAll = !busy && !readOnly && !anyAttempted && Boolean(onSetAll || (onToggleWhoami && onToggleAgentsMd));

  const summaryTitle = `开场白 · 我是谁：${whoamiStatus.text} · AGENTS.md：${agentsStatus.text}`;

  const renderStatusPill = (status: { text: string; tone: "ok" | "muted" | "warn" }) => (
    <span
      className={cn(
        "shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none",
        status.tone === "ok"
          ? "bg-ok/15 text-ok"
          : status.tone === "warn"
            ? "bg-warn/15 text-warn"
            : "bg-accent text-muted-foreground",
      )}
    >
      {status.text}
    </span>
  );

  return (
    <span className="relative inline-flex shrink-0 items-center">
      <button
        ref={buttonRef}
        type="button"
        data-testid="opening-docs-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={summaryTitle}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex items-center gap-1 rounded-lg text-[11px] transition-colors hover:bg-accent",
          compact ? "h-6 px-1.5" : "h-7 px-1.5",
          anyActive ? "text-foreground/85" : "text-muted-foreground",
        )}
      >
        <BookUser
          size={13}
          className={
            anyAttempted && !whoamiApplied && !agentsApplied
              ? "text-warn"
              : anyActive
                ? "text-ok"
                : "text-muted-foreground/60"
          }
        />
        <span className="whitespace-nowrap">开场白</span>
        <ChevronDown size={11} className="opacity-60" aria-hidden="true" />
      </button>

      <AnchoredPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={buttonRef}
        placement={placement}
        align={align}
        gap={8}
        topSafeInset={40}
        role="dialog"
        ariaLabel="开场白"
        className="w-[22rem] space-y-2.5 rounded-xl border bg-card p-3 text-xs shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <strong className="text-[12px] font-medium text-foreground">开场白</strong>
          <span className="text-[10.5px] text-muted-foreground">
            {anyAttempted ? "首轮送达待确认" : readOnly ? "首轮带入状态" : "首轮按需带入"}
          </span>
        </div>

        <div className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/50 p-1">
          <button
            type="button"
            data-testid="opening-docs-enable-all"
            disabled={!canSetAll}
            onClick={() => void (onSetAll ? onSetAll(true) : Promise.all([onToggleWhoami?.(true), onToggleAgentsMd?.(true)]))}
            className="flex-1 rounded-md px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            全开
          </button>
          <button
            type="button"
            data-testid="opening-docs-disable-all"
            disabled={!canSetAll}
            onClick={() => void (onSetAll ? onSetAll(false) : Promise.all([onToggleWhoami?.(false), onToggleAgentsMd?.(false)]))}
            className="flex-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            全关
          </button>
        </div>

        <div className="space-y-1.5">
          {/* Row 1: 我是谁 */}
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/50 px-2.5 py-1.5">
            <button
              type="button"
              data-testid="opening-preview-whoami"
              aria-expanded={previewDoc === "whoami"}
              onClick={() => setPreviewDoc((cur) => (cur === "whoami" ? null : "whoami"))}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-foreground"
              title="点击展开/收起「我是谁」正文预览"
            >
              {previewDoc === "whoami" ? (
                <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight size={12} className="shrink-0 text-muted-foreground" />
              )}
              <span className="truncate font-medium text-foreground">我是谁</span>
              {renderStatusPill(whoamiStatus)}
            </button>
            <button
              type="button"
              role="switch"
              data-testid="opening-switch-whoami"
              aria-checked={whoamiChecked}
              aria-label={whoamiChecked ? "关闭「我是谁」开场白" : "开启「我是谁」开场白"}
              title={
                whoamiApplied
                  ? "已在首轮带入，不可撤回"
                  : whoamiAttempted
                    ? "发送中 / 送达待确认（暂不可改）"
                    : readOnly
                      ? "首轮已发出，无法修改"
                      : whoamiChecked
                        ? "关闭本轮带入「我是谁」"
                        : "开启本轮带入「我是谁」"
              }
              disabled={!canToggleWhoami}
              onClick={() => void onToggleWhoami?.(!whoami.enabled)}
              className={cn(
                "flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                whoamiAttempted
                  ? "justify-end bg-warn/80"
                  : whoamiChecked
                    ? "justify-end bg-ok/80"
                    : "justify-start bg-accent",
              )}
            >
              <span className="size-3 rounded-full bg-background shadow-xs" />
            </button>
          </div>

          {/* Row 2: AGENTS.md */}
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/50 px-2.5 py-1.5">
            <button
              type="button"
              data-testid="opening-preview-agents"
              aria-expanded={previewDoc === "agentsMd"}
              onClick={() => setPreviewDoc((cur) => (cur === "agentsMd" ? null : "agentsMd"))}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-foreground"
              title="点击展开/收起「AGENTS.md」协作约定预览"
            >
              {previewDoc === "agentsMd" ? (
                <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight size={12} className="shrink-0 text-muted-foreground" />
              )}
              <span className="truncate font-medium text-foreground">AGENTS.md</span>
              {renderStatusPill(agentsStatus)}
            </button>
            <button
              type="button"
              role="switch"
              data-testid="opening-switch-agents"
              aria-checked={agentsChecked}
              aria-label={agentsChecked ? "关闭「AGENTS.md」开场白" : "开启「AGENTS.md」开场白"}
              title={
                agentsApplied
                  ? "已在首轮带入，不可撤回"
                  : agentsAttempted
                    ? "发送中 / 送达待确认（暂不可改）"
                    : readOnly
                      ? "首轮已发出，无法修改"
                      : agentsChecked
                        ? "关闭本轮带入「AGENTS.md」"
                        : "开启本轮带入「AGENTS.md」"
              }
              disabled={!canToggleAgents}
              onClick={() => void onToggleAgentsMd?.(!agentsMd.enabled)}
              className={cn(
                "flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                agentsAttempted
                  ? "justify-end bg-warn/80"
                  : agentsChecked
                    ? "justify-end bg-ok/80"
                    : "justify-start bg-accent",
              )}
            >
              <span className="size-3 rounded-full bg-background shadow-xs" />
            </button>
          </div>
        </div>

        {previewDoc === "whoami" && (
          <div className="space-y-1 rounded-lg border bg-background/60 p-2.5">
            <div className="font-medium text-foreground">
              我是谁.md · 精简版{whoamiAvailable ? `（${ctx.charCount}字）` : ""}
            </div>
            {whoamiAvailable ? (
              <div className="max-h-44 overflow-auto whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
                {ctx.content}
                {ctx.verificationHint ? `\n\n${ctx.verificationHint}` : ""}
              </div>
            ) : (
              <p className="text-[11px] text-warn">未配置/暂无正本</p>
            )}
          </div>
        )}

        {previewDoc === "agentsMd" && (
          <div className="space-y-1 rounded-lg border bg-background/60 p-2.5">
            <div className="font-medium text-foreground">
              {ctx.agentsMd?.docPath || "AGENTS.md"} · 协作约定
              {agentsAvailable && ctx.agentsMd ? `（${ctx.agentsMd.charCount}字）` : ""}
            </div>
            {agentsAvailable && ctx.agentsMd?.content ? (
              <div className="max-h-44 overflow-auto whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
                {ctx.agentsMd.content}
              </div>
            ) : (
              <p className="text-[11px] text-warn">未配置/暂无正本</p>
            )}
          </div>
        )}

        <p className="text-[11px] text-muted-foreground">
          {anyAttempted
            ? "首轮开场白发送中或送达待确认，当前暂不可修改。"
            : readOnly
              ? "首轮已发出，以上如实显示本对话的实际带入状态。"
              : "仅在新对话的第一轮按需带入一次，后续消息不会重复发送。"}
        </p>
      </AnchoredPopover>
    </span>
  );
}

export function ThreadOpeningDocs({
  nodeId,
  threadId,
  threadStatus,
  threadUpdatedAt,
  locked,
  placement = "top",
  align = "end",
  compact = false,
}: {
  locked: boolean;
  nodeId: string;
  threadId: string;
  threadStatus?: string;
  threadUpdatedAt?: string;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  compact?: boolean;
}) {
  const scopeKey = nodeId && threadId ? `${nodeId}:${threadId}` : "";
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const seqRef = useRef(0);
  const [refresh, bump] = useState(0);
  const [busy, setBusy] = useState(false);
  const [override, setOverride] = useState<{
    key: string;
    state: ThreadContextState;
    seq: number;
  } | null>(null);

  useEffect(() => {
    setOverride(null);
    setBusy(false);
  }, [scopeKey]);

  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const storeThreadSignal = useWorkbench((s) => {
    const t = s.nodes[nodeId]?.snapshot?.threads.find((row) => row.threadId === threadId);
    return t ? `${t.status}|${t.updatedAt ?? ""}` : "";
  });
  const threadSignal = `${threadStatus ?? ""}|${threadUpdatedAt ?? ""}|${storeThreadSignal}`;
  const version = memoryVersion + refresh;
  const context = useNodeRead(
    scopeKey,
    version,
    useCallback(
      async (signal: AbortSignal) => {
        const fetchSeq = ++seqRef.current;
        const [memory, state] = await Promise.all([
          loadMemoryState(nodeId, signal),
          getThreadContextState(nodeId, threadId, signal),
        ]);
        return { ctx: memory.startupContext, state, fetchSeq };
      },
      [nodeId, threadId, threadSignal, locked],
    ),
  );

  if (context?.error) {
    return (
      <Btn size="xs" title={"开场白状态没读出来：" + context.error} onClick={() => bump((n) => n + 1)}>
        重试开场白
      </Btn>
    );
  }
  if (!context?.data) return null;

  const { ctx, fetchSeq } = context.data;
  const state =
    override && override.key === scopeKey && override.seq >= fetchSeq
      ? override.state
      : context.data.state;

  const whoami: OpeningDocToggleItem = state.whoami ?? {
    enabled: state.enabled,
    applied: state.applied,
    attempted: false,
    available: ctx.available,
  };
  const agentsMd: OpeningDocToggleItem = state.agentsMd ?? {
    enabled: DEFAULT_OPENING_DOCS.agentsMdEnabled,
    applied: false,
    attempted: false,
    available: ctx.agentsMd?.available ?? false,
  };
  const firstTurnSent = Boolean(state.firstTurnSent);

  async function toggleDoc(kind: "whoami" | "agentsMd", next: boolean) {
    const targetScopeKey = scopeKey;
    setBusy(true);
    try {
      const payload = kind === "whoami" ? { whoamiEnabled: next } : { agentsMdEnabled: next };
      const updated = await setThreadContextEnabled(nodeId, threadId, payload);
      if (scopeKeyRef.current !== targetScopeKey) return;
      if (updated && typeof updated === "object") {
        setOverride({ key: targetScopeKey, state: updated, seq: ++seqRef.current });
      }
      bump((n) => n + 1);
      const label = kind === "whoami" ? "我是谁" : "AGENTS.md";
      const actualDoc =
        kind === "whoami"
          ? (updated?.whoami ?? { enabled: updated?.enabled ?? next, applied: updated?.applied ?? false, attempted: false })
          : (updated?.agentsMd ?? { enabled: next, applied: false, attempted: false });
      if (actualDoc.applied) {
        toast.info(`「${label}」已在首轮带入，无法撤回`);
      } else if (actualDoc.attempted) {
        toast.info(`「${label}」发送中 / 送达待确认（暂不可改）`);
      } else {
        toast.success(actualDoc.enabled ? `这个对话将带入「${label}」` : `这个对话不再带入「${label}」`);
      }
    } catch (e) {
      if (scopeKeyRef.current === targetScopeKey) toast.error(errorLabel(e));
    } finally {
      if (scopeKeyRef.current === targetScopeKey) setBusy(false);
    }
  }

  async function setAll(enabled: boolean) {
    const targetScopeKey = scopeKey;
    setBusy(true);
    try {
      const updated = await setThreadContextEnabled(nodeId, threadId, {
        whoamiEnabled: enabled,
        agentsMdEnabled: enabled,
      });
      if (scopeKeyRef.current !== targetScopeKey) return;
      if (updated && typeof updated === "object") {
        setOverride({ key: targetScopeKey, state: updated, seq: ++seqRef.current });
      }
      bump((n) => n + 1);
      toast.success(enabled ? "这个对话将带入全部开场白" : "这个对话不再带入开场白");
    } catch (e) {
      if (scopeKeyRef.current === targetScopeKey) toast.error(errorLabel(e));
    } finally {
      if (scopeKeyRef.current === targetScopeKey) setBusy(false);
    }
  }

  return (
    <OpeningDocsPopover
      ctx={ctx}
      whoami={whoami}
      agentsMd={agentsMd}
      firstTurnSent={firstTurnSent}
      locked={locked}
      busy={busy}
      placement={placement}
      align={align}
      compact={compact}
      onToggleWhoami={(next) => toggleDoc("whoami", next)}
      onToggleAgentsMd={(next) => toggleDoc("agentsMd", next)}
      onSetAll={setAll}
    />
  );
}
