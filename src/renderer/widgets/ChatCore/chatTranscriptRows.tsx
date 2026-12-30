import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, FileText, GitFork, Pencil, Quote, RotateCcw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { AlertBanner, AnchoredPopover, Btn, cn } from "../../ui";
import type { ResolvedFileMatch } from "../../../shared/fileLinkProtocol";
import { humanizeError } from "../../store/errorHumanize";
import { formatMessageTime, formatTime } from "../../../shared/format";
import {
  attachmentDisplayName,
  ERROR_ACTION_LABELS,
  ERROR_CATEGORY_LABELS,
  ERROR_SOURCE_LABELS,
  extractLegacyAttachmentRefs,
  foldUserAttachmentMarkers,
  formatPublicErrorDiagnostic,
  isImageAttachment,
  sanitizeErrorText,
  sanitizePublicErrorEnvelope,
  type ErrorEnvelope,
  type MessageSourceOrigin,
  type PendingApproval,
  type TranscriptItem,
} from "../../../shared/protocol";
import { errorLabel, resolveApproval, resolveApprovalOnNode, selectThread, useWorkbench } from "../../store/workbenchStore";
import {
  formatNodeSourceLabel,
  MessageOriginContext,
  MessageShellContext,
  openMessageFileTarget,
  resolveMatchTargetNodeId,
  resolveMessageOriginNodeId,
  resolveNodeListForOrigin,
} from "../../store/messageFiles";
import type { ProcessGroup } from "../../store/transcriptView";
import { cleanMarkdownText } from "../../store/cleanMarkdown";
import { safeImageSource } from "../ImageLightbox";
import { extractPlainTextFileSegments, isImageCandidatePath } from "../fileLinks";
import { MatchesContext, MessageContext } from "./markdown/markdownContext";
import {
  ExtractedMediaGroup,
  FileBatch,
  InlineDataImage,
  OutsideImageNotice,
  ProjectImage,
  ResolvedImageSlot,
} from "./markdown/markdownMedia";
import { RemoteImage } from "./markdown/RemoteImage";
import { collectUserBubbleMedia, extractMarkdownImagesDetailed } from "./userMessageImages";
import { redactDiagnosticForExport } from "../../utils/redactionExit";
import { RouteMetadata } from "./RouteMetadata";
import { permissionLabels } from "./PermissionPicker";
import { ThinkingPreview, ThinkingRichText } from "./ThinkingPreview";
import {
  agyRetries,
  projectAssistantBlocksForView,
  stripThinking,
  summarizeToolInput,
  summarizeToolOutput,
} from "./chatTranscriptHelpers";

const toolStatusLabel: Record<string, string> = {
  pending: "等待中",
  in_progress: "进行中",
  completed: "完成",
  failed: "失败",
  cancelled: "已取消",
};
const approvalKindLabel: Record<string, string> = {
  allow_once: "允许",
  reject_once: "拒绝",
  allow_always: "始终允许",
  reject_always: "始终拒绝",
};
const actionClass = "min-w-[24px] min-h-[24px] inline-flex items-center justify-center rounded hover:bg-accent";

