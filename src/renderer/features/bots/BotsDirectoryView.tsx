import { useMemo, useState } from "react";
import { Plus, Settings, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { formatRelativeTime } from "../../../shared/format";
import type { BotRecord } from "../../../shared/protocol";
import {
  deleteBot,
  errorLabel,
  openBotChat,
  useWorkbench,
} from "../../store/workbenchStore";
import { formatProjectDeviceShortLabel } from "../../widgets/AppShell/projectDeviceLabel";
import { ThreadBrandIcon } from "../../widgets/BrandIcons";
import {
  BotEditorForm,
  isBotNodeFilter,
  matchesBotNodeFilter,
  snapshotBotRecipeBeforeDelete,
  type BotEditor,
  type BotNodeFilter,
} from "../../widgets/BotEditorForm";
import { partitionVisibleBots, type PreparedBotRow } from "./BotSidebarPane";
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
  const defaultModelByNode = useMemo(() => {
    const byNode = new Map<string, Record<string, string>>();
    for (const n of Object.values(allNodes)) {
      if (n.status !== "online" || !n.snapshot) continue;
      const map: Record<string, string> = {};
      for (const entry of n.snapshot.entries ?? []) {
        const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
        if (!candidate) continue;
        map[entry.id] = candidate;
        const canonical = normalizeBrandId(entry.id);
        if (canonical !== "unknown" && !map[canonical]) map[canonical] = candidate;
      }
      byNode.set(n.config.nodeId, map);
    }
    return byNode;
  }, [allNodes]);
  const visibleBots = partitionVisibleBots(scopedNodes);
  const botRows = visibleBots.all;
  const showBotDeviceBadge =
    nodeFilter === "all" && scopedNodes.length > 1 && visibleBots.distinctNodeCount > 1;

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

  function renderDirectoryRow(item: PreparedBotRow) {
    const { node, bot, updatedAt, isDisabled, isProtected, statusLabel, statusClass, previewLine, previewIsError } = item;
    const nodeId = node.config.nodeId;
    const deviceShortLabel = showBotDeviceBadge
      ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind)
      : "";

    return (
      <div
        key={`${nodeId}:${bot.botId}`}
        data-testid="bots-view-row"
        className={cn(
          "group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-accent/40",
          isDisabled && "opacity-65",
        )}
      >
        <button
          type="button"
          onClick={() => handleOpenBot(nodeId, bot.botId)}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          <ThreadBrandIcon
            entryId={bot.entryId}
            modelId={bot.modelId}
            defaultModelByEntry={defaultModelByNode.get(nodeId)}
            className="size-4 shrink-0"
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                {bot.name}
              </span>
              {statusLabel && <Tag className={cn("shrink-0 px-1.5 py-0 text-[10px]", statusClass)}>{statusLabel}</Tag>}
              {deviceShortLabel && <Tag className="shrink-0 px-1.5 py-0 text-[10px]">{deviceShortLabel}</Tag>}
              <span className="num ml-auto shrink-0 text-[11px] text-muted-foreground">
                {formatRelativeTime(updatedAt)}
              </span>
            </div>
            <p
              title={previewLine}
              className={cn(
                "h-4 truncate text-[11.5px] leading-4",
                previewIsError ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {previewLine}
            </p>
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
          {!isProtected && (
            <button
              type="button"
              aria-label={`删除助手 ${bot.name}`}
              title={`删除助手「${bot.name}」`}
              onClick={() => void handleDeleteBot(nodeId, bot)}
              className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>
    );
  }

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
          <div className="space-y-4">
            {visibleBots.coreBots.length > 0 && (
              <section data-testid="bots-view-group-core" className="space-y-2" aria-label="核心与自定义助手">
                <div className="flex items-center justify-between px-0.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground/85">核心与自定义助手</span>
                  <span className="num">{visibleBots.coreBots.length} 项</span>
                </div>
                <Card className="divide-y divide-border/60 overflow-hidden">
                  {visibleBots.coreBots.map(renderDirectoryRow)}
                </Card>
              </section>
            )}
            {visibleBots.projectBots.length > 0 && (
              <section data-testid="bots-view-group-project" className="space-y-2" aria-label="项目助手">
                <div className="flex items-center justify-between px-0.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground/85">项目助手</span>
                  <span className="num">{visibleBots.projectBots.length} 项</span>
                </div>
                <Card className="divide-y divide-border/60 overflow-hidden">
                  {visibleBots.projectBots.map(renderDirectoryRow)}
                </Card>
              </section>
            )}
          </div>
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
