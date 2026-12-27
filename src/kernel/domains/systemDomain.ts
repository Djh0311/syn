import { OfficialAccountChoice, OfficialAccountQuery, OfficialAccountRemoveInput } from "../../shared/contracts/officialAccounts";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  applyMigrationsOrdered,
  inspectMigrationDiagnostics,
  reconcileInterruptedMigrations,
} from "../../adapters/external-bridges/lennyMigrationBridge";
import * as P from "../../shared/protocol";
import { ALL_MIGRATION_IDS, type MigrationId } from "../../shared/migrations";
import { readUpgradeState } from "../../shared/selfUpgrade";
import { AuditStore } from "../auditStore";
import type { CapabilityDefinition, CapabilityRegistry } from "../capabilityRegistry";
import { isReadOnlyMachine } from "../config";
import { httpError, type IndexDb } from "../db";
import { clearDoctorCaches, runDoctorChecks } from "../doctor";
import type { EventBus } from "../eventBus";
import type { ModuleHost } from "../moduleHost";
import { ModuleRegistry } from "../moduleRegistry";
import { NotificationOutbox } from "../notificationOutbox";
import { SettingsManager } from "../settingsManager";
import { TrashStore } from "../trashStore";
import { createNodeService } from "../modules/machines";
import { createRecoveryService } from "../modules/recovery";
import { describe, type Entry } from "../acpEntries";
import type { AcpEngine } from "../acpEngine";
import { registerOpenCodeAuthCapabilities } from "../agent/opencodeAuth";
import { BotMemoryStore, registerBotMemoryCapabilities } from "../bots/botMemoryStore";
import { CreateRoomRequestSchema, SafeRoomIdSchema } from "../../shared/contracts/rooms";
import { createRoomService } from "../rooms/roomService";
import type { BotManager } from "../botManager";
import type { McpRegistry } from "../mcpRegistry";

export interface SystemDomainDeps {
  db: IndexDb;
  dir: string;
  machine: P.MachineDescriptor;
  bus: EventBus;
  host: Pick<ModuleHost<unknown>, "listModuleStates" | "eventBus" | "runGuarded" | "tripModule">;
  capabilities: CapabilityRegistry;
  getBaseUrl: () => string;
  getEngine: () => AcpEngine;
  getBots: () => BotManager;
  getMcp: () => McpRegistry;
  getCatalog?: () => Map<string, Entry>;
  onSettingsChanged?: (patch: Record<string, unknown>) => void;
}

export interface SystemDomain {
  readonly settings: SettingsManager;
  readonly outbox: NotificationOutbox;
  readonly audit: AuditStore;
  readonly trash: TrashStore;
  readonly commands: ModuleRegistry;
  readonly definitions: CapabilityDefinition[];
  readonly registry: {
    listCommands: () => ReturnType<ModuleRegistry["listCommands"]>;
    invokeCommand: (id: string, input?: Record<string, unknown>) => unknown;
  };
  readonly nodeConfigs: ReturnType<typeof createNodeService>["nodeConfigs"];
  readonly nodeStatus: ReturnType<typeof createNodeService>["nodeStatus"];
  readonly nodeNeedsReprobe: boolean;
  readonly lastNodeStatus: P.KernelNodeStatus[];
  readonly recovery: ReturnType<typeof createRecoveryService>;
  readonly usageRange: ReturnType<typeof P.UsageRange.default>;
  readonly botMemoryStore: BotMemoryStore;
  deliver(input: Parameters<NotificationOutbox["append"]>[0]): ReturnType<NotificationOutbox["append"]>;
  notify(req: P.CreateNotificationRequest): P.NotificationRecord;
  upgradeHealth(): { activeVersion: string | null; upgradeStateError?: boolean };
  registerCapabilityCommands(): void;
  runDoctorFast(deps: Parameters<typeof runDoctorChecks>[0]): Promise<P.DoctorReport>;
  alignMigrations(opts?: {
    home?: string;
    lennyDir?: string;
    ids?: readonly MigrationId[];
  }): Promise<{
    ok: boolean;
    requestedIds: MigrationId[];
    appliedIds: MigrationId[];
    skippedIds: MigrationId[];
    diagnostics: Awaited<ReturnType<typeof inspectMigrationDiagnostics>>;
  }>;
}

/**
 * System domain: settings, notifications, audit/trash, nodes, recovery,
 * self-upgrade health, command catalog, doctor fast-path, and migration alignment.
 */
