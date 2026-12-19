import path from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { z } from "zod";
import { atomic, readJsonWithStatus } from "../../infra/gateway/storage";
import {
  AGENT_UPDATES_HISTORY_MAX_BYTES,
  AGENT_UPDATES_HISTORY_MAX_ITEMS,
  AgentUpdatesCheckInput,
  AgentUpdatesPolicySetInput,
  AgentUpdatesStatusInput,
  AgentUpdatesUpgradeInput,
  AgentUpgradeHistoryEntry,
  AgentUpgradePolicy,
  LENNY_VENDOR_SAFE_NOTE,
  MANAGED_AGENT_METADATA,
  ManagedAgentId,
  createDefaultAgentUpgradePolicy,
  type AgentUpdateItem,
  type AgentUpdatesSnapshot,
  type AgentUpdatesUpgradeResult,
  type AgentUpdatesUpgradeSkipped,
  type ManagedAgentUpgradeTrigger,
} from "../../shared/contracts/agentUpdates";
import type { CapabilityDefinition } from "../capabilityRegistry";
import {
  checkAllManagedAgents,
  detectLocalVersion,
  detectManagedAgentBinary,
  upgradeManagedAgent,
  type AgentCatalogDeps,
} from "./agentUpdateCatalog";

export interface ActivityState {
  activeThreads: number;
  activeJobs: number;
  reasons: string[];
}

export interface AgentAutoUpdaterOptions {
  dataDir: string;
  getActivityState: () => ActivityState;
  catalogDeps?: AgentCatalogDeps;
  checkAllImpl?: (
    deps: AgentCatalogDeps & { lockedIds?: ReadonlySet<string>; agentIds?: readonly ManagedAgentId[] },
  ) => Promise<AgentUpdateItem[]>;
  upgradeOneImpl?: (
    id: ManagedAgentId,
    deps: AgentCatalogDeps & { targetVersion?: string | null },
  ) => ReturnType<typeof upgradeManagedAgent>;
  onUpdated?: (upgradedAgentIds?: ManagedAgentId[]) => unknown;
  notify?: (msg: { level: "info" | "warn" | "error"; title: string; message: string }) => unknown;
  now?: () => Date;
}

const VALID_AGENT_IDS = new Set<string>(ManagedAgentId.options);

function boundHistory(entries: AgentUpgradeHistoryEntry[]): AgentUpgradeHistoryEntry[] {
  const trimmed = entries.slice(0, AGENT_UPDATES_HISTORY_MAX_ITEMS);
  while (trimmed.length > 0 && Buffer.byteLength(JSON.stringify(trimmed), "utf8") > AGENT_UPDATES_HISTORY_MAX_BYTES) {
    trimmed.pop();
  }
  return trimmed;
}

function normalizeLockedIds(rawIds: string[]): string[] {
  return [...new Set(rawIds.filter((id) => VALID_AGENT_IDS.has(id)))];
}

