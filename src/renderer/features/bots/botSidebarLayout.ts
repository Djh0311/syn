import { normalizeBrandId } from "../../../shared/brandCatalog";
import {
  isExpertSubagentBot,
  isProjectAssistantGroupBot,
  isProtectedBotRecord,
  isRolloverRetiredThread,
} from "../../../shared/contracts/botLifecycle";
import { MASTER_ASSISTANT_BOT_ID } from "../../../shared/contracts/mascot";
import type { BotRecord, ProjectRecord, ThreadRecord } from "../../../shared/protocol";
import { isPlainObject, isStringArray } from "../../store/persistedState";
import type { NodeView } from "../../store/workbenchStore";
import { resolveTriggerModelDisplay } from "../../widgets/ChatCore/ModelPicker";

export const BOT_SIDEBAR_LAYOUT_STORAGE_KEY = "syn-ui:bot-sidebar-layout:v1";

export interface BotSidebarGroup {
  id: string;
  name: string;
  collapsed?: boolean;
}

export interface BotSidebarLayoutState {
  /** Persisted fixed order of project bot keys (`${nodeId}:${botId}`) across all nodes. */
  order: string[];
  /** Project bot keys pinned into the top "核心与自定义助手" section. */
  pinnedKeys: string[];
  /** User-defined collapsible groups for project bots, in display order. */
  groups: BotSidebarGroup[];
  /** Map from project bot key (`${nodeId}:${botId}`) to group ID. Missing means ungrouped. */
  groupByBotKey: Record<string, string>;
}

export const DEFAULT_BOT_SIDEBAR_LAYOUT: BotSidebarLayoutState = {
  order: [],
  pinnedKeys: [],
  groups: [],
  groupByBotKey: {},
};

export interface SortableBotRowShape {
  node: { config: { nodeId: string } };
  bot: { botId: string; name: string; createdAt?: string };
  isDisabled: boolean;
}

export interface ProjectBotGroupView<T> {
  group: BotSidebarGroup;
  bots: T[];
}

export interface BotSidebarView<T> {
  /** Core & custom bots plus pinned project bots (with master assistant always first). */
  topBots: T[];
  /** Keys of pinned project bots currently visible in `topBots`. */
  pinnedKeySet: ReadonlySet<string>;
  /** Custom collapsible groups with their visible unpinned project bots in fixed order. */
  groupedProjectBots: ProjectBotGroupView<T>[];
  /** Visible unpinned project bots not assigned to any existing group, in fixed order. */
  ungroupedProjectBots: T[];
  /** Total visible unpinned project bot count. */
  unpinnedProjectCount: number;
}

/** Stable cross-machine key for a bot row so multi-node bots never collide. */
export function botSidebarKey(nodeId: string, botId: string): string {
  return `${nodeId}:${botId}`;
}

function isBotSidebarGroup(value: unknown): value is BotSidebarGroup {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !value.id.trim()) return false;
  if (typeof value.name !== "string" || !value.name.trim()) return false;
  if (value.collapsed !== undefined && typeof value.collapsed !== "boolean") return false;
  return true;
}

/** Runtime validator for persisted sidebar layout state. */
export function isBotSidebarLayoutState(value: unknown): value is BotSidebarLayoutState {
  if (!isPlainObject(value)) return false;
  if (!isStringArray(value.order)) return false;
  if (!isStringArray(value.pinnedKeys)) return false;
  if (!Array.isArray(value.groups) || !value.groups.every(isBotSidebarGroup)) return false;
  if (!isPlainObject(value.groupByBotKey)) return false;
  if (!Object.values(value.groupByBotKey).every((v) => typeof v === "string")) return false;
  return true;
}

/**
 * Deterministic initial comparator for project bots:
 * enabled first, then `createdAt` ascending, then name, then `${nodeId}:${botId}`.
 * Deliberately never uses `updatedAt` or `lastActivityAt` so active bots stay in place.
 */
export function compareStableProjectBots<T extends SortableBotRowShape>(a: T, b: T): number {
  const disabledDiff = (a.isDisabled ? 1 : 0) - (b.isDisabled ? 1 : 0);
  if (disabledDiff !== 0) return disabledDiff;
  const createdDiff = (a.bot.createdAt ?? "").localeCompare(b.bot.createdAt ?? "");
  if (createdDiff !== 0) return createdDiff;
  const nameDiff = a.bot.name.localeCompare(b.bot.name);
  if (nameDiff !== 0) return nameDiff;
  return botSidebarKey(a.node.config.nodeId, a.bot.botId).localeCompare(
    botSidebarKey(b.node.config.nodeId, b.bot.botId),
  );
}

