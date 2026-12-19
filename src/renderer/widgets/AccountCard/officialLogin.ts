import type { OfficialAccountItem } from "../../../shared/contracts/officialAccounts";
import * as api from "../../store/workbenchStore";

const SAFE_PROFILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ALLOWED_LOGIN_CMD_RE =
  /^(?:opencode auth login|omp(?: --profile [a-zA-Z0-9][a-zA-Z0-9_-]{0,63})? login)$/;
const ALLOWED_INTERACTIVE_CMD_RE =
  /^(?:opencode auth login|omp(?: --profile [a-zA-Z0-9][a-zA-Z0-9_-]{0,63})? (?:login|\/login|auth-broker (?:list|logout [a-zA-Z0-9][a-zA-Z0-9_.-]{0,95})))$/;

export function ompLoginCommand(profile: string) {
  const name = profile.trim();
  if (!name) return "omp login";
  if (!SAFE_PROFILE_RE.test(name)) return null;
  return `omp --profile ${name} login`;
}

export function extractOmpProfileName(item: Pick<OfficialAccountItem, "id" | "label">): string | undefined {
  if (item.id === "omp-default") return undefined;
  const trimmed = item.label.trim();
  return SAFE_PROFILE_RE.test(trimmed) ? trimmed : undefined;
}

export function isRemoteOfficialNode(nodeId: string): boolean {
  const node = api.useWorkbench.getState().nodes[nodeId];
  return Boolean(node && node.config.isLocal === false);
}

/** Only launch the corresponding CLI login flow. Syn never handles the login response directly on local machine. */
export async function startOfficialLogin(nodeId: string, command: string) {
  if (!ALLOWED_LOGIN_CMD_RE.test(command)) {
    throw new Error("登录命令无效");
  }
  const node = api.useWorkbench.getState().nodes[nodeId];
  if (!node || node.status !== "online") throw new Error("节点离线，请重新连接");
  const projectId = node.snapshot?.projects.find(p => !p.archived && !p.isSystem)?.projectId;
  if (!node.config.isLocal || !projectId) {
    await navigator.clipboard.writeText(command);
    return `已复制登录命令，请在「${node.config.label}」终端运行后刷新。`;
  }
  const terminal = await api.createTerminal(nodeId, { projectId });
  api.applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal });
  api.useWorkbench.setState(s => ({
    pendingTerminalId: { nodeId, terminalId: terminal.terminalId, projectId: terminal.projectId, seq: (s.pendingTerminalId?.seq ?? 0) + 1 },
  }));
  await api.sendTerminalInput(nodeId, terminal.terminalId, { data: command + "\n" });
  return "已在内置终端启动官方登录，完成后请刷新账号与模型。";
}

/** Launch a validated official interactive command (e.g. OMP fallback interactive logout) in local terminal or copy on remote. */
export async function launchOfficialInteractiveCommand(nodeId: string, command: string): Promise<string> {
  const trimmed = command.trim();
  if (!ALLOWED_INTERACTIVE_CMD_RE.test(trimmed)) {
    throw new Error("官方交互命令不在允许列表中");
  }
  const node = api.useWorkbench.getState().nodes[nodeId];
  if (!node || node.status !== "online") throw new Error("节点离线，请重新连接");
  const projectId = node.snapshot?.projects.find((p) => !p.archived && !p.isSystem)?.projectId;
  if (!node.config.isLocal || !projectId) {
    await navigator.clipboard.writeText(trimmed);
    return `已复制官方管理命令，请在「${node.config.label}」终端运行。`;
  }
  const terminal = await api.createTerminal(nodeId, { projectId });
  api.applyWorkbenchEvent(nodeId, { type: "terminal-updated", terminal });
  api.useWorkbench.setState((s) => ({
    pendingTerminalId: {
      nodeId,
      terminalId: terminal.terminalId,
      projectId: terminal.projectId,
      seq: (s.pendingTerminalId?.seq ?? 0) + 1,
    },
  }));
  await api.sendTerminalInput(nodeId, terminal.terminalId, { data: `${trimmed}\n` });
  return "已在内置终端启动官方管理命令，请在终端完成操作后点击刷新。";
}
