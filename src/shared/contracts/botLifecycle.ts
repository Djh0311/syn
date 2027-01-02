import { MASTER_ASSISTANT_BOT_ID } from "./mascot.js";

export const BOT_THREAD_DELETE_FORBIDDEN_MESSAGE = "项目助手及助手会话不支持删除";
export const BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE = "项目助手及助手会话不支持手动归档或取消归档";
export const PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE =
  "项目助手与总控助理不支持删除，可选择停用或归档所属项目";

export interface BotOwnedThreadLike {
  botId?: string | null;
  originKind?: string | null;
  rolloverRetired?: boolean | null;
}

export interface ProtectedBotLike {
  botId?: string | null;
  name?: string | null;
  isProjectAssistant?: boolean | null;
  isProtected?: boolean | null;
  projectId?: string | null;
  parentBotId?: string | null;
}

/**
 * Single SSOT predicate for whether a bot is a persistent expert subagent attached under a parent bot.
 * Experts never impersonate a project's unique primary assistant, never appear in sidebar/morning/room
 * peer lists, and stay cleanly separated from one-off subagents.
 */
export function isExpertSubagentBot(
  bot: { parentBotId?: string | null } | null | undefined,
): boolean {
  return Boolean(typeof bot?.parentBotId === "string" && bot.parentBotId.trim());
}

export interface ProjectFlagLike {
  projectId: string;
  isSystem?: boolean | null;
  archived?: boolean | null;
  assistantBotId?: string | null;
}

/** Whether a thread is a retired bot rollover / unbound historical window (never shown in sidebar or Archived view). */
export function isRolloverRetiredThread(
  thread: { rolloverRetired?: boolean | null } | null | undefined,
): boolean {
  return Boolean(thread?.rolloverRetired);
}

/**
 * Single SSOT predicate for whether a thread belongs to a bot (active or historical),
 * preventing degraded `bot_id = NULL` historical bot threads from appearing as normal deletable/archivable chats.
 */
export function isBotOwnedThread(thread: BotOwnedThreadLike | null | undefined): boolean {
  if (!thread) return false;
  return Boolean(thread.botId) || thread.originKind === "bot";
}

/**
 * Whether a bot belongs to the "项目助手" sidebar group (as opposed to "核心与自定义助手").
 * `master-assistant` always stays in "核心与自定义助手".
 * Note: Sidebar grouping is distinct from deletion protection (`isProtectedBotRecord`).
 */
export function isProjectAssistantGroupBot(
  bot: ProtectedBotLike | null | undefined,
  projectsById?: ReadonlyMap<string, ProjectFlagLike>,
): boolean {
  if (!bot) return false;
  if (isExpertSubagentBot(bot)) return false;
  if (bot.botId === MASTER_ASSISTANT_BOT_ID) return false;
  if (bot.isProjectAssistant) return true;
  const projectId = typeof bot.projectId === "string" ? bot.projectId.trim() : "";
  if (!projectId) return false;
  if (!projectsById) return true;
  const project = projectsById.get(projectId);
  return project ? !project.isSystem : true;
}

/**
 * Frontend/shared SSOT predicate for protected bots that cannot be deleted:
 * 1. `bot.isProtected === true`
 * 2. built-in `master-assistant` (总控助理)
 * 3. `bot.isProjectAssistant === true`
 * 4. bound project exists and `project.assistantBotId === bot.botId`
 *
 * Ordinary custom bots merely bound to a non-system project are NOT protected.
 * Backend `src/kernel/bots/botLifecycleGuard.ts` composes this with recipe marker checks.
 */
export function isProtectedBotRecord(
  bot: ProtectedBotLike | null | undefined,
  projectsById?: ReadonlyMap<string, ProjectFlagLike>,
): boolean {
  if (!bot) return false;
  if (isExpertSubagentBot(bot)) return false;
  if (bot.isProtected === true) return true;
  if (bot.botId === MASTER_ASSISTANT_BOT_ID) return true;
  if (bot.isProjectAssistant === true) return true;
  const projectId = typeof bot.projectId === "string" ? bot.projectId.trim() : "";
  const botId = typeof bot.botId === "string" ? bot.botId.trim() : "";
  if (projectId && botId && projectsById) {
    const project = projectsById.get(projectId);
    if (project && typeof project.assistantBotId === "string" && project.assistantBotId.trim() === botId) {
      return true;
    }
  }
  return false;
}