/**
 * Orders project bots by saved fixed order first, appending newly-seen bots at the end
 * using the stable initial comparator.
 */
export function resolveOrderedProjectBots<T extends SortableBotRowShape>(
  bots: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (bots.length <= 1) return [...bots];
  const byKey = new Map<string, T>();
  for (const item of bots) {
    byKey.set(botSidebarKey(item.node.config.nodeId, item.bot.botId), item);
  }
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const key of savedOrder) {
    if (seen.has(key)) continue;
    const item = byKey.get(key);
    if (!item) continue;
    seen.add(key);
    ordered.push(item);
  }
  const unseen: T[] = [];
  for (const item of bots) {
    const key = botSidebarKey(item.node.config.nodeId, item.bot.botId);
    if (seen.has(key)) continue;
    seen.add(key);
    unseen.push(item);
  }
  unseen.sort(compareStableProjectBots);
  return [...ordered, ...unseen];
}

/**
 * Appends any newly encountered project bot keys to `state.order` while preserving
 * existing keys (including temporarily hidden/filtered nodes).
 */
export function syncKnownProjectBotOrder(
  state: BotSidebarLayoutState,
  orderedKeys: readonly string[],
): BotSidebarLayoutState {
  if (!orderedKeys.length) return state;
  const existing = new Set(state.order);
  const additions: string[] = [];
  for (const key of orderedKeys) {
    if (!key || existing.has(key)) continue;
    existing.add(key);
    additions.push(key);
  }
  if (!additions.length) return state;
  return { ...state, order: [...state.order, ...additions] };
}

/**
 * Reorders a visible subset (e.g. one group, ungrouped list, or one filtered node)
 * by filling only the slots previously occupied by that subset so all hidden/other keys
 * keep their exact relative positions.
 */
export function reorderSubsetInOrder(
  fullOrder: readonly string[],
  nextSubsetOrder: readonly string[],
): string[] {
  if (nextSubsetOrder.length <= 1) return [...fullOrder];
  const base: string[] = [];
  const baseSeen = new Set<string>();
  for (const key of fullOrder) {
    if (baseSeen.has(key)) continue;
    baseSeen.add(key);
    base.push(key);
  }
  const dedupSubset: string[] = [];
  const subsetSet = new Set<string>();
  for (const key of nextSubsetOrder) {
    if (subsetSet.has(key)) continue;
    subsetSet.add(key);
    dedupSubset.push(key);
    if (!baseSeen.has(key)) {
      baseSeen.add(key);
      base.push(key);
    }
  }
  let cursor = 0;
  return base.map((key) => (subsetSet.has(key) ? dedupSubset[cursor++] : key));
}

export function reorderProjectBotsInLayout(
  state: BotSidebarLayoutState,
  nextSubsetOrder: readonly string[],
): BotSidebarLayoutState {
  const nextOrder = reorderSubsetInOrder(state.order, nextSubsetOrder);
  return { ...state, order: nextOrder };
}

export function togglePinProjectBot(
  state: BotSidebarLayoutState,
  botKey: string,
): BotSidebarLayoutState {
  if (!botKey) return state;
  const isPinned = state.pinnedKeys.includes(botKey);
  const pinnedKeys = isPinned
    ? state.pinnedKeys.filter((k) => k !== botKey)
    : [...state.pinnedKeys, botKey];
  return { ...state, pinnedKeys };
}

let groupSeq = 0;

function nextGroupId(existingGroups: readonly BotSidebarGroup[]): string {
  const taken = new Set(existingGroups.map((g) => g.id));
  let id = "";
  do {
    groupSeq += 1;
    id = `grp-${Date.now().toString(36)}-${groupSeq.toString(36)}`;
  } while (taken.has(id));
  return id;
}