export class AgentAutoUpdater {
  private readonly policyFile: string;
  private readonly historyFile: string;
  private readonly itemsCache = new Map<ManagedAgentId, AgentUpdateItem>();
  private seedInFlight?: Promise<void>;
  private lastCheckedAt = "";
  private lastCheckedAtMs = 0;
  private upgrading = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly options: AgentAutoUpdaterOptions) {
    const gatewayDir = path.join(options.dataDir, "gateway");
    this.policyFile = path.join(gatewayDir, "agent-upgrade-policy.json");
    this.historyFile = path.join(gatewayDir, "agent-upgrade-history.json");
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  getPolicy(): AgentUpgradePolicy {
    const res = readJsonWithStatus<unknown>(this.policyFile, null);
    if (!res.ok) {
      console.warn("[agentAutoUpdater] 读取策略文件失败，使用默认策略:", res.error.message);
      return createDefaultAgentUpgradePolicy(this.now().toISOString());
    }
    if (res.missing || res.data === null) {
      return createDefaultAgentUpgradePolicy(this.now().toISOString());
    }
    const parsed = AgentUpgradePolicy.safeParse(res.data);
    if (!parsed.success) {
      console.warn("[agentAutoUpdater] 策略文件格式无效，使用默认策略:", parsed.error.message);
      return createDefaultAgentUpgradePolicy(this.now().toISOString());
    }
    return {
      ...parsed.data,
      lockedIds: normalizeLockedIds(parsed.data.lockedIds),
    };
  }

  setPolicy(input: AgentUpdatesPolicySetInput): AgentUpgradePolicy {
    const parsed = AgentUpdatesPolicySetInput.parse(input);
    const current = this.getPolicy();
    let lockedIds = [...current.lockedIds];

    if (parsed.lockedIds !== undefined) {
      lockedIds = normalizeLockedIds(parsed.lockedIds);
    }
    if (parsed.lockAgentId !== undefined && parsed.locked !== undefined) {
      const nextSet = new Set(lockedIds);
      if (parsed.locked) nextSet.add(parsed.lockAgentId);
      else nextSet.delete(parsed.lockAgentId);
      lockedIds = [...nextSet];
    }

    const next: AgentUpgradePolicy = {
      autoUpgradeEnabled: parsed.autoUpgradeEnabled ?? current.autoUpgradeEnabled,
      checkIntervalMinutes: parsed.checkIntervalMinutes ?? current.checkIntervalMinutes,
      lockedIds,
      updatedAt: this.now().toISOString(),
    };
    atomic(this.policyFile, JSON.stringify(next, null, 2), 0o600);
    return next;
  }

  getHistory(): AgentUpgradeHistoryEntry[] {
    const res = readJsonWithStatus<unknown>(this.historyFile, []);
    if (!res.ok) {
      console.warn("[agentAutoUpdater] 读取升级历史失败:", res.error.message);
      return [];
    }
    if (res.missing || !Array.isArray(res.data)) return [];
    const parsed = AgentUpgradeHistoryEntry.array().safeParse(res.data);
    if (!parsed.success) {
      console.warn("[agentAutoUpdater] 升级历史格式无效，返回空列表:", parsed.error.message);
      return [];
    }
    return parsed.data;
  }

  private appendHistory(entry: AgentUpgradeHistoryEntry): void {
    const current = this.getHistory();
    const bounded = boundHistory([entry, ...current]);
    atomic(this.historyFile, JSON.stringify(bounded, null, 2), 0o600);
  }

  private evaluateBusyState(): { busy: boolean; activeReason?: string } {
    if (this.upgrading) {
      return { busy: true, activeReason: "正在执行 Agent 升级" };
    }
    const state = this.options.getActivityState();
    const activeCount = state.activeThreads + state.activeJobs;
    if (activeCount <= 0) return { busy: false };
    const reason =
      state.reasons.filter(Boolean).join("；") ||
      `存在 ${state.activeThreads} 个活跃对话、${state.activeJobs} 个运行中任务`;
    return { busy: true, activeReason: reason };
  }

  private async buildLocalSeedItems(lockedSet: ReadonlySet<string>): Promise<AgentUpdateItem[]> {
    const deps = this.options.catalogDeps ?? {};
    const checkedAt = this.lastCheckedAt || this.now().toISOString();

    // Starting a CLI blocks the loop briefly. Stagger starts and limit live probes
    // even when multiple views request the first status snapshot together.
    const pending = MANAGED_AGENT_METADATA.values();
    const items: AgentUpdateItem[] = [];
    let nextTurn = Promise.resolve();
    const probe = async () => {
      for (const meta of pending) {
        nextTurn = nextTurn.then(() => yieldToLoop());
        await nextTurn;
        const detection = detectManagedAgentBinary(meta.id, deps);
        let currentVersion: string | null = null;
        if (detection.installed) {
          try {
            currentVersion = await detectLocalVersion(meta, detection, deps);
          } catch (err) {
            console.warn(`[agentAutoUpdater] 本地版本读取失败 (${meta.id}):`, err);
          }
        }
        const wrapperSafeNote = detection.wrapperSafeNote ?? meta.wrapperSafeNote;
        items.push({
          id: meta.id,
          family: meta.family,
          name: meta.name,
          kind: meta.kind,
          installed: detection.installed,
          ...(detection.binaryPath ? { binaryPath: detection.binaryPath } : {}),
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          locked: lockedSet.has(meta.id),
          checkedAt,
          ...(wrapperSafeNote ? { wrapperSafeNote } : {}),
        });
      }
    };
    await Promise.all([probe(), probe()]);
    return items;
  }

  private buildSnapshot(policy: AgentUpgradePolicy, history: AgentUpgradeHistoryEntry[]): AgentUpdatesSnapshot {
    const lockedSet = new Set(policy.lockedIds);
    const latestHistoryById = new Map<string, AgentUpgradeHistoryEntry>();
    for (const row of history) {
      if (!latestHistoryById.has(row.agentId)) latestHistoryById.set(row.agentId, row);
    }
    const items: AgentUpdateItem[] = MANAGED_AGENT_METADATA.map((meta) => {
      const cached = this.itemsCache.get(meta.id);
      const lastHist = latestHistoryById.get(meta.id);
      const base: AgentUpdateItem = cached ?? {
        id: meta.id,
        family: meta.family,
        name: meta.name,
        kind: meta.kind,
        installed: false,
        currentVersion: null,
        latestVersion: null,
        updateAvailable: false,
        locked: lockedSet.has(meta.id),
        checkedAt: this.lastCheckedAt,
        ...(meta.wrapperSafeNote ? { wrapperSafeNote: meta.wrapperSafeNote } : {}),
      };
      return {
        ...base,
        locked: lockedSet.has(meta.id),
        ...(lastHist
          ? {
              lastUpgradeAt: lastHist.at,
              lastUpgradeOk: lastHist.ok,
              lastUpgradeSummary: lastHist.summary,
            }
          : {}),
      };
    });
    const { busy, activeReason } = this.evaluateBusyState();
    return {
      checkedAt: this.lastCheckedAt || this.now().toISOString(),
      busy,
      ...(activeReason ? { activeReason } : {}),
      policy,
      items,
      history,
    };
  }

  async getStatus(): Promise<AgentUpdatesSnapshot> {
    if (!this.itemsCache.size && !this.seedInFlight) {
      const locked = new Set(this.getPolicy().lockedIds);
      this.seedInFlight = this.buildLocalSeedItems(locked).then(items => {
        for (const item of items) {
          // A manual check may already have supplied newer information.
          if (!this.itemsCache.has(item.id)) this.itemsCache.set(item.id, item);
        }
      }).finally(() => { this.seedInFlight = undefined; });
    }
    await this.seedInFlight;
    return this.buildSnapshot(this.getPolicy(), this.getHistory());
  }

  async checkNow(agentIds?: ManagedAgentId[]): Promise<AgentUpdatesSnapshot> {
    const policy = this.getPolicy();
    const lockedIds = new Set(policy.lockedIds);
    const checkImpl = this.options.checkAllImpl ?? checkAllManagedAgents;
    const items = await checkImpl({
      ...this.options.catalogDeps,
      now: this.options.now ?? this.options.catalogDeps?.now,
      lockedIds,
      ...(agentIds?.length ? { agentIds } : {}),
    });
    const nowDate = this.now();
    this.lastCheckedAt = nowDate.toISOString();
    this.lastCheckedAtMs = nowDate.getTime();
    for (const item of items) {
      this.itemsCache.set(item.id, item);
    }
    return this.buildSnapshot(policy, this.getHistory());
  }

  async upgradeNow(
    input: AgentUpdatesUpgradeInput = {},
    trigger: ManagedAgentUpgradeTrigger = "manual",
  ): Promise<AgentUpdatesUpgradeResult> {
    const parsed = AgentUpdatesUpgradeInput.parse(input);
    const requestedIds: ManagedAgentId[] = parsed.agentId
      ? [parsed.agentId]
      : parsed.agentIds?.length
        ? parsed.agentIds
        : MANAGED_AGENT_METADATA.map((m) => m.id);

    if (this.upgrading) {
      return {
        snapshot: await this.getStatus(),
        upgraded: [],
        skipped: requestedIds.map((id) => ({ agentId: id, reason: "已有升级轮次正在执行中" })),
      };
    }

    const activity = this.options.getActivityState();
    if (activity.activeThreads > 0 || activity.activeJobs > 0) {
      const busyReason =
        activity.reasons.filter(Boolean).join("；") ||
        `存在活跃对话(${activity.activeThreads})或定时任务(${activity.activeJobs})，已拒绝升级`;
      return {
        snapshot: await this.getStatus(),
        upgraded: [],
        skipped: requestedIds.map((id) => ({ agentId: id, reason: busyReason })),
      };
    }

    this.upgrading = true;
    const upgraded: AgentUpgradeHistoryEntry[] = [];
    const skipped: AgentUpdatesUpgradeSkipped[] = [];

    try {
      await this.checkNow(requestedIds);
      const upgradeImpl = this.options.upgradeOneImpl ?? upgradeManagedAgent;

      for (let i = 0; i < requestedIds.length; i++) {
        const id = requestedIds[i];
        const latestPolicy = this.getPolicy();
        if (trigger === "idle-auto" && !latestPolicy.autoUpgradeEnabled) {
          const stopReason = "空闲自动升级总开关已关闭，已中止剩余自动升级";
          for (const remId of requestedIds.slice(i)) {
            skipped.push({ agentId: remId, reason: stopReason });
          }
          break;
        }
        const latestActivity = this.options.getActivityState();
        if (latestActivity.activeThreads > 0 || latestActivity.activeJobs > 0) {
          const busyReason =
            latestActivity.reasons.filter(Boolean).join("；") ||
            `存在活跃对话(${latestActivity.activeThreads})或定时任务(${latestActivity.activeJobs})，已中止剩余升级`;
          for (const remId of requestedIds.slice(i)) {
            skipped.push({ agentId: remId, reason: busyReason });
          }
          break;
        }

        const lockedSet = new Set(latestPolicy.lockedIds);
        const currentItem = this.itemsCache.get(id);
        if (lockedSet.has(id)) {
          skipped.push({ agentId: id, reason: "已锁定版本，跳过升级" });
          continue;
        }
        if (!currentItem?.installed) {
          skipped.push({ agentId: id, reason: "本机未安装该组件" });
          continue;
        }
        if (!currentItem.updateAvailable) {
          skipped.push({ agentId: id, reason: currentItem.error ? `版本检查失败: ${currentItem.error}` : "已是最新版本" });
          continue;
        }
        if (
          (id === "pi" || id === "codex-acp" || id === "pi-acp") &&
          currentItem.wrapperSafeNote === LENNY_VENDOR_SAFE_NOTE
        ) {
          skipped.push({ agentId: id, reason: LENNY_VENDOR_SAFE_NOTE });
          continue;
        }

        const res = await upgradeImpl(id, {
          ...this.options.catalogDeps,
          now: this.options.now ?? this.options.catalogDeps?.now,
          targetVersion: currentItem.latestVersion,
        });
        const entry: AgentUpgradeHistoryEntry = {
          at: this.now().toISOString(),
          agentId: res.agentId,
          fromVersion: res.fromVersion,
          toVersion: res.toVersion,
          trigger,
          ok: res.ok,
          rolledBack: res.rolledBack,
          smokeOk: res.smokeOk,
          summary: res.summary,
        };
        this.appendHistory(entry);
        upgraded.push(entry);

        if (!res.ok && res.rolledBack) {
          await this.options.notify?.({
            level: "warn",
            title: `${currentItem.name} 升级已自动回退`,
            message: res.summary,
          });
        } else if (!res.ok) {
          await this.options.notify?.({
            level: "error",
            title: `${currentItem.name} 升级失败`,
            message: res.summary,
          });
        }
      }

      if (upgraded.some((u) => u.ok)) {
        const okAgentIds = upgraded
          .filter((u) => u.ok && VALID_AGENT_IDS.has(u.agentId))
          .map((u) => u.agentId as ManagedAgentId);
        await this.checkNow(requestedIds);
        await this.options.onUpdated?.(okAgentIds);
      }
    } finally {
      this.upgrading = false;
    }

    return {
      snapshot: await this.getStatus(),
      upgraded,
      skipped,
    };
  }

  async runIdleAutoUpgrade(): Promise<{
    ran: boolean;
    reason?: string;
    upgraded: AgentUpgradeHistoryEntry[];
    skipped: AgentUpdatesUpgradeSkipped[];
  }> {
    const policy = this.getPolicy();
    if (!policy.autoUpgradeEnabled) {
      return { ran: false, reason: "空闲自动升级总开关未开启", upgraded: [], skipped: [] };
    }
    const activity = this.options.getActivityState();
    if (activity.activeThreads > 0 || activity.activeJobs > 0) {
      const reason =
        activity.reasons.filter(Boolean).join("；") ||
        `存在活跃对话(${activity.activeThreads})或定时任务(${activity.activeJobs})，跳过自动升级`;
      return { ran: false, reason, upgraded: [], skipped: [] };
    }
    if (this.upgrading) {
      return { ran: false, reason: "已有升级轮次正在执行中", upgraded: [], skipped: [] };
    }
    const res = await this.upgradeNow({}, "idle-auto");
    return { ran: true, upgraded: res.upgraded, skipped: res.skipped };
  }

  async maybeRunScheduledCycle(): Promise<void> {
    if (this.disposed) return;
    const policy = this.getPolicy();
    if (!policy.autoUpgradeEnabled) return;
    const intervalMs = policy.checkIntervalMinutes * 60_000;
    const nowMs = this.now().getTime();
    if (this.lastCheckedAtMs > 0 && nowMs - this.lastCheckedAtMs < intervalMs) {
      return;
    }
    await this.runIdleAutoUpgrade();
  }

  startPeriodicTimer(pollMs = 5 * 60_000): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      void this.maybeRunScheduledCycle().catch((err) => {
        console.warn("[agentAutoUpdater] 后台巡检失败:", err);
      });
    }, pollMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

