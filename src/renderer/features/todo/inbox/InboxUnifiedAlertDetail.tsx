import { toast } from "sonner";
import { formatTime } from "../../../../shared/format";
import type { TerminalDescriptor } from "../../../../shared/protocol";
import { startMcpReloginFlow } from "../../../store/mcpOAuthFlow";
import type { NodeEntry } from "../../../store/unifiedInbox";
import * as wb from "../../../store/workbenchStore";
import { Btn, Card, Tag } from "../../../ui";
import { ompLoginCommand, startOfficialLogin } from "../../../widgets/AccountCard/officialLogin";
import {
  ALERT_SOURCE_LABELS,
  ALERT_STATUS_LABELS,
  humanizeAlertText,
  runAccountReloginFlow,
  type RunDetail,
  type UnifiedAlertLike,
} from "./inboxHelpers";
import { stripInlineMarkdown } from "./InboxQueueStrip";

export interface InboxUnifiedAlertDetailProps {
  alert: UnifiedAlertLike;
  nodeId: string;
  itemSummary?: string;
  nodes: NodeEntry[];
  reload: () => void | Promise<void>;
  run: RunDetail;
  busy?: string;
  openUsage: () => void;
  openMcp?: () => void;
}

const CLAUDE_OFFICIAL_LOGIN_COMMAND = "claude auth login";

async function triggerClaudeTerminalRelogin(nodeId: string, nodes: NodeEntry[]): Promise<string> {
  const storeNode = wb.useWorkbench.getState().nodes[nodeId];
  const matchedNode = nodes.find((n) => n.config.nodeId === nodeId);
  const isLocal = (storeNode?.config?.isLocal ?? matchedNode?.config?.isLocal) !== false;
  const projectId = storeNode?.snapshot?.projects.find((p) => !p.archived && !p.isSystem)?.projectId;
  const apiAny = (typeof wb.governanceClient === "function" ? wb.governanceClient(nodeId) : undefined) as
    | (ReturnType<typeof wb.governanceClient> & {
        startClaudeLoginTerminal?: (body: { projectId?: string }) => Promise<TerminalDescriptor | unknown>;
        claudeLoginTerminal?: (body: { projectId?: string }) => Promise<TerminalDescriptor>;
      })
    | undefined;

  if (isLocal) {
    try {
      if (typeof apiAny?.startClaudeLoginTerminal === "function") {
        const res = await apiAny.startClaudeLoginTerminal({ ...(projectId ? { projectId } : {}) });
        if (res && typeof res === "object" && "terminalId" in res && typeof res.terminalId === "string") {
          const term = res as TerminalDescriptor;
          wb.applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal: term });
          wb.useWorkbench.setState((s) => ({
            pendingTerminalId: {
              nodeId,
              terminalId: term.terminalId,
              projectId: term.projectId,
              seq: (s.pendingTerminalId?.seq ?? 0) + 1,
            },
          }));
        }
        return "已启动 Claude 官方登录终端，请按提示完成登录。";
      }
      if (typeof wb.openClaudeLoginTerminal === "function" && typeof apiAny?.claudeLoginTerminal === "function") {
        await wb.openClaudeLoginTerminal(nodeId, { ...(projectId ? { projectId } : {}) });
        return "已启动 Claude 官方登录终端，请按提示完成登录。";
      }
    } catch (err) {
      console.warn("[InboxUnifiedAlertDetail] Claude login terminal failed, falling back:", err);
    }
  }

  const label = storeNode?.config?.label ?? matchedNode?.config?.label ?? nodeId;
  if (isLocal && projectId && typeof wb.createTerminal === "function" && typeof wb.sendTerminalInput === "function") {
    const terminal = await wb.createTerminal(nodeId, { projectId });
    wb.applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal });
    wb.useWorkbench.setState((s) => ({
      pendingTerminalId: {
        nodeId,
        terminalId: terminal.terminalId,
        projectId: terminal.projectId,
        seq: (s.pendingTerminalId?.seq ?? 0) + 1,
      },
    }));
    await wb.sendTerminalInput(nodeId, terminal.terminalId, { data: `${CLAUDE_OFFICIAL_LOGIN_COMMAND}\n` });
    return "已在内置终端启动 Claude 登录，完成后请刷新状态。";
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(CLAUDE_OFFICIAL_LOGIN_COMMAND);
  }
  return `已复制登录命令（${CLAUDE_OFFICIAL_LOGIN_COMMAND}），请在「${label}」终端运行后刷新。`;
}

function resolveOfficialCliLoginCommand(entryId: string, rawCommand: string, profile: string): string {
  if (entryId === "claude") return CLAUDE_OFFICIAL_LOGIN_COMMAND;
  if (entryId === "opencode") return "opencode auth login";
  if (rawCommand && /^omp(?: --profile [a-zA-Z0-9][a-zA-Z0-9_-]{0,63})? login$/.test(rawCommand)) {
    return rawCommand;
  }
  return ompLoginCommand(profile) ?? "omp login";
}