export function createProjectBotGroup(
  state: BotSidebarLayoutState,
  rawName: string,
  assignBotKey?: string,
): { state: BotSidebarLayoutState; group: BotSidebarGroup } | null {
  const name = rawName.trim();
  if (!name) return null;
  const group: BotSidebarGroup = { id: nextGroupId(state.groups), name, collapsed: false };
  const groupByBotKey = assignBotKey
    ? { ...state.groupByBotKey, [assignBotKey]: group.id }
    : state.groupByBotKey;
  return {
    group,
    state: {
      ...state,
      groups: [...state.groups, group],
      groupByBotKey,
    },
  };
}

export function renameProjectBotGroup(
  state: BotSidebarLayoutState,
  groupId: string,
  rawName: string,
): BotSidebarLayoutState | null {
  const name = rawName.trim();
  if (!name) return null;
  if (!state.groups.some((g) => g.id === groupId)) return null;
  return {
    ...state,
    groups: state.groups.map((g) => (g.id === groupId ? { ...g, name } : g)),
  };
}

/** Deletes a group without deleting any bots; bots in that group return to ungrouped. */
export function deleteProjectBotGroup(
  state: BotSidebarLayoutState,
  groupId: string,
): BotSidebarLayoutState {
  if (!state.groups.some((g) => g.id === groupId)) return state;
  const groups = state.groups.filter((g) => g.id !== groupId);
  const groupByBotKey: Record<string, string> = {};
  for (const [botKey, assignedId] of Object.entries(state.groupByBotKey)) {
    if (assignedId !== groupId) groupByBotKey[botKey] = assignedId;
  }
  return { ...state, groups, groupByBotKey };
}

export function toggleCollapseProjectBotGroup(
  state: BotSidebarLayoutState,
  groupId: string,
): BotSidebarLayoutState {
  if (!state.groups.some((g) => g.id === groupId)) return state;
  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === groupId ? { ...g, collapsed: !g.collapsed } : g,
    ),
  };
}

export function reorderProjectBotGroups(
  state: BotSidebarLayoutState,
  nextGroupIds: readonly string[],
): BotSidebarLayoutState {
  if (state.groups.length <= 1) return state;
  const byId = new Map(state.groups.map((g) => [g.id, g]));
  const ordered: BotSidebarGroup[] = [];
  const seen = new Set<string>();
  for (const id of nextGroupIds) {
    if (seen.has(id)) continue;
    const g = byId.get(id);
    if (!g) continue;
    seen.add(id);
    ordered.push(g);
  }
  for (const g of state.groups) {
    if (!seen.has(g.id)) ordered.push(g);
  }
  return { ...state, groups: ordered };
}

export function moveProjectBotToGroup(
  state: BotSidebarLayoutState,
  botKey: string,
  groupId: string | null,
): BotSidebarLayoutState {
  if (!botKey) return state;
  if (groupId === null) {
    if (!(botKey in state.groupByBotKey)) return state;
    const nextMap = { ...state.groupByBotKey };
    delete nextMap[botKey];
    return { ...state, groupByBotKey: nextMap };
  }
  if (!state.groups.some((g) => g.id === groupId)) return state;
  if (state.groupByBotKey[botKey] === groupId) return state;
  return {
    ...state,
    groupByBotKey: { ...state.groupByBotKey, [botKey]: groupId },
  };
}

/**
 * Computes the sidebar view model:
 * - Top section ("核心与自定义助手"): enabled master assistant(s) first, then pinned project bots,
 *   then remaining core & custom bots.
 * - Project section ("项目助手"): custom groups in user order + ungrouped bots, all in fixed order.
 */