export function ErrorEnvelopeView({
  message,
  envelope,
  compact = false,
  actions,
}: {
  message: string;
  envelope?: ErrorEnvelope;
  compact?: boolean;
  actions?: ReactNode;
}) {
  const [copiedDiagAt, setCopiedDiagAt] = useState(0);
  useEffect(() => {
    if (!copiedDiagAt) return;
    const t = setTimeout(() => setCopiedDiagAt(0), 1800);
    return () => clearTimeout(t);
  }, [copiedDiagAt]);

  const safeMessage = sanitizeErrorText(message);
  const safeEnvelope = envelope ? sanitizePublicErrorEnvelope(envelope) : undefined;
  const diagnosticPayload = redactDiagnosticForExport(
    formatPublicErrorDiagnostic(safeMessage, safeEnvelope),
  );
  const copyDiagnosticButton = !compact && (
    <Btn
      size="xs"
      variant="outline"
      data-copy-error-diagnostic="true"
      aria-label="复制脱敏诊断"
      onClick={() =>
        void navigator.clipboard
          .writeText(diagnosticPayload)
          .then(() => setCopiedDiagAt(Date.now()))
          .catch((e) => toast.error(errorLabel(e)))
      }
    >
      {copiedDiagAt ? "✓ 已复制诊断" : "复制脱敏诊断"}
    </Btn>
  );

  const primaryText = sanitizeErrorText(safeEnvelope?.redactedText || safeMessage);
  const human = humanizeError(safeMessage, safeEnvelope);

  if (!safeEnvelope) {
    return (
      <div className="space-y-2">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className={cn("font-medium text-foreground", compact ? "text-xs" : "text-sm")}>{human.headline}</p>
            {human.guidance && (
              <p className={cn(
                "rounded-lg border-l-2 border-foreground/15 bg-muted/40 px-3 py-2 text-muted-foreground dark:bg-secondary/40",
                compact ? "px-2.5 py-1.5 text-[11px]" : "text-xs",
              )}>{human.guidance}</p>
            )}
          </div>
        </div>
        {(actions || copyDiagnosticButton) && (
          <div className="flex flex-wrap items-center gap-2">
            {actions}
            {copyDiagnosticButton}
          </div>
        )}
        {human.hasRawDetails && primaryText && (
          <details data-error-raw-details className="text-[11px] text-muted-foreground">
            <summary className="w-fit cursor-pointer select-none hover:text-foreground">查看原始技术详情</summary>
            <pre
              data-error-redacted-text
              className="mt-1.5 min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md bg-background/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/85"
            >
              {primaryText}
            </pre>
          </details>
        )}
      </div>
    );
  }
  const categoryLabel = ERROR_CATEGORY_LABELS[safeEnvelope.category] ?? safeEnvelope.category;
  const sourceLabel = ERROR_SOURCE_LABELS[safeEnvelope.source] ?? safeEnvelope.source;
  const actionLabel = ERROR_ACTION_LABELS[safeEnvelope.action] ?? safeEnvelope.action;

  return (
    <div
      data-error-envelope="true"
      data-error-category={safeEnvelope.category}
      data-error-source={safeEnvelope.source}
      data-error-action={safeEnvelope.action}
      data-error-call-id={safeEnvelope.callId}
      data-error-turn-id={safeEnvelope.turnId ?? undefined}
      data-error-parent-call-id={safeEnvelope.parentCallId ?? undefined}
      data-error-parent-turn-id={safeEnvelope.parentTurnId ?? undefined}
      className="space-y-2.5"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <p data-error-headline className={cn("font-medium text-foreground", compact ? "text-xs" : "text-sm")}>
              {human.headline}
            </p>
            {human.sourceHint && (
              <span className="rounded bg-accent/80 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                {human.sourceHint}
              </span>
            )}
          </div>
          {human.guidance && (
            <p data-error-guidance className={cn("text-muted-foreground", compact ? "text-[11px]" : "text-xs")}>
              {human.guidance}
            </p>
          )}
        </div>
      </div>
      {(actions || copyDiagnosticButton) && (
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          {copyDiagnosticButton}
        </div>
      )}
      <details data-error-raw-details className="text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer select-none text-[11px] hover:text-foreground">
          查看原始技术详情
          {safeEnvelope.attempts?.length ? `（含 ${safeEnvelope.attempts.length} 条候选尝试）` : ""}
        </summary>
        <div className="mt-2 space-y-2 rounded-lg border bg-background/50 p-2.5">
          <pre
            data-error-redacted-text
            className={cn(
              "min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md bg-background/70 px-2.5 py-2 font-mono text-foreground",
              compact ? "text-[11px]" : "text-xs leading-relaxed",
            )}
          >
            {primaryText}
          </pre>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span className="font-medium text-warn">原因：{categoryLabel}</span>
            <span>来源：{sourceLabel}</span>
            {safeEnvelope.code !== undefined && <span>错误码：{String(safeEnvelope.code)}</span>}
            {safeEnvelope.status !== undefined && <span>HTTP {safeEnvelope.status}</span>}
            <span>建议动作：{actionLabel}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground/80">
            <span>callId: {safeEnvelope.callId}</span>
            {safeEnvelope.turnId && <span>turnId: {safeEnvelope.turnId}</span>}
            {safeEnvelope.parentCallId && <span>parentCallId: {safeEnvelope.parentCallId}</span>}
          </div>
          {safeEnvelope.attempts && safeEnvelope.attempts.length > 0 && (
            <div data-error-attempts className="space-y-1 rounded-md border bg-background/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
              <div className="font-medium text-foreground/80">候选尝试摘要（{safeEnvelope.attempts.length}）</div>
              {safeEnvelope.attempts.map((att, idx) => (
                <div key={idx} className="break-words">
                  {idx + 1}. {att.source} / {att.accountKey} · {ERROR_CATEGORY_LABELS[att.cause.category] ?? att.cause.category}
                  {att.cause.code !== undefined ? ` (${String(att.cause.code)})` : ""}
                  {att.cause.redactedText ? ` — ${sanitizeErrorText(att.cause.redactedText)}` : ""}
                </div>
              ))}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

export function ApprovalCard({
  nodeId,
  approval,
  item,
  pending,
  online,
}: {
  nodeId?: string;
  approval: PendingApproval;
  item?: Extract<TranscriptItem, { type: "approval" }>;
  pending: boolean;
  online: boolean;
}) {
  const [busy, setBusy] = useState(false);
  async function decide(optionId?: string) {
    setBusy(true);
    try {
      const body = optionId ? { optionId } : { cancelled: true };
      if (nodeId) {
        await resolveApprovalOnNode(nodeId, approval.threadId, approval.approvalId, body);
      } else {
        await resolveApproval(approval.threadId, approval.approvalId, body);
      }
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }
  const options = approval.options;
  const answer = options.find((o) => o.optionId === item?.optionId);
  return (
    <section data-approval-id={approval.approvalId} data-transcript-item-id={item?.itemId} className="syn-turn-card rounded-2xl hairline bg-card p-4 shadow-[0_1px_3px_rgba(0,0,0,0.03)] dark:shadow-none">
      <div className="flex items-center gap-2 text-[13px] font-medium">
        <ShieldCheck className="size-4 text-warn" />
        {pending ? "智能体想执行这一步，需要你允许" : "智能体的许可请求"}
      </div>
      <p className="mt-2 break-words text-[13px] text-foreground/90">{approval.title}</p>
      {approval.rawInput != null && (
        <details
          data-transcript-details-id={(item?.itemId ?? approval.approvalId) + "-approval-input"}
          className="mt-1.5 text-xs text-muted-foreground"
        >
          <summary className="select-none hover:text-foreground">查看具体内容</summary>
          <pre className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-term px-3 py-2 text-zinc-400">
            {JSON.stringify(approval.rawInput, null, 2)}
          </pre>
        </details>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {pending ? (
          <>
            {options.map((o) => (
              <span key={o.optionId} data-approval-kind={o.kind}>
                <Btn
                  disabled={busy || !online}
                  title={o.name}
                  variant={o.kind.startsWith("allow") ? "solid" : "outline"}
                  onClick={() => decide(o.optionId)}
                >
                  {approvalKindLabel[o.kind] ?? o.name}
                </Btn>
              </span>
            ))}
            {!options.some((o) => o.kind.startsWith("reject")) && (
              <Btn disabled={busy || !online} variant="outline" onClick={() => decide()}>
                拒绝
              </Btn>
            )}
          </>
        ) : (
          <span className="text-xs text-muted-foreground">
            {item?.decidedBy === "system" || item?.cancelledBy === "system"
              ? "已由系统取消"
              : item?.decidedBy === "mode"
                ? item.decidedPermissionMode
                  ? `按「${permissionLabels[item.decidedPermissionMode]}」自动允许`
                  : "按权限模式自动允许"
                : answer?.kind.startsWith("allow")
                  ? "✓ 你已允许"
                  : item?.cancelled || answer?.kind.startsWith("reject")
                    ? "✕ 你已拒绝"
                    : answer?.name ?? "已处理"}
          </span>
        )}
      </div>
    </section>
  );
}

function CopyMessage({ text, getText }: { text?: string; getText?: () => string }) {
  const [copiedAt, setCopiedAt] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  return (
    <button
      type="button"
      className={cn(actionClass, copiedAt > 0 && "gap-1 px-1.5")}
      data-message-action="copy"
      aria-label="复制全文"
      title="复制全文"
      onClick={() => {
        const value = getText ? getText() : (text ?? "");
        void navigator.clipboard
          .writeText(value)
          .then(() => {
            setCopiedAt(Date.now());
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setCopiedAt(0), 1800);
          })
          .catch((e) => toast.error(errorLabel(e)));
      }}
    >
      {copiedAt ? (
        <>
          <Check size={14} />
          <span className="text-[11px] text-ok">已复制</span>
        </>
      ) : (
        <Copy size={14} />
      )}
    </button>
  );
}

export const ProcessGroupRow = memo(function ProcessGroupRow({
  groupKey,
  steps,
  compact,
  isThinkingStreaming = false,
}: {
  groupKey: string;
  steps: ProcessGroup["steps"];
  compact: boolean;
  isThinkingStreaming?: boolean;
}) {
  const thoughts = useMemo(() => (compact ? [] : steps.flatMap((s) => (s.type === "thought" ? [s] : []))), [compact, steps]);
  const actions = useMemo(() => steps.filter(s => s.type !== "thought"), [steps]);
  const tools = actions.filter(s => s.type === "tool_call");
  const failed = tools.filter(s => s.status === "failed");
  const running = tools.findLast(s => s.status === "in_progress" || s.status === "pending");
  const stepIdsJson = useMemo(() => JSON.stringify(steps.map((s) => s.itemId)), [steps]);
  const summary = running ? `正在执行 · ${running.title}`
    : tools.length ? `已处理 · ${tools.length} 步${failed.length ? ` · ${failed.length} 步失败` : ""}`
    : actions.length ? `自动批准 · ${actions.length} 次` : "思考过程";
  if (!actions.length && !thoughts.length) {
    return (
      <p data-transcript-item-id={"summary-" + groupKey} data-chat-process className={cn(!compact && "syn-turn-card", "min-w-0 max-w-full break-all rounded-xl border border-border/75 bg-card/85 px-3 py-2 text-[11px] text-muted-foreground dark:border-white/10 dark:bg-card/60")}>
        {summary}
      </p>
    );
  }
  if (!actions.length) {
    return (
      <div data-chat-process data-step-ids={stepIdsJson} className={cn("min-w-0 max-w-full", !compact && "syn-turn-card")}>
        <ThinkingPreview thoughts={thoughts} isStreaming={isThinkingStreaming} compact={compact} />
      </div>
    );
  }
  return (
    <div className={cn("min-w-0 max-w-full", !compact && "syn-turn-card", thoughts.length > 0 && "space-y-2")}>
      {thoughts.length > 0 && <ThinkingPreview thoughts={thoughts} isStreaming={isThinkingStreaming} compact={compact} />}
      <details
        data-transcript-details-id={groupKey}
        data-step-ids={stepIdsJson}
        data-chat-process
        className={cn(
          "min-w-0 max-w-full overflow-hidden rounded-xl border border-border/75 bg-card/85 px-3.5 py-2 text-muted-foreground shadow-[0_1px_2px_rgba(0,0,0,0.02)] dark:border-white/10 dark:bg-card/60 dark:shadow-none",
          compact ? "px-2.5 py-1.5 text-[11px]" : "text-xs",
        )}
      >
        <summary data-transcript-item-id={"summary-" + groupKey} className="flex max-w-full min-w-0 cursor-pointer flex-wrap items-center gap-1 break-all select-none hover:text-foreground">
          <span className="min-w-0 break-all">{summary} · 查看过程</span>
        </summary>
        <div className={cn("space-y-1 border-l", compact ? "mt-1 pl-2" : "mt-2 pl-3")}>
          {actions.map((s) => {
            if (s.type === "approval") {
              const input = summarizeToolInput(s.approval.rawInput);
              return <div key={s.itemId} data-transcript-item-id={s.itemId} data-approval-id={s.approval.approvalId} className="break-words">
                自动批准 · {s.approval.title}{s.decidedPermissionMode && `（${permissionLabels[s.decidedPermissionMode]}）`}
                {input && <pre className="whitespace-pre-wrap break-all">{input}</pre>}
              </div>;
            }
            const out = summarizeToolOutput(s.rawOutput);
            const input = summarizeToolInput(s.rawInput);
            const isFailed = s.status === "failed";
            return (
              <div className="break-words" key={s.itemId} data-transcript-item-id={s.itemId}>
                <div className={cn(isFailed && "text-warn")}>
                  {(s.title || "操作") + " · " + (toolStatusLabel[s.status] ?? s.status)}
                  {out.truncated && (
                    <span data-tool-truncated="true" className="ml-1.5 text-[11px] text-muted-foreground">
                      （结果较长已截断{out.bytes ? `，共 ${out.bytes} 字节` : ""}）
                    </span>
                  )}
                </div>
                {input && input !== s.title && <pre className="mt-1 whitespace-pre-wrap break-all text-[11px]">{input}</pre>}
                {!isFailed && out.summaryText && (
                  <pre
                    data-tool-output-summary
                    className={cn(
                      "mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-accent/40 px-2 py-1 font-mono text-[11px]",
                      isFailed ? "text-warn" : "text-foreground/80",
                    )}
                  >
                    {out.summaryText}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      </details>
      {failed.map(s => <div key={s.itemId} data-failed-step={s.itemId} className="mt-1 break-words text-xs text-destructive">
        {s.title} 失败 · {summarizeToolOutput(s.rawOutput).summaryText ?? "未返回原因"}
      </div>)}
    </div>
  );
}, (prev, next) => {
  if (prev.groupKey !== next.groupKey || prev.compact !== next.compact || prev.isThinkingStreaming !== next.isThinkingStreaming) return false;
  if (prev.steps === next.steps) return true;
  if (prev.steps.length !== next.steps.length) return false;
  for (let i = 0; i < prev.steps.length; i++) {
    if (prev.steps[i] !== next.steps[i]) return false;
  }
  return true;
});

function UserInlinePathToken({ path, text }: { path: string; text: string }) {
  const { results } = useContext(MatchesContext);
  const msgCtx = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const shell = useContext(MessageShellContext);
  const nodeId = originCtx?.nodeId ?? msgCtx.nodeId;
  const projectId = originCtx?.projectId ?? msgCtx.projectId;
  const threadId = originCtx?.threadId ?? msgCtx.threadId;
  const [expanded, setExpanded] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const result = results.find((r) => r.candidate === path);

  if (
    isImageCandidatePath(path) ||
    originCtx?.offline ||
    !nodeId ||
    !result?.matches.length ||
    !["resolved", "ambiguous"].includes(result.status)
  ) {
    return <span>{text}</span>;
  }

  const open = (match: ResolvedFileMatch) => {
    setExpanded(false);
    const resolvedTarget = resolveMatchTargetNodeId(match, nodeId, useWorkbench.getState().nodes);
    if (resolvedTarget.offline || !resolvedTarget.nodeId) {
      toast.error("来源设备离线，暂无法打开该文件");
      return;
    }
    const targetProject = match.targetProjectId ?? projectId;
    const nodeScope = match.scope === "kb" || match.scope === "user_root" ? match.scope : undefined;
    if (!targetProject && !nodeScope) return;
    void openMessageFileTarget({
      nodeId: resolvedTarget.nodeId,
      nodeScope,
      nodePath: nodeScope ? match.nodePath ?? match.absPath : undefined,
      projectId: targetProject,
      threadId: (match.targetProjectId ? match.targetThreadId : threadId) ?? null,
      relPath: match.relPath,
      line: result.line,
      kbRelPath: match.kbRelPath,
      shell,
    });
  };
  const multiple = result.status === "ambiguous";
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="underline underline-offset-2"
        aria-expanded={multiple ? expanded : undefined}
        onClick={() => (multiple ? setExpanded((v) => !v) : open(result.matches[0]))}
      >
        {text}
      </button>
      {multiple && (
        <AnchoredPopover
          open={expanded}
          onClose={() => setExpanded(false)}
          anchorRef={buttonRef}
          placement="bottom"
          align="start"
          gap={4}
          topSafeInset={40}
          role="menu"
          ariaLabel="选择匹配文件"
          className="grid max-w-[min(360px,calc(100vw-16px))] rounded-lg border bg-card p-1.5 text-xs shadow-xl"
        >
          {result.matches.slice(0, 5).map((m) => (
            <button
              key={JSON.stringify([m.targetNodeId, m.scope, m.absPath, m.targetProjectId, m.targetThreadId])}
              type="button"
              role="menuitem"
              title={m.absPath}
              className="truncate rounded px-2 py-1 text-left hover:bg-accent"
              onClick={() => open(m)}
            >
              {result.matches.some((x) => x !== m && x.relPath === m.relPath) ? m.absPath : m.relPath}
            </button>
          ))}
        </AnchoredPopover>
      )}
    </>
  );
}

export const UserMessageRow = memo(function UserMessageRow({
  item,
  compact,
  online,
  nodeId,
  projectId,
  threadId,
  onQuote,
  onFork,
  onEdit,
}: {
  item: Extract<TranscriptItem, { type: "user" }>;
  compact: boolean;
  online: boolean;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  onQuote?: (text: string) => void;
  onFork?: (itemId: string) => void;
  onEdit?: (item: Extract<TranscriptItem, { type: "user" }>) => void;
}) {
  const nodes = useWorkbench((s) => s.nodes);
  const shell = useContext(MessageShellContext);
  const nodeList = useMemo(() => resolveNodeListForOrigin(nodes), [nodes]);
  const originResolution = useMemo(
    () => {
      if (!item.sourceOrigin?.machineId && nodeId && nodeList.length === 0) {
        return { nodeId, offline: false };
      }
      return resolveMessageOriginNodeId(
        { nodeId, machineId: item.sourceOrigin?.machineId },
        nodeList,
      );
    },
    [nodeId, item.sourceOrigin?.machineId, nodeList],
  );
  const effectiveNodeId = originResolution.nodeId ?? undefined;
  const effectiveProjectId = item.sourceOrigin?.projectId ?? projectId;
  const effectiveThreadId =
    item.sourceOrigin?.threadId !== undefined ? (item.sourceOrigin.threadId ?? undefined) : threadId;
  const originNode = effectiveNodeId ? nodes[effectiveNodeId] : undefined;
  const originInfo = useMemo(
    () => ({
      nodeId: effectiveNodeId,
      machineId: item.sourceOrigin?.machineId ?? originNode?.snapshot?.machine?.machineId,
      projectId: effectiveProjectId,
      threadId: effectiveThreadId,
      offline: originResolution.offline,
      sourceLabel: formatNodeSourceLabel(originNode),
    }),
    [effectiveNodeId, item.sourceOrigin?.machineId, originNode, effectiveProjectId, effectiveThreadId, originResolution.offline],
  );
  const userMsgCtx = useMemo(
    () => ({
      messageId: `${item.itemId}:user`,
      isStreaming: false,
      nodeId: effectiveNodeId,
      projectId: effectiveProjectId,
      threadId: effectiveThreadId,
    }),
    [item.itemId, effectiveNodeId, effectiveProjectId, effectiveThreadId],
  );
  const displayText = foldUserAttachmentMarkers(item.text, item.attachments, {
    userTextAuthoritative: item.userTextAuthoritative,
    createdBy: item.createdBy,
  });
  const extractedUserMd = useMemo(
    () =>
      displayText
        ? extractMarkdownImagesDetailed(displayText)
        : { images: [], textForPlainFileScan: "", displayTextForBubble: "" },
    [displayText],
  );
  const parsedScanText = useMemo(
    () =>
      extractedUserMd.textForPlainFileScan
        ? extractPlainTextFileSegments(extractedUserMd.textForPlainFileScan)
        : { segments: [], candidates: [] },
    [extractedUserMd.textForPlainFileScan],
  );
  const bubbleDisplayText = extractedUserMd.displayTextForBubble;
  const parsedBubbleText = useMemo(
    () => (bubbleDisplayText ? extractPlainTextFileSegments(bubbleDisplayText) : { segments: [], candidates: [] }),
    [bubbleDisplayText],
  );
  const hasUserFileSegments = parsedScanText.segments.some((s) => s.kind !== "text");
  const structuredAttachments = item.attachments ?? [];
  const legacyAttachments =
    structuredAttachments.length === 0 && item.userTextAuthoritative !== true
      ? extractLegacyAttachmentRefs(item.text)
      : [];
  const effectiveAttachments = structuredAttachments.length > 0 ? structuredAttachments : legacyAttachments;
  const attachedRelPaths = useMemo(
    () => new Set(effectiveAttachments.map((a) => a.relPath)),
    [effectiveAttachments],
  );
  const userBubbleMedia = useMemo(
    () =>
      displayText
        ? collectUserBubbleMedia(extractedUserMd.images, parsedScanText.segments, parsedScanText.candidates, attachedRelPaths)
        : { items: [], fileCandidates: [] },
    [displayText, extractedUserMd.images, parsedScanText.segments, parsedScanText.candidates, attachedRelPaths],
  );
  const needsUserFileBatch = hasUserFileSegments || userBubbleMedia.fileCandidates.length > 0;
  const userTime = compact ? "" : formatMessageTime(item.createdAt);
  const canEdit = Boolean(onEdit && (!item.threadId || !threadId || item.threadId === threadId));
  const hasActions = !compact && Boolean(displayText.length || onFork || canEdit || userTime);
  const renderedUserMedia = userBubbleMedia.items.length > 0 && (() => {
    const nodesList = userBubbleMedia.items.map((media, mIdx) => {
      if (media.kind === "remote") {
        return <RemoteImage key={`remote:${media.url}:${mIdx}`} url={media.url} alt={media.alt} linkHref={media.externalUrl} />;
      }
      if (media.kind === "data") {
        return <InlineDataImage key={`data:${mIdx}`} src={media.src} alt={media.alt} externalUrl={media.externalUrl} />;
      }
      if (media.kind === "rejected") {
        return <OutsideImageNotice key={`rej:${media.candidate}:${mIdx}`} label={media.text} candidate={media.candidate} />;
      }
      return (
        <ResolvedImageSlot
          key={`local:${media.candidate}:${mIdx}`}
          candidate={media.candidate}
          fallbackAlt={media.alt}
          externalUrl={media.externalUrl}
        />
      );
    });
    return (
      <div className="markdown mt-1.5">
        {userBubbleMedia.items.length >= 2 ? (
          <ExtractedMediaGroup count={userBubbleMedia.items.length}>{nodesList}</ExtractedMediaGroup>
        ) : (
          <div className="flex flex-wrap items-center gap-2">{nodesList}</div>
        )}
      </div>
    );
  })();

  return (
    <MessageOriginContext.Provider value={originInfo}>
    <div
      data-chat-role="user"
      data-item-id={item.itemId}
      data-transcript-item-id={item.itemId}
      data-retry-of-call-id={item.retryOf?.callId ?? undefined}
      className={cn("group flex min-w-0 max-w-full flex-col items-end", !compact && "syn-turn-card")}
    >
      <div
        className={cn(
          "min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
          compact
            ? "max-w-[88%] rounded-xl rounded-br-sm bg-accent px-2.5 py-1.5 text-xs leading-5"
            : "max-w-[82%] rounded-2xl rounded-br-md border border-border/70 bg-secondary/75 px-4 py-2.5 leading-relaxed shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:border-white/10 dark:bg-card dark:shadow-none",
        )}
      >
        {item.workflows?.map((w) => (
          <span key={w.id} className="mb-1 mr-1 inline-block rounded-full bg-background px-2 py-0.5 text-xs text-muted-foreground">
            工作流：{w.title}
          </span>
        ))}
        {item.referencedThreads?.map((ref) => (
          <button
            key={ref.threadId}
            type="button"
            className="mr-1 rounded-full bg-background px-2 text-xs"
            disabled={!nodeId}
            onClick={() => nodeId && void selectThread(nodeId, ref.threadId).catch((e) => toast.error(errorLabel(e)))}
          >
            @{ref.title}
          </button>
        ))}
        {displayText &&
          (needsUserFileBatch ? (
            <MessageContext.Provider value={userMsgCtx}>
              <FileBatch paths={JSON.stringify(userBubbleMedia.fileCandidates)}>
                {bubbleDisplayText && (
                  <div data-user-text className="min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {parsedBubbleText.segments.map((seg, sIdx) =>
                      seg.kind === "file" ? (
                        <UserInlinePathToken key={sIdx} path={seg.candidate} text={seg.text} />
                      ) : (
                        <span key={sIdx}>{seg.text}</span>
                      ),
                    )}
                  </div>
                )}
                {renderedUserMedia}
              </FileBatch>
            </MessageContext.Provider>
          ) : (
            <>
              {bubbleDisplayText && (
                <div data-user-text className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]">{bubbleDisplayText}</div>
              )}
              {renderedUserMedia}
            </>
          ))}
        {effectiveAttachments.length > 0 && (
          <div className={cn("markdown flex flex-wrap items-center gap-2", displayText && "mt-1.5")}>
            {effectiveAttachments.map((att, idx) => {
              if (/^data:/i.test(att.relPath) && safeImageSource(att.relPath)) {
                return (
                  <InlineDataImage
                    key={`att-data:${idx}`}
                    src={att.relPath}
                    alt={att.name?.trim() || "图片"}
                  />
                );
              }
              const attOrigin: MessageSourceOrigin | undefined =
                (att as { sourceOrigin?: MessageSourceOrigin }).sourceOrigin ?? item.sourceOrigin;
              const attResolved = attOrigin?.machineId
                ? resolveMessageOriginNodeId({ nodeId: effectiveNodeId ?? nodeId, machineId: attOrigin.machineId }, nodeList)
                : originResolution;
              const attNodeId = attResolved.nodeId ?? undefined;
              const attProjectId = attOrigin?.projectId ?? effectiveProjectId;
              const attThreadId =
                attOrigin?.threadId !== undefined ? (attOrigin.threadId ?? undefined) : effectiveThreadId;
              return isImageAttachment(att) ? (
                <ProjectImage
                  key={att.relPath + ":" + idx}
                  src={att.relPath}
                  alt={attachmentDisplayName(att)}
                  mimeType={att.mimeType}
                  contextNodeId={attNodeId}
                  contextProjectId={attProjectId}
                  contextThreadId={attThreadId}
                  sourceOrigin={attOrigin}
                />
              ) : (
                <button
                  key={att.relPath + ":" + idx}
                  type="button"
                  data-user-attachment={att.relPath}
                  disabled={(!attNodeId || !attProjectId) && !attResolved.offline}
                  onClick={() => {
                    if (attResolved.offline || !attNodeId || !attProjectId) {
                      toast.error("来源设备离线，暂无法预览该附件");
                      return;
                    }
                    void openMessageFileTarget({
                      nodeId: attNodeId,
                      projectId: attProjectId,
                      threadId: attThreadId,
                      relPath: att.relPath,
                      shell,
                    });
                  }}
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-card"
                >
                  <FileText size={12} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{attachmentDisplayName(att)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      {hasActions && (
        <div
          data-testid="user-action-bar"
          className="flex items-center justify-end gap-2 text-xs opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
        >
          {userTime && (
            <span className="num text-[11px] text-muted-foreground/75" title={formatTime(item.createdAt) || undefined}>
              {userTime}
            </span>
          )}
          {displayText.length > 0 && <CopyMessage text={displayText} />}
          {displayText.length > 0 && onQuote && (
            <button
              type="button"
              className={actionClass}
              data-message-action="quote"
              aria-label="引用回复"
              title="引用回复"
              onClick={() => onQuote(displayText)}
            >
              <Quote size={14} />
            </button>
          )}
          {onFork && (
            <button
              type="button"
              className={actionClass}
              data-message-action="fork"
              aria-label="从此处分叉"
              title="从此处分叉"
              disabled={!online}
              onClick={() => onFork(item.itemId)}
            >
              <GitFork size={14} />
            </button>
          )}
          {canEdit && onEdit && (
            <button
              type="button"
              className={actionClass}
              data-message-action="edit"
              aria-label="编辑后重发"
              title="编辑后重发"
              onClick={() =>
                onEdit({
                  ...item,
                  text: displayText,
                  ...(effectiveAttachments.length ? { attachments: effectiveAttachments } : {}),
                })
              }
            >
              <Pencil size={14} />
            </button>
          )}
        </div>
      )}
    </div>
    </MessageOriginContext.Provider>
  );
});

function selectionInsideAssistantRow(rowEl: HTMLElement | null): string {
  if (!rowEl) return "";
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return "";
  const range = selection.getRangeAt(0);
  const toEl = (n: Node) => (n.nodeType === 1 ? (n as Element) : n.parentElement);
  const start = toEl(range.startContainer)?.closest('[data-chat-role="assistant"]');
  const end = toEl(range.endContainer)?.closest('[data-chat-role="assistant"]');
  if (start !== rowEl || end !== rowEl) return "";
  return selection.toString().trim();
}

export const AssistantMessageRow = memo(function AssistantMessageRow({
  item,
  compact,
  agy,
  online,
  nodeId,
  projectId,
  threadId,
  isLastAssistant,
  isLatest,
  isTurnFinal,
  hasTurnFailure = false,
  onRetryInterrupted,
  onQuote,
  onFork,
}: {
  item: Extract<TranscriptItem, { type: "assistant" }>;
  compact: boolean;
  agy: boolean;
  online: boolean;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  isLastAssistant: boolean;
  isLatest: boolean;
  isTurnFinal: boolean;
  hasTurnFailure?: boolean;
  onRetryInterrupted?: () => void;
  onQuote?: (text: string) => void;
  onFork?: (itemId: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const nodes = useWorkbench((s) => s.nodes);
  const nodeList = useMemo(() => resolveNodeListForOrigin(nodes), [nodes]);
  const originResolution = useMemo(
    () => {
      if (!item.sourceOrigin?.machineId && nodeId && nodeList.length === 0) {
        return { nodeId, offline: false };
      }
      return resolveMessageOriginNodeId(
        { nodeId, machineId: item.sourceOrigin?.machineId },
        nodeList,
      );
    },
    [nodeId, item.sourceOrigin?.machineId, nodeList],
  );
  const effectiveNodeId = originResolution.nodeId ?? undefined;
  const effectiveProjectId = item.sourceOrigin?.projectId ?? projectId;
  const effectiveThreadId =
    item.sourceOrigin?.threadId !== undefined ? (item.sourceOrigin.threadId ?? undefined) : threadId;
  const originNode = effectiveNodeId ? nodes[effectiveNodeId] : undefined;
  const originInfo = useMemo(
    () => ({
      nodeId: effectiveNodeId,
      machineId: item.sourceOrigin?.machineId ?? originNode?.snapshot?.machine?.machineId,
      projectId: effectiveProjectId,
      threadId: effectiveThreadId,
      offline: originResolution.offline,
      sourceLabel: formatNodeSourceLabel(originNode),
    }),
    [effectiveNodeId, item.sourceOrigin?.machineId, originNode, effectiveProjectId, effectiveThreadId, originResolution.offline],
  );
  const blocks = item.contentBlocks;
  const projectedBlocks = useMemo(
    () => (blocks?.length ? projectAssistantBlocksForView(blocks, { compact, agy }) : undefined),
    [blocks, compact, agy],
  );
  const { details, body, interrupted } = useMemo(
    () => (agy ? agyRetries(item.text) : { details: [], body: item.text, interrupted: false }),
    [agy, item.text],
  );
  const cleanBodyText = useMemo(() => {
    if (blocks?.length) {
      const parts = blocks
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => cleanMarkdownText(agy ? agyRetries(b.text).body : b.text, { agy }))
        .filter(Boolean);
      if (parts.length) return parts.join("\n\n");
    }
    return cleanMarkdownText(body, { agy });
  }, [blocks, body, agy]);
  const text = useMemo(() => (compact ? stripThinking(body) : body), [compact, body]);
  const hasBlocksToRender = Boolean(projectedBlocks && projectedBlocks.length > 0);
  if (!text && !details.length && !hasBlocksToRender) return null;

  const hasCopyCandidate = !compact && cleanBodyText.length > 0;
  const canRetry = Boolean(
    onRetryInterrupted &&
      isLastAssistant &&
      isLatest &&
      (interrupted || item.status === "error" || item.status === "cancelled" || hasTurnFailure),
  );
  const hasActions = !compact && (hasCopyCandidate || Boolean(onFork) || canRetry);
  const showFooterMeta = !compact && isTurnFinal;

  return (
    <MessageOriginContext.Provider value={originInfo}>
    <div
      ref={rowRef}
      data-chat-role="assistant"
      data-item-id={item.itemId}
      data-transcript-item-id={item.itemId}
      className={
        compact
          ? "min-w-0 max-w-full break-words text-xs leading-5 text-foreground/90"
          : "syn-turn-card group min-w-0 max-w-full break-words leading-[1.72]"
      }
    >
      {blocks?.length ? (
        <div className="min-w-0 max-w-full space-y-2" data-assistant-blocks="true">
          {(projectedBlocks ?? []).map(({ index: bIdx, block }) => {
            if (block.type === "image") {
              const name = block.attachment.relPath.split("/").pop() || "图片";
              return (
                <div key={`img-${bIdx}-${block.attachment.relPath}`} data-content-block="image">
                  <ProjectImage
                    src={block.attachment.relPath}
                    alt={name}
                    mimeType={block.attachment.mimeType}
                    contextNodeId={effectiveNodeId}
                    contextProjectId={effectiveProjectId}
                    contextThreadId={effectiveThreadId}
                    sourceOrigin={item.sourceOrigin}
                  />
                </div>
              );
            }
            return (
              <div key={`txt-${bIdx}`} data-content-block="text">
                <ThinkingRichText
                  itemId={`${item.itemId}-b${bIdx}-think`}
                  messageId={`${item.itemId}:b${bIdx}`}
                  text={block.text}
                  isStreaming={item.status === "streaming" && bIdx === blocks.length - 1}
                  compact={compact}
                  createdAt={item.createdAt}
                  nodeId={effectiveNodeId}
                  projectId={effectiveProjectId}
                  threadId={effectiveThreadId}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <ThinkingRichText
          itemId={`${item.itemId}-think`}
          messageId={item.itemId}
          text={text}
          isStreaming={item.status === "streaming"}
          compact={compact}
          createdAt={item.createdAt}
          nodeId={effectiveNodeId}
          projectId={effectiveProjectId}
          threadId={effectiveThreadId}
        />
      )}
      {details.length > 0 && (
        <details data-transcript-details-id={item.itemId + "-agy-retries"}>
          <summary>上游连接波动，已自动重试 {details.length} 次</summary>
          <pre className="min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{details.join("\n")}</pre>
        </details>
      )}
      {interrupted && (
        <AlertBanner as="p" variant="error" role="alert" bare className="flex items-start gap-2">
          网络连接中断{" "}
          {onRetryInterrupted && isLatest && (
            <button type="button" onClick={onRetryInterrupted}>
              重试
            </button>
          )}
        </AlertBanner>
      )}
      {(showFooterMeta || hasActions) && (
        <div data-testid="assistant-footer-row" className="mt-1.5 flex min-h-6 items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {showFooterMeta && (
              <RouteMetadata
                route={item.routeAttribution}
                usage={item.turnUsage}
                createdAt={item.createdAt}
                durationMs={item.durationMs}
                status={item.status}
              />
            )}
          </div>
          {hasActions && (
            <div className="shrink-0">
              <div
                data-testid="assistant-action-bar"
                className={cn(
                  "flex items-center justify-end gap-2 text-xs transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
                  isLastAssistant ? "opacity-60" : "opacity-0",
                )}
              >
                {hasCopyCandidate && <CopyMessage getText={() => cleanBodyText} />}
                {hasCopyCandidate && onQuote && (
                  <button
                    type="button"
                    className={actionClass}
                    data-message-action="quote"
                    aria-label="引用回复"
                    title="引用回复"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const selected = selectionInsideAssistantRow(rowRef.current);
                      onQuote(selected || cleanBodyText);
                      if (selected) window.getSelection()?.removeAllRanges();
                    }}
                  >
                    <Quote size={14} />
                  </button>
                )}
                {onFork && (
                  <button
                    type="button"
                    className={actionClass}
                    data-message-action="fork"
                    aria-label="从此处分叉"
                    title="从此处分叉"
                    disabled={!online}
                    onClick={() => onFork(item.itemId)}
                  >
                    <GitFork size={14} />
                  </button>
                )}
                {canRetry && (
                  <button
                    type="button"
                    className={cn(actionClass, "gap-1 px-1.5 text-[11px] text-warn hover:text-foreground")}
                    data-message-action="retry"
                    aria-label="重试"
                    title="重试"
                    onClick={onRetryInterrupted}
                  >
                    <RotateCcw size={14} />
                    <span>重试</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
    </MessageOriginContext.Provider>
  );
});
