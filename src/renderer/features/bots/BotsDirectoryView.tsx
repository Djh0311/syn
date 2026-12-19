import { useState } from "react";
import { Plus, Settings, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { formatRelativeTime } from "../../../shared/format";
import type { BotRecord } from "../../../shared/protocol";
import {
  deleteBot,
  errorLabel,
  openBotChat,
  useWorkbench,
} from "../../store/workbenchStore";
import { ThreadBrandIcon } from "../../widgets/BrandIcons";
import {
  BotEditorForm,
  isBotNodeFilter,
  matchesBotNodeFilter,
  snapshotBotRecipeBeforeDelete,
  type BotEditor,
  type BotNodeFilter,
} from "../../widgets/BotEditorForm";
import { resolveTriggerModelDisplay } from "../../widgets/ChatCore/ModelPicker";
import { Btn, Card, EmptyState, PageHeader, PageShell, PageSubBar, Seg, Tag, cn, useUiPersistedState } from "../../ui";

export { matchesBotNodeFilter, type BotNodeFilter };

export function BotsDirectoryView({
  onSelectBot,
  onCreateBot,
}: {
  onSelectBot?: (nodeId: string, botId: string) => void;
  onSelectSchedule?: (nodeId: string, scheduleId: string) => void;
  onCreateBot?: () => void;
  onCreateSchedule?: () => void;
}) {
  const allNodes = useWorkbench((s) => s.nodes);
  const onlineNodes = Object.values(allNodes).filter((n) => n.status === "online" && n.snapshot);
  const [nodeFilter, setNodeFilter] = useUiPersistedState<BotNodeFilter>(
    "syn-ui:bots-page-node-filter",
    "all",
    isBotNodeFilter,
  );
  const [editor, setEditor] = useState<BotEditor>();

  const scopedNodes = onlineNodes.filter((n) => matchesBotNodeFilter(n, nodeFilter));
  const multiNode = onlineNodes.length > 1;
  const botRows = scopedNodes.flatMap((node) =>
    (node.snapshot?.bots ?? []).map((bot) => ({ node, bot })),
  );

  function handleOpenBot(nodeId: string, botId: string) {
    if (onSelectBot) onSelectBot(nodeId, botId);
    else void openBotChat(nodeId, botId);
  }

  function handleNewBot() {
    if (onCreateBot) onCreateBot();
    else setEditor({ kind: "bot" });
  }

  async function handleDeleteBot(nodeId: string, bot: BotRecord) {
    try {
      await snapshotBotRecipeBeforeDelete(nodeId, bot);
      await deleteBot(nodeId, bot.botId);
      toast.success(`已将助手「${bot.name}」移入回收站`, {
        description: "配方已进 30 天回收站，历史对话已保留",
      });
    } catch (e) {
      toast.error(errorLabel(e));
    }
  }

  const filterEmpty = onlineNodes.length > 0 && scopedNodes.length === 0;

  return (
    <>
      <PageShell
        data-testid="bots-view"
        className="text-[13px]"
        contentClassName="space-y-4 px-5 py-3"
        header={<PageHeader title="助手" sub={botRows.length ? `${botRows.length} 个助手` : undefined} />}
        subBar={
          <PageSubBar
            left={
              <Seg<BotNodeFilter>
                value={nodeFilter}
                onChange={setNodeFilter}
                options={[
                  { v: "all", l: "全部" },
                  { v: "wsl", l: "WSL" },
                  { v: "mac", l: "Mac" },
                ]}
              />
            }
            right={
              <Btn size="xs" variant="solid" disabled={!onlineNodes.length} onClick={handleNewBot}>
                <Plus size={12} />
                新建助手
              </Btn>
            }
          />
        }
      >
        {!onlineNodes.length ? (
          <Card>
            <EmptyState
              title="没有在线机器"
              hint="连接一台 Mac 或 WSL 机器后，即可查看并管理你的助手。"
            />
          </Card>
        ) : filterEmpty ? (
          <Card>
            <EmptyState
              title={`当前没有在线的 ${nodeFilter === "mac" ? "Mac" : "WSL"} 节点`}
              hint="可切换到「全部」查看其他在线机器上的助手。"
              action={
                <Btn size="xs" variant="outline" onClick={() => setNodeFilter("all")}>
                  查看全部节点
                </Btn>
              }
            />
          </Card>
        ) : !botRows.length ? (
          <Card>
            <EmptyState
              title="还没有助手"
              hint="创建一个持续陪伴或单次独立的 AI 助手，像日常对话一样随时调用。"
              action={
                <Btn size="xs" variant="solid" onClick={handleNewBot}>
                  <Plus size={12} />
                  新建助手
                </Btn>
              }
            />
          </Card>
        ) : (
          <section className="space-y-2" aria-label="助手列表">
            <div className="flex items-center justify-between px-0.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground/85">助手</span>
              <span className="num">{botRows.length} 项</span>
            </div>
            <Card className="divide-y divide-border/60 overflow-hidden">
              {botRows.map(({ node, bot }) => {
                const nodeId = node.config.nodeId;
                const activeThread =
                  node.snapshot?.threads.find((t) => t.threadId === bot.activeThreadId && t.originKind !== "room") ??
                  node.snapshot?.threads
                    .filter((t) => t.botId === bot.botId && t.originKind !== "room")
                    .sort((a, z) => z.lastActivityAt.localeCompare(a.lastActivityAt))[0];
                const entry = node.snapshot?.entries.find((e) => e.id === bot.entryId);
                const modelDisp = bot.modelId && entry ? resolveTriggerModelDisplay(entry, bot.modelId) : undefined;
                const modelText = modelDisp && !modelDisp.unavailable ? modelDisp.name : entry?.label ?? bot.entryId;
                const isRunning = bot.status === "running" || activeThread?.status === "running";
                const isWaiting = activeThread?.status === "waiting_approval";
                const isError = bot.status === "error";
                const statusLabel = isError
                  ? "异常"
                  : isWaiting
                    ? "待处理"
                    : isRunning
                      ? "运行中"
                      : bot.mode === "persistent"
                        ? "持续"
                        : "单次";
                const statusClass = isError
                  ? "bg-destructive/12 text-destructive"
                  : isWaiting
                    ? "bg-warn/12 text-warn"
                    : isRunning
                      ? "bg-ok/15 text-ok"
                      : undefined;
                const updatedAt = activeThread?.lastActivityAt ?? bot.updatedAt ?? bot.createdAt;
                const previewLine =
                  isError && bot.lastError
                    ? bot.lastError
                    : activeThread?.title
                      ? `最近对话：${activeThread.title}`
                      : `${modelText} · ${bot.mode === "persistent" ? "持续记忆上下文，随时对话调用" : "每次独立会话执行任务"}`;

                return (
                  <div
                    key={`${nodeId}:${bot.botId}`}
                    data-testid="bots-view-row"
                    className="group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-accent/40"
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenBot(nodeId, bot.botId)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <ThreadBrandIcon entryId={bot.entryId} modelId={bot.modelId} className="size-4 shrink-0" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                            {bot.name}
                          </span>
                          <Tag className={cn("shrink-0 text-[10px]", statusClass)}>{statusLabel}</Tag>
                          {multiNode && <Tag className="shrink-0 text-[10px]">{node.config.label}</Tag>}
                          <span className="num ml-auto shrink-0 text-[11px] text-muted-foreground">
                            {formatRelativeTime(updatedAt)}
                          </span>
                        </div>
                        <p className="h-4 truncate text-[11.5px] leading-4 text-muted-foreground">{previewLine}</p>
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-1 opacity-75 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={`编辑助手 ${bot.name}`}
                        title={`编辑「${bot.name}」配方`}
                        onClick={() => setEditor({ kind: "bot", nodeId, bot })}
                        className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <Settings size={13} />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除助手 ${bot.name}`}
                        title={`删除助手「${bot.name}」`}
                        onClick={() => void handleDeleteBot(nodeId, bot)}
                        className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </Card>
          </section>
        )}
      </PageShell>

      {editor && (
        <BotEditorForm
          key={`bot:${editor.nodeId ?? ""}:${editor.kind === "bot" ? (editor.bot?.botId ?? "new") : "new"}`}
          editor={editor}
          close={() => setEditor(undefined)}
        />
      )}
    </>
  );
}