export function buildBotSidebarView<T extends SortableBotRowShape>(
  coreBots: readonly T[],
  projectBots: readonly T[],
  layout: BotSidebarLayoutState,
): BotSidebarView<T> {
  const orderedProject = resolveOrderedProjectBots(projectBots, layout.order);
  const pinnedConfigured = new Set(layout.pinnedKeys);
  const pinnedByKey = new Map<string, T>();
  const unpinnedOrdered: T[] = [];

  for (const item of orderedProject) {
    const key = botSidebarKey(item.node.config.nodeId, item.bot.botId);
    if (pinnedConfigured.has(key)) pinnedByKey.set(key, item);
    else unpinnedOrdered.push(item);
  }

  const pinnedProjectBots: T[] = [];
  const pinnedKeySet = new Set<string>();
  for (const key of layout.pinnedKeys) {
    if (pinnedKeySet.has(key)) continue;
    const item = pinnedByKey.get(key);
    if (!item) continue;
    pinnedKeySet.add(key);
    pinnedProjectBots.push(item);
  }

  const enabledMasterBots = coreBots.filter(
    (item) => item.bot.botId === MASTER_ASSISTANT_BOT_ID && !item.isDisabled,
  );
  const otherCoreBots = coreBots.filter(
    (item) => !(item.bot.botId === MASTER_ASSISTANT_BOT_ID && !item.isDisabled),
  );
  const topBots = [...enabledMasterBots, ...pinnedProjectBots, ...otherCoreBots];

  const validGroupIds = new Set(layout.groups.map((g) => g.id));
  const buckets = new Map<string, T[]>();
  for (const g of layout.groups) buckets.set(g.id, []);
  const ungroupedProjectBots: T[] = [];

  for (const item of unpinnedOrdered) {
    const key = botSidebarKey(item.node.config.nodeId, item.bot.botId);
    const assignedGroupId = layout.groupByBotKey[key];
    if (assignedGroupId && validGroupIds.has(assignedGroupId)) {
      buckets.get(assignedGroupId)!.push(item);
    } else {
      ungroupedProjectBots.push(item);
    }
  }

  const groupedProjectBots: ProjectBotGroupView<T>[] = layout.groups.map((group) => ({
    group,
    bots: buckets.get(group.id) ?? [],
  }));

  return {
    topBots,
    pinnedKeySet,
    groupedProjectBots,
    ungroupedProjectBots,
    unpinnedProjectCount: unpinnedOrdered.length,
  };
}

const GENERIC_THREAD_TITLES = new Set(["新对话", "未命名对话", "new chat", "untitled"]);

function isRedundantBotThreadTitle(
  threadTitle: string | null | undefined,
  botName: string,
  projectName?: string,
): boolean {
  const cleanTitle = (threadTitle ?? "").trim();
  if (!cleanTitle) return true;
  const lowerTitle = cleanTitle.toLowerCase();
  if (GENERIC_THREAD_TITLES.has(lowerTitle) || cleanTitle.includes("项目助手")) return true;
  const lowerBot = botName.trim().toLowerCase();
  if (lowerBot && (lowerTitle === lowerBot || lowerTitle.startsWith(lowerBot) || lowerBot.startsWith(lowerTitle))) {
    return true;
  }
  const lowerProj = (projectName ?? "").trim().toLowerCase();
  return Boolean(lowerProj && lowerTitle === lowerProj);
}

export interface PreparedBotRow {
  node: NodeView;
  bot: BotRecord;
  thread?: ThreadRecord;
  updatedAt: string;
  isDisabled: boolean;
  isProtected: boolean;
  isProjectGroup: boolean;
  statusLabel: string | null;
  statusClass?: string;
  previewLine: string;
  previewTitle?: string;
  previewIsError: boolean;
}