export function InboxUnifiedAlertDetail({
  alert,
  nodeId,
  itemSummary,
  nodes,
  reload,
  run,
  busy,
  openUsage,
  openMcp,
}: InboxUnifiedAlertDetailProps) {
  const normalizedAlertSummary = alert.summary ? stripInlineMarkdown(humanizeAlertText(alert.summary)) : "";
  const normalizedItemSummary = itemSummary ? stripInlineMarkdown(humanizeAlertText(itemSummary)) : "";
  const showSummary = Boolean(normalizedAlertSummary) && normalizedAlertSummary !== normalizedItemSummary;

  const payloadAgent = typeof alert.payload?.agent === "string" ? alert.payload.agent.trim() : "";
  const idAgent = alert.id.startsWith("account:") ? (alert.id.split(":")[1] ?? "").trim() : "";
  const agent = payloadAgent || idAgent;
  const email = typeof alert.payload?.email === "string" ? alert.payload.email.trim() : "";
  const triggerAccountRelogin = () =>
    runAccountReloginFlow({ nodeId, agent, email: email || undefined, nodes, reload, openUsage });

  const payloadServiceId = typeof alert.payload?.serviceId === "string" ? alert.payload.serviceId.trim() : "";
  const idServiceId = alert.id.startsWith("mcp_auth:") ? alert.id.slice("mcp_auth:".length).trim() : "";
  const mcpServiceId = payloadServiceId || idServiceId;

  const payloadEntryId = typeof alert.payload?.entryId === "string" ? alert.payload.entryId.trim() : "";
  const idEntryId = alert.id.startsWith("cli_auth:") ? (alert.id.split(":")[1] ?? "").trim() : "";
  const cliEntryId = payloadEntryId || idEntryId;
  const cliProfile = typeof alert.payload?.profile === "string" ? alert.payload.profile.trim() : "";
  const rawLoginCommand = typeof alert.payload?.loginCommand === "string" ? alert.payload.loginCommand.trim() : "";

  const payloadDetail = typeof alert.payload?.detail === "string" ? alert.payload.detail.trim() : "";
  const showPayloadDetail = Boolean(payloadDetail) && payloadDetail !== normalizedAlertSummary && payloadDetail !== normalizedItemSummary;

  return (
    <Card className="space-y-2.5 p-4 text-xs" data-testid="unified-alert-detail">
      <div className="flex flex-wrap items-center gap-2">
        <Tag>{ALERT_SOURCE_LABELS[alert.source] ?? "系统提醒"}</Tag>
        <Tag>{ALERT_STATUS_LABELS[alert.status] ?? "待处理"}</Tag>
        {alert.reopenCount ? <Tag className="text-warn">复发 {alert.reopenCount} 次</Tag> : null}
      </div>
      {showSummary && <p className="whitespace-pre-wrap leading-5 text-foreground/90">{normalizedAlertSummary}</p>}
      {showPayloadDetail && <p className="whitespace-pre-wrap leading-5 text-muted-foreground">{payloadDetail}</p>}
      <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
        {alert.firstSeenAt && <span>首次发现：{formatTime(alert.firstSeenAt, "—")}</span>}
        {alert.lastSeenAt && <span>最近出现：{formatTime(alert.lastSeenAt, "—")}</span>}
        {alert.snoozedUntil && <span>暂闭至：{formatTime(alert.snoozedUntil, "—")}</span>}
      </div>
      {alert.source === "account" && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2.5">
          <Btn
            size="xs"
            variant="solid"
            data-testid="alert-relogin-btn"
            disabled={!!busy}
            loading={busy === "relogin"}
            onClick={() =>
              void run("relogin", triggerAccountRelogin, {
                success: "已发起重新登录，请在浏览器完成授权",
                reload: false,
              })
            }
          >
            重新登录
          </Btn>
          <Btn size="xs" variant="outline" onClick={openUsage}>
            去用量与账号
          </Btn>
        </div>
      )}
      {alert.source === "mcp_auth" && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2.5">
          <Btn
            size="xs"
            variant="solid"
            data-testid="alert-mcp-reauth-btn"
            disabled={!!busy || !mcpServiceId}
            loading={busy === "mcp-reauth"}
            onClick={() =>
              void run(
                "mcp-reauth",
                () => startMcpReloginFlow(nodeId, mcpServiceId, { nodes, reload, openMcp }),
                {
                  success: "已在浏览器打开 MCP 授权页，完成后将自动恢复",
                  reload: false,
                },
              )
            }
          >
            一键重新授权
          </Btn>
          <Btn size="xs" variant="outline" data-testid="alert-open-mcp-btn" onClick={() => openMcp?.()}>
            前往 MCP 管理
          </Btn>
        </div>
      )}
      {alert.source === "cli_auth" && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2.5">
          <Btn
            size="xs"
            variant="solid"
            data-testid="alert-cli-relogin-btn"
            disabled={!!busy}
            loading={busy === "cli-relogin"}
            onClick={() =>
              void run(
                "cli-relogin",
                async () => {
                  const message =
                    cliEntryId === "claude"
                      ? await triggerClaudeTerminalRelogin(nodeId, nodes)
                      : await startOfficialLogin(
                          nodeId,
                          resolveOfficialCliLoginCommand(cliEntryId, rawLoginCommand, cliProfile),
                        );
                  toast.success(message);
                  return message;
                },
                { reload: false },
              )
            }
          >
            {cliEntryId === "claude" ? "启动终端重登" : "一键在终端登录"}
          </Btn>
          <Btn size="xs" variant="outline" data-testid="alert-open-usage-btn" onClick={openUsage}>
            去算力与账号
          </Btn>
        </div>
      )}
    </Card>
  );
}

export { InboxUnifiedAlertDetail as UnifiedAlertDetail };