export function createSystemDomain(deps: SystemDomainDeps): SystemDomain {
  const { db, dir, machine, bus, host, capabilities, getBaseUrl } = deps;
  const settings = new SettingsManager(dir);
  const outbox = new NotificationOutbox(dir);
  const audit = new AuditStore(dir);
  const trash = new TrashStore(dir, () => new Set(db.threads().map((t) => t.threadId)));
  const commands = new ModuleRegistry();
  const definitions: CapabilityDefinition[] = [];
  registerOpenCodeAuthCapabilities({
    definitions,
    dir,
    getCatalog: deps.getCatalog,
    describeEntry: describe,
    bus,
  });
  definitions.push(
    {
      id: "official_accounts", moduleId: "gateway", title: "读取官方 Agent 账号",
      description: "查询本机 OpenCode 供应商账号或 OMP 独立配置",
      inputSchema: OfficialAccountQuery, mutating: false, permission: "normal",
      handler: (input) => deps.getEngine().listOfficialAccounts(OfficialAccountQuery.parse(input)),
    },
    {
      id: "official_account_select", moduleId: "gateway", title: "选择官方 Agent 账号",
      description: "切换本机 OpenCode 供应商账号或新对话的 OMP 默认配置",
      inputSchema: OfficialAccountChoice, mutating: true, permission: "normal",
      handler: (input) => deps.getEngine().setOfficialAccount(OfficialAccountChoice.parse(input)),
    },
    {
      id: "official_account_remove", moduleId: "gateway", title: "移除官方 Agent 账号",
      description: "通过官方 CLI 精确移除 OpenCode 单条凭证或 OMP 单供应商账号（不直接改写凭据文件）",
      inputSchema: OfficialAccountRemoveInput, mutating: true, permission: "normal",
      handler: (input) => deps.getEngine().removeOfficialAccount(OfficialAccountRemoveInput.parse(input)),
    },
  );
  const botMemoryStore = new BotMemoryStore(dir);
  registerBotMemoryCapabilities({ definitions, store: botMemoryStore });
  const roomService = createRoomService({ dir, bus });
  definitions.push(
    {
      id: "list_discussion_rooms",
      moduleId: "rooms",
      title: "列出讨论组",
      description: "列出当前节点上的多模型讨论组，支持包含已归档讨论组",
      inputSchema: z.object({ includeArchived: z.boolean().optional() }),
      mutating: false,
      permission: "normal",
      handler: (input) => ({ rooms: roomService.listRooms(Boolean((input as { includeArchived?: boolean }).includeArchived)) }),
    },
    {
      id: "read_discussion_room",
      moduleId: "rooms",
      title: "读取讨论组详情",
      description: "读取指定多模型讨论组的成员配置、模式与历史消息",
      inputSchema: z.object({ roomId: SafeRoomIdSchema }),
      mutating: false,
      permission: "normal",
      handler: (input) => roomService.getRoom((input as { roomId: string }).roomId),
    },
    {
      id: "create_discussion_room",
      moduleId: "rooms",
      title: "创建讨论组",
      description: "创建新的多模型讨论组（支持盲评会诊或自由 @ 追问模式，2-6 名成员）",
      inputSchema: CreateRoomRequestSchema,
      mutating: true,
      permission: "normal",
      handler: (input) => roomService.createRoom(input),
    },
  );
  const usageRange = P.UsageRange.default("30d");

  let commandsCache:
    | {
        capRev: number;
        cmdSize: number;
        value: ReturnType<ModuleRegistry["listCommands"]>;
      }
    | undefined;

  const registry = {
    listCommands: () => {
      const capRev = capabilities.revision;
      const legacyList = commands.listCommands();
      if (commandsCache && commandsCache.capRev === capRev && commandsCache.cmdSize === legacyList.length) {
        return commandsCache.value;
      }
      const legacy = new Map(legacyList.map((c) => [c.commandId, c]));
      const value = capabilities.listCapabilities().map(
        (c) =>
          legacy.get(c.id) ?? {
            commandId: c.id,
            moduleId: c.moduleId,
            title: c.title,
            description: c.description,
          },
      );
      commandsCache = { capRev, cmdSize: legacyList.length, value };
      return value;
    },
    invokeCommand: (id: string, input?: Record<string, unknown>) => commands.invokeCommand(id, input),
  };

  function deliver(input: Parameters<typeof outbox.append>[0]) {
    const delivery = outbox.append(input);
    bus.emit({ type: "notification-delivery", delivery });
    return delivery;
  }

  function notify(req: P.CreateNotificationRequest) {
    const isScheduleErr = Boolean(req.dedupKey?.startsWith("schedule-err:"));
    const existing =
      req.dedupKey &&
      (db.notifications().find((n) => !n.resolved && n.dedupKey === req.dedupKey) ??
        (isScheduleErr ? db.notifications().find((n) => n.dedupKey === req.dedupKey) : undefined));
    const notification = existing
      // An enqueue failure has no thread. Omitting it would retain the previous run's ID in SQLite.
      ? db.updateNotification(
          existing.notificationId,
          isScheduleErr
            ? { ...req, resolved: false, ...(!req.threadId ? { threadId: null } : {}) }
            : req,
        )
      : db.createNotification({ ...req, resolved: false, level: req.level ?? "info" });
    bus.emit({ type: "notification-created", notification });
    void host.eventBus.emit("notification.created", notification);
    return notification;
  }

  function upgradeHealth() {
    try {
      return { activeVersion: readUpgradeState(dir).activeVersion };
    } catch (error) {
      console.warn("读取 upgrade/state.json 失败:", error);
      return { activeVersion: null, upgradeStateError: true };
    }
  }

  const nodes = createNodeService(dir, machine, getBaseUrl, false, () => db.projects());
  const { nodeConfigs, nodeStatus, needsInitialReprobe: nodeNeedsReprobe } = nodes;
  let recoveryCache: ReturnType<typeof createRecoveryService> | undefined;
  const getRecovery = () =>
    (recoveryCache ??= createRecoveryService(
      dir,
      db,
      deps.getBots(),
      bus,
      trash,
      deps.getMcp(),
      nodeConfigs,
      deps.getEngine().meta,
    ));

  function registerCapabilityCommands() {
    for (const command of commands.listCommands()) {
      const { commandId: id, moduleId, title, description } = command;
      const owner =
        moduleId === "memory-kb" ? "memory" : moduleId === "model-gateway" ? "gateway" : moduleId;
      const schema =
        id === "kb.search"
          ? z.object({ query: z.string() })
          : id === "kb.read"
            ? z.object({ path: z.string() })
            : id === "gateway.usage"
              ? z.object({ range: P.UsageRange.optional() })
              : id === "memory.distill"
                ? z.object({ threadId: z.string() })
                : /^toolbox\.(start|run|stop)$/.test(id)
                  ? z.object({ toolId: z.string() })
                  : z.object({});
      definitions.push({
        id,
        moduleId: owner,
        title,
        description,
        inputSchema: schema,
        mutating: /refresh|distill|start|run|stop/.test(id),
        permission: "normal",
        handler: (input) => commands.invokeCommand(id, input as Record<string, unknown>),
      });
    }
  }

  async function alignMigrations(opts?: { home?: string; lennyDir?: string; ids?: readonly MigrationId[] }) {
    if (isReadOnlyMachine(dir)) {
      throw httpError(403, "整机只读，无法执行迁移对齐");
    }
    if (opts?.ids && opts.ids.length === 0) {
      throw httpError(400, "ids 不能为空");
    }
    const targetIds = opts?.ids?.length
      ? ALL_MIGRATION_IDS.filter((id) => opts.ids!.includes(id))
      : [...ALL_MIGRATION_IDS];
    const resolvedHome = path.resolve(opts?.home ?? process.env.HOME ?? os.homedir());
    const resolvedLennyRoot = path.resolve(
      opts?.lennyDir ?? process.env.LENNY_HOME ?? path.join(resolvedHome, ".local/share/lenny"),
    );
    const resolvedBackupRoot = path.resolve(dir, "modules", "migrations", "backups");
    const migCtx = {
      home: resolvedHome,
      lennyRoot: resolvedLennyRoot,
      dataDir: path.resolve(dir),
      backupRoot: resolvedBackupRoot,
      platform: process.platform,
    };
    const before = await inspectMigrationDiagnostics(migCtx);
    if (before.interrupted) {
      await reconcileInterruptedMigrations(migCtx);
    }
    const applied = await applyMigrationsOrdered(migCtx, targetIds);
    clearDoctorCaches();
    const diagnostics = await inspectMigrationDiagnostics(migCtx);
    const targetSet = new Set(targetIds);
    return {
      ok:
        !diagnostics.interrupted &&
        diagnostics.items
          .filter((i) => targetSet.has(i.id))
          .every((i) => i.state === "matched" || i.state === "not-applicable"),
      requestedIds: applied.requestedIds,
      appliedIds: applied.appliedIds,
      skippedIds: applied.skippedIds,
      diagnostics,
    };
  }

  return {
    settings,
    outbox,
    audit,
    trash,
    commands,
    definitions,
    registry,
    nodeConfigs,
    nodeStatus,
    nodeNeedsReprobe,
    get lastNodeStatus() {
      return nodes.cached;
    },
    get recovery() {
      return getRecovery();
    },
    usageRange,
    botMemoryStore,
    deliver,
    notify,
    upgradeHealth,
    registerCapabilityCommands,
    runDoctorFast: (doctorDeps) => runDoctorChecks(doctorDeps),
    alignMigrations,
  };
}