function buildPreparedBotRow(
  node: NodeView,
  bot: BotRecord,
  projectsById: ReadonlyMap<string, ProjectRecord>,
): PreparedBotRow {
  const thread =
    node.snapshot?.threads.find(
      (t) => t.threadId === bot.activeThreadId && t.originKind !== "room" && !isRolloverRetiredThread(t),
    ) ??
    node.snapshot?.threads
      .filter(
        (t) =>
          t.botId === bot.botId &&
          t.originKind !== "room" &&
          !t.archived &&
          !isRolloverRetiredThread(t),
      )
      .sort((a, z) => z.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  const entry = node.snapshot?.entries.find((e) => e.id === bot.entryId);
  const modelDisp = entry ? resolveTriggerModelDisplay(entry, bot.modelId ?? "") : undefined;
  const modelText =
    modelDisp && !modelDisp.unavailable ? modelDisp.name : entry?.label ?? bot.entryId;
  const isDisabled = bot.enabled === false;
  const isRunning = bot.status === "running" || thread?.status === "running";
  const isWaiting = thread?.status === "waiting_approval";
  const isError = bot.status === "error";
  const statusLabel = isDisabled
    ? isWaiting
      ? "待办"
      : isRunning
        ? "运行"
        : null
    : isError
      ? "异常"
      : isWaiting
        ? "待办"
        : isRunning
          ? "运行"
          : null;
  const statusClass =
    !isDisabled && isError
      ? "bg-destructive/12 text-destructive"
      : isWaiting
        ? "bg-warn/12 text-warn"
        : isRunning
          ? "bg-ok/15 text-ok"
          : undefined;
  const project = bot.projectId ? projectsById.get(bot.projectId) : undefined;
  const isProjectGroup = isProjectAssistantGroupBot(bot, projectsById);
  const isProtected = isProtectedBotRecord(bot, projectsById);
  const customTitle =
    thread?.title && !isRedundantBotThreadTitle(thread.title, bot.name, project?.name)
      ? thread.title.trim()
      : undefined;
  let previewLine = "";
  let previewTitle: string | undefined;
  let previewIsError = false;
  if (!isDisabled && isError) {
    previewLine = "上次执行失败";
    const rawErr = bot.lastError?.trim().replace(/\s+/g, " ");
    previewTitle = rawErr ? `上次执行失败：${rawErr}` : "上次执行失败";
    previewIsError = true;
  } else if (isWaiting) {
    previewLine = "等你确认";
  } else if (isRunning) {
    previewLine = customTitle ? `正在处理 · ${customTitle}` : "正在处理中";
    previewTitle = modelText ? `${previewLine} · ${modelText}` : previewLine;
  } else if (isDisabled) {
    previewLine = "已停用";
    previewTitle = modelText ? `已停用（${modelText}）` : "已停用";
  } else {
    previewLine = customTitle || "随时待命";
    previewTitle = modelText ? `${previewLine} · ${modelText}` : previewLine;
  }
  return {
    node,
    bot,
    thread,
    updatedAt: thread?.lastActivityAt ?? bot.updatedAt ?? bot.createdAt,
    isDisabled,
    isProtected,
    isProjectGroup,
    statusLabel,
    statusClass,
    previewLine,
    previewTitle,
    previewIsError,
  };
}

export function partitionVisibleBots(scopedNodes: readonly NodeView[]): {
  all: PreparedBotRow[];
  coreBots: PreparedBotRow[];
  projectBots: PreparedBotRow[];
  distinctNodeCount: number;
} {
  const coreBots: PreparedBotRow[] = [];
  const projectBots: PreparedBotRow[] = [];
  const nodeIdsWithBots = new Set<string>();

  for (const node of scopedNodes) {
    const snap = node.snapshot;
    if (!snap) continue;
    const projectsById = new Map<string, ProjectRecord>();
    for (const p of snap.projects ?? []) projectsById.set(p.projectId, p);
    for (const bot of snap.bots ?? []) {
      if (bot.archived === true) continue;
      if (isExpertSubagentBot(bot)) continue;
      if (bot.projectId && projectsById.get(bot.projectId)?.archived === true) continue;
      const prepared = buildPreparedBotRow(node, bot, projectsById);
      nodeIdsWithBots.add(node.config.nodeId);
      if (prepared.isProjectGroup) projectBots.push(prepared);
      else coreBots.push(prepared);
    }
  }

  coreBots.sort((a, b) => {
    const disabledDiff = (a.isDisabled ? 1 : 0) - (b.isDisabled ? 1 : 0);
    if (disabledDiff !== 0) return disabledDiff;
    const masterDiff =
      (b.bot.botId === MASTER_ASSISTANT_BOT_ID ? 1 : 0) -
      (a.bot.botId === MASTER_ASSISTANT_BOT_ID ? 1 : 0);
    if (masterDiff !== 0) return masterDiff;
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.bot.name.localeCompare(b.bot.name);
  });

  projectBots.sort(compareStableProjectBots);

  return {
    all: [...coreBots, ...projectBots],
    coreBots,
    projectBots,
    distinctNodeCount: nodeIdsWithBots.size,
  };
}

export function buildDefaultModelByNode(nodes: readonly NodeView[]): Map<string, Record<string, string>> {
  const byNode = new Map<string, Record<string, string>>();
  for (const n of nodes) {
    const map: Record<string, string> = {};
    for (const entry of n.snapshot?.entries ?? []) {
      const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
      if (!candidate) continue;
      map[entry.id] = candidate;
      const canonical = normalizeBrandId(entry.id);
      if (canonical !== "unknown" && !map[canonical]) map[canonical] = candidate;
    }
    byNode.set(n.config.nodeId, map);
  }
  return byNode;
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}
