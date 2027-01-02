import { memo, useLayoutEffect, useState } from "react";
import { Bot } from "lucide-react";
import { isExpertSubagentBot, isRolloverRetiredThread } from "../../../shared/contracts/botLifecycle";
import type { BotRecord, ProjectRecord, ThreadRecord } from "../../../shared/protocol";
import { useWorkbench } from "../../store/workbenchStore";
import { cn, formatTime } from "../../ui";

export function shouldHideBotThreadInSidebar(
  thread: Pick<ThreadRecord, "botId" | "originKind" | "rolloverRetired">,
  botById?: ReadonlyMap<string, Pick<BotRecord, "archived" | "parentBotId">>,
): boolean {
  if (thread.originKind === "sidechat") return true;
  if (isRolloverRetiredThread(thread)) return true;
  if (thread.botId && thread.originKind !== "room") {
    const bot = botById?.get(thread.botId);
    if (bot?.archived || (bot && isExpertSubagentBot(bot))) return true;
  }
  return false;
}

export function dedupeActiveBotThreads<
  T extends Pick<ThreadRecord, "threadId" | "botId" | "archived" | "originKind" | "rolloverRetired" | "lastActivityAt">,
>(threads: readonly T[], bots?: readonly BotRecord[]): T[] {
  const botById = new Map<string, BotRecord>();
  for (const bot of bots ?? []) botById.set(bot.botId, bot);

  const activeWinnerByBotId = new Map<string, T>();
  for (const t of threads) {
    if (t.archived || !t.botId || t.originKind === "room") continue;
    if (shouldHideBotThreadInSidebar(t, botById)) continue;
    const bot = botById.get(t.botId);
    const current = activeWinnerByBotId.get(t.botId);
    if (!current) {
      activeWinnerByBotId.set(t.botId, t);
      continue;
    }
    if (bot?.activeThreadId) {
      if (t.threadId === bot.activeThreadId) {
        activeWinnerByBotId.set(t.botId, t);
        continue;
      }
      if (current.threadId === bot.activeThreadId) continue;
    }
    if (
      t.lastActivityAt > current.lastActivityAt ||
      (t.lastActivityAt === current.lastActivityAt && t.threadId > current.threadId)
    ) {
      activeWinnerByBotId.set(t.botId, t);
    }
  }

  const result: T[] = [];
  for (const t of threads) {
    if (shouldHideBotThreadInSidebar(t, botById)) continue;
    if (t.botId && t.originKind !== "room") {
      if (t.archived) continue;
      if (activeWinnerByBotId.get(t.botId)?.threadId !== t.threadId) continue;
    }
    result.push(t);
  }
  return result;
}

export interface PreparedProjectBotRow {
  kind: "project-bot";
  nodeId: string;
  nodeOnline: boolean;
  bot: BotRecord;
  sortAt: string;
}

export type SidebarProjectItem<TThread> =
  | { kind: "thread"; row: TThread }
  | PreparedProjectBotRow;

export function collectProjectBotPlaceholders(
  nodeId: string,
  nodeOnline: boolean,
  project: ProjectRecord,
  bots: readonly BotRecord[] | undefined,
  visibleThreads: readonly Pick<ThreadRecord, "botId" | "archived" | "originKind" | "rolloverRetired">[],
): PreparedProjectBotRow[] {
  if (project.isSystem || project.archived || !bots?.length) return [];
  const activeBotIds = new Set<string>();
  for (const t of visibleThreads) {
    if (t.botId && !t.archived && t.originKind !== "room" && !isRolloverRetiredThread(t)) {
      activeBotIds.add(t.botId);
    }
  }
  const placeholders: PreparedProjectBotRow[] = [];
  for (const bot of bots) {
    if (bot.projectId !== project.projectId || bot.enabled === false || bot.archived || isExpertSubagentBot(bot)) continue;
    if (activeBotIds.has(bot.botId)) continue;
    placeholders.push({
      kind: "project-bot",
      nodeId,
      nodeOnline,
      bot,
      sortAt: bot.updatedAt ?? bot.createdAt,
    });
  }
  return placeholders;
}

export function mergeAndSortProjectItems<
  TThread extends { t: { threadId: string; lastActivityAt: string; pinned?: boolean } },
>(
  sortedThreadRows: readonly TThread[],
  botPlaceholders: readonly PreparedProjectBotRow[],
): SidebarProjectItem<TThread>[] {
  if (!botPlaceholders.length) {
    return sortedThreadRows.map((row) => ({ kind: "thread", row }));
  }
  const pinned: SidebarProjectItem<TThread>[] = [];
  const unpinned: SidebarProjectItem<TThread>[] = [];
  for (const row of sortedThreadRows) {
    if (row.t.pinned) pinned.push({ kind: "thread", row });
    else unpinned.push({ kind: "thread", row });
  }
  for (const placeholder of botPlaceholders) {
    unpinned.push(placeholder);
  }
  unpinned.sort((a, b) => {
    const aTime = a.kind === "thread" ? a.row.t.lastActivityAt : a.sortAt;
    const bTime = b.kind === "thread" ? b.row.t.lastActivityAt : b.sortAt;
    if (bTime > aTime) return 1;
    if (bTime < aTime) return -1;
    const aId = a.kind === "thread" ? a.row.t.threadId : `bot:${a.bot.botId}`;
    const bId = b.kind === "thread" ? b.row.t.threadId : `bot:${b.bot.botId}`;
    if (aId > bId) return 1;
    if (aId < bId) return -1;
    return 0;
  });
  return [...pinned, ...unpinned];
}

export const SidebarProjectBotRow = memo(function SidebarProjectBotRow({
  nodeId,
  bot,
  sortAt,
  relTime,
  chatActiveStore,
  onOpen,
}: {
  nodeId: string;
  bot: BotRecord;
  sortAt: string;
  relTime: string;
  chatActiveStore: { get: () => boolean; subscribe: (listener: () => void) => () => void };
  onOpen: (nodeId: string, botId: string) => void;
}) {
  const isSelectedBotDraft = useWorkbench(
    (s) => s.draftBotChat?.nodeId === nodeId && s.draftBotChat?.botId === bot.botId && !s.draftChat,
  );
  const [chatViewActive, setChatViewActive] = useState(() => chatActiveStore.get());
  useLayoutEffect(() => {
    if (!isSelectedBotDraft) return;
    setChatViewActive(chatActiveStore.get());
    return chatActiveStore.subscribe(() => setChatViewActive(chatActiveStore.get()));
  }, [isSelectedBotDraft, chatActiveStore]);
  const isCurrent = isSelectedBotDraft && chatViewActive;

  return (
    <div className="group/row relative flex items-center">
      <button
        type="button"
        data-bot-id={bot.botId}
        data-project-bot-row="true"
        onClick={() => onOpen(nodeId, bot.botId)}
        aria-current={isCurrent ? "page" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
      >
        <Bot size={13.5} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span
          title={bot.name}
          className={cn(
            "min-w-0 flex-1 truncate text-[12.5px] leading-snug tracking-[0.005em]",
            isCurrent ? "font-medium text-foreground" : "font-normal text-foreground/85",
          )}
        >
          {bot.name}
        </span>
        <span className="shrink-0 rounded bg-accent/80 px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
          助手
        </span>
        <span
          title={formatTime(sortAt)}
          className="num shrink-0 text-right text-[11px] text-muted-foreground/70"
        >
          {relTime}
        </span>
      </button>
    </div>
  );
});