function pushCapability<S extends z.ZodType, R>(
  definitions: CapabilityDefinition[],
  def: CapabilityDefinition<S, R>,
) {
  if (definitions.some((existing) => existing.id === def.id)) return;
  definitions.push(def as unknown as CapabilityDefinition);
}

export function registerAgentUpdateCapabilities(opts: {
  definitions: CapabilityDefinition[];
  updater: AgentAutoUpdater;
}): void {
  const { definitions, updater } = opts;

  pushCapability(definitions, {
    id: "agent_updates_status",
    moduleId: "gateway",
    title: "查询全家 Agent 版本与自动升级状态",
    description: "返回 6 家纳管 Agent/ACP 版本快照、自动升级策略、锁版本清单与升级历史",
    inputSchema: AgentUpdatesStatusInput,
    permission: "normal",
    mutating: false,
    handler: () => updater.getStatus(),
  });

  pushCapability(definitions, {
    id: "agent_updates_check",
    moduleId: "gateway",
    title: "联网检查全家 Agent 新版本",
    description: "实时联网对比本机与官方最新版，返回最新 Agent 更新快照",
    inputSchema: AgentUpdatesCheckInput,
    permission: "normal",
    mutating: false,
    handler: (input) => updater.checkNow(input.agentIds),
  });

  pushCapability(definitions, {
    id: "agent_updates_policy_set",
    moduleId: "gateway",
    title: "更新 Agent 空闲自动升级策略",
    description: "设置全局空闲自动升级开关、巡检周期或单家锁版本状态",
    inputSchema: AgentUpdatesPolicySetInput,
    permission: "normal",
    mutating: true,
    handler: (input) => updater.setPolicy(input),
  });

  pushCapability(definitions, {
    id: "agent_updates_upgrade",
    moduleId: "gateway",
    title: "升级指定或全部未锁定 Agent",
    description: "检查空闲状态后升级指定或全部未锁定可升级组件，执行冒烟自检并在失败时自动回退",
    inputSchema: AgentUpdatesUpgradeInput,
    permission: "normal",
    mutating: true,
    handler: (input) => updater.upgradeNow(input, "manual"),
  });
}
