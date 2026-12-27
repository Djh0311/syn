import { packCatalogs, restoreCatalogs, needsCatalogMigration } from "./runtimeCatalogs";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../shared/protocol";
import { resolveDefaultOpeningDocs } from "../shared/openingDocsDefaults";
import { ThreadAccountOverride } from "../shared/contracts/threadAccountSwitch";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import {
  getUnifiedConfigCacheStamp,
  hasUnifiedConfigLocal,
  isUnifiedConfigInitialized,
  projectSafeSettingsFromUnifiedConfig,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
} from "../infra/config/unifiedConfigStore";
import { withModuleFileLock } from "./moduleHost";
import { httpError } from "./db";
import { SettingsManager } from "./settingsManager";

const PERMISSION_RANK: Record<P.PermissionMode, number> = { ask: 0, auto: 1, bypass: 2 };

export function minPermissionMode(a: P.PermissionMode, b: P.PermissionMode): P.PermissionMode {
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

export function isPermissionModeExceeding(mode: P.PermissionMode, ceiling: P.PermissionMode): boolean {
  return PERMISSION_RANK[mode] > PERMISSION_RANK[ceiling];
}

export type ThreadProjectIdLookup =
  | ReadonlyMap<string, string>
  | Record<string, string>
  | ((threadId: string) => string | undefined);

export const openingDocsMetaSchema = z.object({
  whoamiEnabled: z.boolean().optional(),
  whoamiApplied: z.boolean().optional(),
  whoamiAttempted: z.boolean().optional(),
  whoamiAppliedAt: z.iso.datetime({ offset: true }).optional(),
  agentsMdEnabled: z.boolean().optional(),
  agentsMdApplied: z.boolean().optional(),
  agentsMdAttempted: z.boolean().optional(),
  agentsMdAppliedAt: z.iso.datetime({ offset: true }).optional(),
});
export type ThreadOpeningDocsMeta = z.infer<typeof openingDocsMetaSchema>;

export interface ResolvedThreadOpeningDocs {
  persisted: boolean;
  whoamiEnabled: boolean;
  whoamiApplied: boolean;
  whoamiAttempted: boolean;
  whoamiAppliedAt?: string;
  agentsMdEnabled: boolean;
  agentsMdApplied: boolean;
  agentsMdAttempted: boolean;
  agentsMdAppliedAt?: string;
}

const threadMeta = z.object({
  disabledMcpNames: z.array(z.string()).optional(),
  worktree: P.WorktreeMeta.optional(),
  permissionMode: P.PermissionMode.optional(),
  effort: z.string().nullable().optional(),
  runtime: P.ThreadRuntimeInfo.optional(),
  handoffMeta: P.HandoffMeta.extend({ note: z.string().max(2000).optional() }).optional(),
  parentThreadId: z.string().min(1).optional(),
  accountOverride: ThreadAccountOverride.optional(),
  waitingQuestion: z.boolean().optional(),
  harnessOpeningApplied: z.boolean().optional(),
  openingDocs: openingDocsMetaSchema.optional(),
  pendingCallbacksCleanupRetry: z.boolean().optional(),
  pendingCallbackBatchKeys: z.array(z.string()).optional(),
  pendingCallbackBatchOverflow: z.number().int().nonnegative().optional(),
  closeoutReminderState: z.enum(["pending", "sent"]).optional(),
  closeoutRequestId: z.string().min(1).optional(),
  pinned: z.boolean().optional(),
  pinnedAt: z.iso.datetime({ offset: true }).optional(),
  favorited: z.boolean().optional(),
  favoritedAt: z.iso.datetime({ offset: true }).optional(),
  sensitiveLineageLocked: z
    .object({
      reason: z.string().min(1).max(500),
      lockedAt: z.iso.datetime({ offset: true }),
    })
    .optional(),
});
const archivedRow = z.object({ archivedAt: z.iso.datetime() });
const projectMetaSchema = z.object({ assistantDisabled: z.boolean().optional() });
const schema = z.object({
  projects: z.record(z.string(), P.PermissionMode),
  threads: z.record(z.string(), threadMeta),
});
const viewSchema = schema.extend({
  archivedProjects: z.record(z.string(), archivedRow),
  projectMeta: z.record(z.string(), projectMetaSchema),
});
const file = "preferences.json";
export class ConversationMeta {
  private dir: string;
  private storage;
  private settings;
  private settingsFile: string;
  private readCache?: { stamp: string; value: z.infer<typeof viewSchema> & { unreadable: boolean } };
  private safeSettingsCache?: { stamp: string; value: P.SafeSettings };
  private threadProjectResolver?: (threadId: string) => string | undefined;
  private knownThreadProjects = new Map<string, string>();
  constructor(dir: string) {
    this.dir = path.resolve(dir);
    this.storage = createModuleStorage(dir, "conversations");
    this.settings = new SettingsManager(dir);
    this.settingsFile = path.resolve(dir, "settings.json");
  }
  private resolveMachineId(): string {
    const machineFile = path.join(this.dir, "machine.json");
    if (fs.existsSync(machineFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(machineFile, "utf8")) as { machineId?: unknown };
        if (typeof parsed?.machineId === "string" && parsed.machineId.trim()) {
          return parsed.machineId.trim();
        }
      } catch (err) {
        console.warn("[ConversationMeta] 读取 machine.json 失败，使用默认主写机 ID:", err);
      }
    }
    return readCommittedUnifiedConfig(this.dir).current?.primaryWriterMachineId ?? "local";
  }
  setThreadProjectResolver(resolver: (threadId: string) => string | undefined) {
    this.threadProjectResolver = resolver;
  }
  private lookupThreadProjectId(
    threadId: string,
    fallbackProjectId?: string,
    lookup?: ThreadProjectIdLookup,
  ): string | undefined {
    let resolved: string | undefined;
    if (typeof lookup === "function") resolved = lookup(threadId);
    else if (lookup && typeof (lookup as ReadonlyMap<string, string>).get === "function") {
      resolved = (lookup as ReadonlyMap<string, string>).get(threadId);
    } else if (lookup && typeof lookup === "object") {
      resolved = (lookup as Record<string, string>)[threadId];
    }
    if (!resolved) resolved = this.threadProjectResolver?.(threadId);
    if (!resolved) resolved = this.knownThreadProjects.get(threadId);
    if (resolved) this.knownThreadProjects.set(threadId, resolved);
    return resolved ?? fallbackProjectId;
  }
  resolveEffectivePermissionMode(
    threadId: string,
    projectId: string,
    opts?: {
      state?: z.infer<typeof viewSchema> & { unreadable?: boolean };
      globalMode?: P.PermissionMode;
      projectIdByThreadId?: ThreadProjectIdLookup;
      overridePermissionMode?: P.PermissionMode | null;
      overrideParentThreadId?: string | null;
    },
  ): P.PermissionMode {
    const state = opts?.state ?? this.read();
    if (state.unreadable) return "ask";
    const globalMode = opts?.globalMode ?? this.safeSettings().defaultPermissionMode ?? "ask";
    if (projectId) this.knownThreadProjects.set(threadId, projectId);
    const ownEffective = (
      tid: string,
      pid: string | undefined,
      explicitOverride?: P.PermissionMode | null,
    ): P.PermissionMode => {
      const explicit = explicitOverride !== undefined ? explicitOverride : (state.threads[tid]?.permissionMode ?? null);
      const projMode = pid ? state.projects[pid] : undefined;
      return explicit ?? projMode ?? globalMode;
    };
    let effective = ownEffective(threadId, projectId || undefined, opts?.overridePermissionMode);
    const visited = new Set<string>([threadId]);
    let cursor: string | undefined =
      opts?.overrideParentThreadId !== undefined
        ? (opts.overrideParentThreadId ?? undefined)
        : state.threads[threadId]?.parentThreadId;
    while (cursor) {
      if (visited.has(cursor)) break;
      visited.add(cursor);
      const ancestorPid = this.lookupThreadProjectId(cursor, undefined, opts?.projectIdByThreadId);
      const ancestorOwn = ownEffective(cursor, ancestorPid);
      effective = minPermissionMode(effective, ancestorOwn);
      if (effective === "ask") break;
      cursor = state.threads[cursor]?.parentThreadId;
    }
    return effective;
  }
  private fileStamp(targetPath: string): string {
    try {
      const st = fs.statSync(targetPath, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  }
  private raw() {
    return (
      this.storage.readJson(
        file,
        z
          .object({
            archivedProjects:z.unknown().optional(),
            projectMeta: z.unknown().optional(),
            projects: z.record(z.string(), z.unknown()),
            threads: z.record(z.string(), z.unknown()),
          })
          .passthrough(),
      ) ?? { projects: {}, threads: {} }
    );
  }
  private decode(raw: ReturnType<ConversationMeta["raw"]>) {
    const state: z.infer<typeof viewSchema> = { archivedProjects:Object.create(null), projectMeta: Object.create(null), projects: Object.create(null), threads: Object.create(null) };
    for (const [id, value] of Object.entries(raw.projects)) {
      const parsed = P.PermissionMode.safeParse(value);
      if (!parsed.success) console.warn("Invalid conversation project metadata; using ask");
      state.projects[id] = parsed.success ? parsed.data : "ask";
    }
    const archives = z.record(z.string(), z.unknown()).safeParse(raw.archivedProjects === undefined ? {} : raw.archivedProjects);
    if (!archives.success) console.warn("Invalid project archive metadata");
    else for (const [id, value] of Object.entries(archives.data)) {
      const row = archivedRow.safeParse(value);
      if (row.success) state.archivedProjects[id] = row.data;
      else console.warn("Invalid project archive row");
    }
    const metaRows = z.record(z.string(), z.unknown()).safeParse(raw.projectMeta === undefined ? {} : raw.projectMeta);
    if (!metaRows.success) console.warn("Invalid project metadata");
    else for (const [id, value] of Object.entries(metaRows.data)) {
      const row = projectMetaSchema.safeParse(value);
      if (row.success && row.data.assistantDisabled) state.projectMeta[id] = { assistantDisabled: true };
      else if (!row.success) console.warn("Invalid project metadata row");
    }
    let unreadable = false;
    for (const [id, value] of Object.entries(raw.threads)) {
      const row: z.infer<typeof threadMeta> = {};
      if (!value || typeof value !== "object" || Array.isArray(value)) { unreadable = true; state.threads[id] = row; continue; }
      for (const [key, field] of Object.entries(threadMeta.shape)) {
        const parsed = field.safeParse(Reflect.get(value,key));
        if (parsed.success) { if (parsed.data !== undefined) Reflect.set(row,key,parsed.data); }
        else {
          console.warn("Invalid conversation metadata field: " + key);
          if (key === "permissionMode") row.permissionMode = "ask";
          if (key === "worktree") unreadable = true;
        }
      }
      state.threads[id] = row;
    }
    return { ...state, unreadable };
  }
  read(): z.infer<typeof viewSchema> & { unreadable: boolean } {
    const target = this.storage.resolve(file);
    const stamp = this.fileStamp(target);
    if (this.readCache && this.readCache.stamp === stamp) {
      return this.readCache.value;
    }
    try {
      const raw = this.raw();
      const decoded = this.decode(raw);
      restoreCatalogs(raw, decoded.threads);
      this.readCache = { stamp: this.fileStamp(target), value: decoded };
      return decoded;
    } catch {
      console.warn("Conversation preferences unreadable; using ask");
      return { archivedProjects:{}, projectMeta: {}, projects: {}, threads: {}, unreadable: true };
    }
  }
  requireReadable() {
    const state = this.read();
    if (state.unreadable) throw httpError(409,"对话设置文件无法读取，暂停使用，以免退回主仓");
    return state;
  }
  transferWorktree(fromId: string, toId: string, worktree: P.WorktreeMeta) {
    this.change(s => {
      (s.threads[toId] ??= {}).worktree = {...worktree,status:"active"};
      (s.threads[fromId] ??= {}).worktree = {...worktree,status:"handed_off",handedOffTo:toId};
    });
  }
  private change(
    fn: (state: z.infer<typeof viewSchema>, before: z.infer<typeof viewSchema> & { unreadable: boolean }) => void,
    clearArchive?: (id: string) => boolean,
    runtimeId?: string,
  ) {
    withModuleFileLock(this.storage, file, () => {
      // Never write the fallback view over a damaged document. Preserve untouched rows verbatim.
      let raw: ReturnType<ConversationMeta["raw"]>;
      try {
        raw = this.raw();
      } catch {
        throw httpError(409, "对话设置文件无法读取，已保留原文件");
      }
      const before = this.decode(raw);
      if (runtimeId) restoreCatalogs(raw, before.threads, runtimeId);
      const after = structuredClone(before);
      fn(after, before);
      for (const table of ["projects", "threads"] as const) {
        for (const key of new Set([...Object.keys(before[table]), ...Object.keys(after[table])])) {
          if (!Object.hasOwn(after[table], key)) delete raw[table][key];
          else if (JSON.stringify(before[table][key]) !== JSON.stringify(after[table][key]))
            raw[table][key] = after[table][key];
        }
      }
      const archives = z.record(z.string(), z.unknown()).safeParse(raw.archivedProjects);
      const obsolete = archives.success && clearArchive ? Object.keys(archives.data).filter(clearArchive) : [];
      if (obsolete.length || JSON.stringify(before.archivedProjects) !== JSON.stringify(after.archivedProjects)) {
        const next = archives.success ? archives.data : {};
        for (const key of obsolete) delete next[key];
        for (const key of Object.keys(before.archivedProjects)) if (!after.archivedProjects[key]) delete next[key];
        for (const [key,row] of Object.entries(after.archivedProjects))
          if (before.archivedProjects[key]?.archivedAt !== row.archivedAt) next[key] = row;
        raw.archivedProjects = next;
      }
      const rawMeta = z.record(z.string(), z.unknown()).safeParse(raw.projectMeta);
      const obsoleteMeta = rawMeta.success && clearArchive ? Object.keys(rawMeta.data).filter(clearArchive) : [];
      if (obsoleteMeta.length || JSON.stringify(before.projectMeta) !== JSON.stringify(after.projectMeta)) {
        const next = rawMeta.success ? { ...rawMeta.data } : {};
        for (const key of obsoleteMeta) delete next[key];
        for (const key of Object.keys(before.projectMeta)) if (!after.projectMeta[key]) delete next[key];
        for (const [key, row] of Object.entries(after.projectMeta)) {
          if (JSON.stringify(before.projectMeta[key]) !== JSON.stringify(row)) next[key] = row;
        }
        if (Object.keys(next).length > 0) raw.projectMeta = next;
        else delete raw.projectMeta;
      }
      packCatalogs(raw, runtimeId);
      this.storage.writeJson(file, raw);
      this.readCache = undefined;
    });
  }
  projectBackup(id: string, ids: string[]) {
    const state = this.read();
    if (state.unreadable) throw httpError(409, "对话设置文件无法读取");
    return {
      projects: state.projects[id] ? { [id]: state.projects[id] } : {},
      ...(state.projectMeta[id] ? { projectMeta: { [id]: state.projectMeta[id] } } : {}),
      threads: Object.fromEntries(
        ids.filter((key) => state.threads[key]).map((key) => {
          const {runtime:_, ...rest} = state.threads[key];
          return [key, rest];
        }),
      ),
    };
  }
  restoreProject(id: string, ids: string[], input: unknown) {
    const backup = schema.extend({ projectMeta: z.record(z.string(), projectMetaSchema).optional() }).parse(input);
    this.change((state) => {
      if (backup.projects[id]) state.projects[id] = backup.projects[id];
      if (backup.projectMeta?.[id]) state.projectMeta[id] = backup.projectMeta[id];
      for (const key of ids) if (backup.threads[key]) state.threads[key] = backup.threads[key];
    });
  }
  restoreThread(id: string, input: unknown) {
    if (!input) return;
    const parsed = threadMeta.safeParse(input);
    if (!parsed.success) return;
    const { runtime: _r, ...rest } = parsed.data;
    if (!Object.keys(rest).length) return;
    this.change((state) => {
      state.threads[id] = { ...(state.threads[id] ?? {}), ...rest };
    });
  }
  safeSettings() {
    const initialized = isUnifiedConfigInitialized(this.dir);
    const machineId = this.resolveMachineId();
    const hasLocal = hasUnifiedConfigLocal(this.dir, machineId);
    if (initialized) {
      const stamp = `unified:${getUnifiedConfigCacheStamp(this.dir, machineId)}`;
      if (this.safeSettingsCache && this.safeSettingsCache.stamp === stamp) {
        return this.safeSettingsCache.value;
      }
      const projected = projectSafeSettingsFromUnifiedConfig(
        readCommittedUnifiedConfig(this.dir),
        readUnifiedConfigLocal(this.dir, machineId),
      );
      const result: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(P.SafeSettings.shape)) {
        const parsed = field.safeParse((projected as Record<string, unknown>)[key]);
        if (parsed.success && parsed.data !== undefined) result[key] = parsed.data;
      }
      const parsed = P.SafeSettings.parse(result);
      this.safeSettingsCache = {
        stamp: `unified:${getUnifiedConfigCacheStamp(this.dir, machineId)}`,
        value: parsed,
      };
      return parsed;
    }
    const legacyStamp = this.fileStamp(this.settingsFile);
    const stamp = hasLocal
      ? `hybrid:${legacyStamp}:${getUnifiedConfigCacheStamp(this.dir, machineId)}`
      : `legacy:${legacyStamp}`;
    if (this.safeSettingsCache && this.safeSettingsCache.stamp === stamp) {
      return this.safeSettingsCache.value;
    }
    const raw: Record<string, unknown> = { ...this.settings.read() };
    if (hasLocal) {
      const localProjected = projectSafeSettingsFromUnifiedConfig(
        readCommittedUnifiedConfig(this.dir),
        readUnifiedConfigLocal(this.dir, machineId),
      );
      for (const [k, v] of Object.entries(localProjected)) {
        if (v !== undefined) raw[k] = v;
      }
    }
    const result: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(P.SafeSettings.shape)) {
      const parsed = field.safeParse(raw[key]);
      if (parsed.success && parsed.data !== undefined) result[key] = parsed.data;
    }
    const parsed = P.SafeSettings.parse(result);
    this.safeSettingsCache = {
      stamp: hasLocal
        ? `hybrid:${this.fileStamp(this.settingsFile)}:${getUnifiedConfigCacheStamp(this.dir, machineId)}`
        : `legacy:${this.fileStamp(this.settingsFile)}`,
      value: parsed,
    };
    return parsed;
  }
  project(
    p: P.ProjectRecord,
    state = this.read(),
    global = this.safeSettings().defaultPermissionMode ?? "ask",
  ) {
    const mode = state.projects[p.projectId] ?? null;
    const projectMeta = state.projectMeta[p.projectId];
    const archived =
      p.archiveState !== undefined && p.archiveState !== "active"
        ? true
        : p.archiveState === "active" && (p.archiveEpoch ?? 0) > 0
          ? false
          : Boolean(p.archived || state.archivedProjects[p.projectId]);
    return {
      ...p,
      archived,
      ...(projectMeta?.assistantDisabled ? { assistantDisabled: true } : {}),
      defaultPermissionMode: mode,
      effectivePermissionMode: state.unreadable ? ("ask" as const) : (mode ?? global),
    };
  }
  thread(
    t: P.ThreadRecord,
    state = this.read(),
    global = this.safeSettings().defaultPermissionMode ?? "ask",
    projectIdByThreadId?: ThreadProjectIdLookup,
  ) {
    this.knownThreadProjects.set(t.threadId, t.projectId);
    const row = state.threads[t.threadId];
    const mode = row?.permissionMode ?? null;
    const isActiveRun = t.status === "running" || t.status === "waiting_approval";
    return {
      ...t,
      permissionMode: mode,
      effectivePermissionMode: this.resolveEffectivePermissionMode(t.threadId, t.projectId, {
        state,
        globalMode: global,
        projectIdByThreadId,
      }),
      disabledMcpNames: row?.disabledMcpNames ?? [],
      handoffMeta: row?.handoffMeta,
      worktree: row?.worktree,
      parentThreadId: row?.parentThreadId ?? null,
      ...(row?.effort !== undefined ? { effort: row.effort } : {}),
      runStartedAt: isActiveRun ? (row?.runtime?.runStartedAt ?? null) : null,
      ...(row?.runtime?.contextUsage ? { contextUsage: row.runtime.contextUsage } : {}),
      pinned: Boolean(row?.pinned),
      pinnedAt: row?.pinned ? (row.pinnedAt ?? null) : null,
      favorited: Boolean(row?.favorited),
      favoritedAt: row?.favorited ? (row.favoritedAt ?? null) : null,
    };
  }
  setProject(id: string, mode: P.PermissionMode | null | undefined, archived?:boolean) {
    this.change((s) => {
      if (mode) s.projects[id] = mode;
      else if (mode === null) delete s.projects[id];
      if (archived) s.archivedProjects[id] ??= {archivedAt:new Date().toISOString()};
      else if (archived === false) delete s.archivedProjects[id];
    });
  }
  setProjectAssistantDisabled(projectId: string, disabled: boolean) {
    this.change((s) => {
      if (disabled) {
        s.projectMeta[projectId] = { ...(s.projectMeta[projectId] ?? {}), assistantDisabled: true };
      } else if (s.projectMeta[projectId]) {
        delete s.projectMeta[projectId].assistantDisabled;
        if (Object.keys(s.projectMeta[projectId]).length === 0) {
          delete s.projectMeta[projectId];
        }
      }
    });
  }
  setThread(id: string, mode: P.PermissionMode | null, handoffMeta?: z.infer<typeof P.HandoffMeta>) {
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      if (mode) row.permissionMode = mode;
      else delete row.permissionMode;
      if (handoffMeta) row.handoffMeta = P.HandoffMeta.parse(handoffMeta);
    });
  }
  setPinAndFavorite(id: string, patch: { pinned?: boolean; favorited?: boolean }) {
    if (patch.pinned === undefined && patch.favorited === undefined) return;
    this.change((s) => {
      const nowIso = new Date().toISOString();
      if (patch.pinned !== undefined) {
        if (patch.pinned) {
          const row = (s.threads[id] ??= {});
          if (!row.pinned) row.pinnedAt = nowIso;
          else row.pinnedAt ??= nowIso;
          row.pinned = true;
        } else if (s.threads[id]) {
          delete s.threads[id].pinned;
          delete s.threads[id].pinnedAt;
        }
      }
      if (patch.favorited !== undefined) {
        if (patch.favorited) {
          const row = (s.threads[id] ??= {});
          if (!row.favorited) row.favoritedAt = nowIso;
          else row.favoritedAt ??= nowIso;
          row.favorited = true;
        } else if (s.threads[id]) {
          delete s.threads[id].favorited;
          delete s.threads[id].favoritedAt;
        }
      }
      if (s.threads[id] && Object.keys(s.threads[id]).length === 0) {
        delete s.threads[id];
      }
    });
  }
  setPinned(id: string, pinned: boolean) {
    this.setPinAndFavorite(id, { pinned });
  }
  setFavorited(id: string, favorited: boolean) {
    this.setPinAndFavorite(id, { favorited });
  }
  setDisabledMcpNames(id: string, names: string[]) {
    this.change(s => { (s.threads[id] ??= {}).disabledMcpNames = [...new Set(names)].sort(); });
  }
  setWorktree(id: string, worktree: P.WorktreeMeta) {
    this.change(s => { (s.threads[id] ??= {}).worktree = P.WorktreeMeta.parse(worktree); });
  }
  setEffort(id: string, effort: string | null | undefined) {
    if (effort === undefined) return;
    this.change((s) => {
      const normalized = typeof effort === "string" ? effort.trim() : null;
      if (!normalized) {
        if (s.threads[id]) delete s.threads[id].effort;
        return;
      }
      (s.threads[id] ??= {}).effort = normalized;
    });
  }
  // The transcript owns the question. An explicit false also records cancellation
  // after the turn went idle, when there is no newer transcript item to replay.
  markWaitingQuestion(id: string, waiting: boolean) {
    if (this.read().threads[id]?.waitingQuestion === waiting) return;
    this.change(s => { (s.threads[id] ??= {}).waitingQuestion = waiting; });
  }
  hasHarnessOpeningApplied(id: string): boolean {
    return Boolean(this.read().threads[id]?.harnessOpeningApplied);
  }
  markHarnessOpeningApplied(id: string) {
    if (this.read().threads[id]?.harnessOpeningApplied) return;
    this.change((s) => {
      (s.threads[id] ??= {}).harnessOpeningApplied = true;
    });
  }
  private resolveOpeningDocsMeta(
    raw: ThreadOpeningDocsMeta | undefined,
    legacyFallback?: { enabled?: boolean; applied?: boolean },
  ): ResolvedThreadOpeningDocs {
    if (raw) {
      const defaults = resolveDefaultOpeningDocs(raw);
      return {
        persisted: true,
        whoamiEnabled: defaults.whoamiEnabled,
        whoamiApplied: raw.whoamiApplied ?? false,
        whoamiAttempted: raw.whoamiAttempted ?? Boolean(raw.whoamiApplied),
        ...(raw.whoamiAppliedAt ? { whoamiAppliedAt: raw.whoamiAppliedAt } : {}),
        agentsMdEnabled: defaults.agentsMdEnabled,
        agentsMdApplied: raw.agentsMdApplied ?? false,
        agentsMdAttempted: raw.agentsMdAttempted ?? Boolean(raw.agentsMdApplied),
        ...(raw.agentsMdAppliedAt ? { agentsMdAppliedAt: raw.agentsMdAppliedAt } : {}),
      };
    }
    const legacyApplied = legacyFallback?.applied ?? false;
    const defaults = resolveDefaultOpeningDocs({
      whoamiEnabled: legacyFallback?.enabled,
    });
    return {
      persisted: false,
      whoamiEnabled: defaults.whoamiEnabled,
      whoamiApplied: legacyApplied,
      whoamiAttempted: legacyApplied,
      agentsMdEnabled: defaults.agentsMdEnabled,
      agentsMdApplied: false,
      agentsMdAttempted: false,
    };
  }
  private baseOpeningDocsMeta(
    prev: ThreadOpeningDocsMeta | undefined,
    legacyFallback?: { enabled?: boolean; applied?: boolean },
  ): ThreadOpeningDocsMeta {
    const legacyApplied = legacyFallback?.applied ?? false;
    if (prev) {
      const defaults = resolveDefaultOpeningDocs(prev);
      return {
        ...prev,
        whoamiEnabled: defaults.whoamiEnabled,
        whoamiApplied: prev.whoamiApplied ?? false,
        whoamiAttempted: prev.whoamiAttempted ?? Boolean(prev.whoamiApplied),
        agentsMdEnabled: defaults.agentsMdEnabled,
        agentsMdApplied: prev.agentsMdApplied ?? false,
        agentsMdAttempted: prev.agentsMdAttempted ?? Boolean(prev.agentsMdApplied),
      };
    }
    const defaults = resolveDefaultOpeningDocs({
      whoamiEnabled: legacyFallback?.enabled,
    });
    return {
      whoamiEnabled: defaults.whoamiEnabled,
      whoamiApplied: legacyApplied,
      whoamiAttempted: legacyApplied,
      agentsMdEnabled: defaults.agentsMdEnabled,
      agentsMdApplied: false,
      agentsMdAttempted: false,
    };
  }
  getThreadOpeningDocs(
    id: string,
    legacyFallback?: { enabled?: boolean; applied?: boolean },
  ): ResolvedThreadOpeningDocs {
    return this.resolveOpeningDocsMeta(this.read().threads[id]?.openingDocs, legacyFallback);
  }
  initializeThreadOpeningDocs(
    id: string,
    selection?: P.OpeningDocsSelection,
    legacyFallback?: { enabled?: boolean; applied?: boolean },
  ): ResolvedThreadOpeningDocs {
    let resolved!: ResolvedThreadOpeningDocs;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      const prev = row.openingDocs;
      if (prev) {
        const anyLocked = Boolean(
          prev.whoamiApplied || prev.whoamiAttempted || prev.agentsMdApplied || prev.agentsMdAttempted,
        );
        const prevDefaults = resolveDefaultOpeningDocs(prev);
        const nextDefaults = resolveDefaultOpeningDocs({
          whoamiEnabled: anyLocked ? prevDefaults.whoamiEnabled : (selection?.whoamiEnabled ?? prevDefaults.whoamiEnabled),
          agentsMdEnabled: anyLocked ? prevDefaults.agentsMdEnabled : (selection?.agentsMdEnabled ?? prevDefaults.agentsMdEnabled),
        });
        row.openingDocs = {
          ...prev,
          whoamiEnabled: nextDefaults.whoamiEnabled,
          whoamiApplied: prev.whoamiApplied ?? false,
          whoamiAttempted: prev.whoamiAttempted ?? Boolean(prev.whoamiApplied),
          agentsMdEnabled: nextDefaults.agentsMdEnabled,
          agentsMdApplied: prev.agentsMdApplied ?? false,
          agentsMdAttempted: prev.agentsMdAttempted ?? Boolean(prev.agentsMdApplied),
        };
      } else {
        const legacyApplied = legacyFallback?.applied ?? false;
        const defaults = resolveDefaultOpeningDocs({
          whoamiEnabled: selection?.whoamiEnabled ?? legacyFallback?.enabled,
          agentsMdEnabled: selection?.agentsMdEnabled,
        });
        row.openingDocs = {
          whoamiEnabled: defaults.whoamiEnabled,
          whoamiApplied: legacyApplied,
          whoamiAttempted: legacyApplied,
          agentsMdEnabled: defaults.agentsMdEnabled,
          agentsMdApplied: false,
          agentsMdAttempted: false,
        };
      }
      resolved = this.resolveOpeningDocsMeta(row.openingDocs);
    });
    return resolved;
  }
  updateThreadOpeningDocs(
    id: string,
    patch: { whoamiEnabled?: boolean; agentsMdEnabled?: boolean },
    opts?: { firstTurnSent?: boolean; legacyFallback?: { enabled?: boolean; applied?: boolean } },
  ): { updated: boolean; state: ResolvedThreadOpeningDocs } {
    let updated = false;
    let resolved!: ResolvedThreadOpeningDocs;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      const prev = row.openingDocs;
      const base = this.baseOpeningDocsMeta(prev, opts?.legacyFallback);
      const firstTurnLocked = Boolean(opts?.firstTurnSent);
      if (
        patch.whoamiEnabled !== undefined &&
        !firstTurnLocked &&
        !base.whoamiApplied &&
        !base.whoamiAttempted &&
        base.whoamiEnabled !== patch.whoamiEnabled
      ) {
        base.whoamiEnabled = patch.whoamiEnabled;
        updated = true;
      }
      if (
        patch.agentsMdEnabled !== undefined &&
        !firstTurnLocked &&
        !base.agentsMdApplied &&
        !base.agentsMdAttempted &&
        base.agentsMdEnabled !== patch.agentsMdEnabled
      ) {
        base.agentsMdEnabled = patch.agentsMdEnabled;
        updated = true;
      }
      if (updated || prev) {
        row.openingDocs = base;
      } else if (Object.keys(row).length === 0) {
        delete s.threads[id];
      }
      resolved = { ...this.resolveOpeningDocsMeta(base), persisted: Boolean(row.openingDocs) };
    });
    return { updated, state: resolved };
  }
  markThreadOpeningDocsAttempted(
    id: string,
    sent: { whoami?: boolean; agentsMd?: boolean },
    opts?: { legacyFallback?: { enabled?: boolean; applied?: boolean } },
  ): ResolvedThreadOpeningDocs {
    if (!sent.whoami && !sent.agentsMd) {
      return this.getThreadOpeningDocs(id, opts?.legacyFallback);
    }
    let resolved!: ResolvedThreadOpeningDocs;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      const next = this.baseOpeningDocsMeta(row.openingDocs, opts?.legacyFallback);
      if (sent.whoami) next.whoamiAttempted = true;
      if (sent.agentsMd) next.agentsMdAttempted = true;
      row.openingDocs = next;
      resolved = this.resolveOpeningDocsMeta(next);
    });
    return resolved;
  }
  clearThreadOpeningDocsAttempted(
    id: string,
    sent: { whoami?: boolean; agentsMd?: boolean },
    opts?: { legacyFallback?: { enabled?: boolean; applied?: boolean } },
  ): ResolvedThreadOpeningDocs {
    if (!sent.whoami && !sent.agentsMd) {
      return this.getThreadOpeningDocs(id, opts?.legacyFallback);
    }
    let resolved!: ResolvedThreadOpeningDocs;
    this.change((s) => {
      const row = s.threads[id];
      if (!row?.openingDocs) {
        resolved = this.resolveOpeningDocsMeta(undefined, opts?.legacyFallback);
        return;
      }
      const next = this.baseOpeningDocsMeta(row.openingDocs, opts?.legacyFallback);
      if (sent.whoami && !next.whoamiApplied) next.whoamiAttempted = false;
      if (sent.agentsMd && !next.agentsMdApplied) next.agentsMdAttempted = false;
      row.openingDocs = next;
      resolved = this.resolveOpeningDocsMeta(next);
    });
    return resolved;
  }
  markThreadOpeningDocsSent(
    id: string,
    sent: { whoami?: boolean; agentsMd?: boolean },
    opts?: { appliedAt?: string; legacyFallback?: { enabled?: boolean; applied?: boolean } },
  ): ResolvedThreadOpeningDocs {
    if (!sent.whoami && !sent.agentsMd) {
      return this.getThreadOpeningDocs(id, opts?.legacyFallback);
    }
    const stamp = opts?.appliedAt ?? new Date().toISOString();
    let resolved!: ResolvedThreadOpeningDocs;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      const next = this.baseOpeningDocsMeta(row.openingDocs, opts?.legacyFallback);
      if (sent.whoami) {
        next.whoamiAttempted = true;
        next.whoamiApplied = true;
        next.whoamiAppliedAt ??= stamp;
      }
      if (sent.agentsMd) {
        next.agentsMdAttempted = true;
        next.agentsMdApplied = true;
        next.agentsMdAppliedAt ??= stamp;
      }
      row.openingDocs = next;
      resolved = this.resolveOpeningDocsMeta(next);
    });
    return resolved;
  }
  hasPendingCallbacksCleanupRetry(id: string): boolean {
    return Boolean(this.read().threads[id]?.pendingCallbacksCleanupRetry);
  }
  getPendingCallbacksCleanupBatch(id: string): {
    retry: boolean;
    keys?: string[];
    overflowCount?: number;
  } {
    const row = this.read().threads[id];
    return {
      retry: Boolean(row?.pendingCallbacksCleanupRetry),
      ...(row?.pendingCallbackBatchKeys !== undefined ? { keys: [...row.pendingCallbackBatchKeys] } : {}),
      ...(row?.pendingCallbackBatchOverflow !== undefined
        ? { overflowCount: row.pendingCallbackBatchOverflow }
        : {}),
    };
  }
  setPendingCallbacksCleanupBatch(
    id: string,
    batch: { keys: string[]; overflowCount: number } | null,
  ) {
    this.change((s) => {
      if (batch) {
        const row = (s.threads[id] ??= {});
        row.pendingCallbacksCleanupRetry = true;
        row.pendingCallbackBatchKeys = [...batch.keys];
        row.pendingCallbackBatchOverflow = Math.max(0, Math.trunc(batch.overflowCount));
      } else if (s.threads[id]) {
        delete s.threads[id].pendingCallbacksCleanupRetry;
        delete s.threads[id].pendingCallbackBatchKeys;
        delete s.threads[id].pendingCallbackBatchOverflow;
        if (Object.keys(s.threads[id]).length === 0) delete s.threads[id];
      }
    });
  }
  setPendingCallbacksCleanupRetry(id: string, pending: boolean) {
    const current = Boolean(this.read().threads[id]?.pendingCallbacksCleanupRetry);
    if (current === pending) return;
    this.change((s) => {
      if (pending) {
        (s.threads[id] ??= {}).pendingCallbacksCleanupRetry = true;
      } else if (s.threads[id]) {
        delete s.threads[id].pendingCallbacksCleanupRetry;
        delete s.threads[id].pendingCallbackBatchKeys;
        delete s.threads[id].pendingCallbackBatchOverflow;
        if (Object.keys(s.threads[id]).length === 0) delete s.threads[id];
      }
    });
  }
  getCloseoutReminderState(id: string): { state?: "pending" | "sent"; requestId?: string } {
    const row = this.read().threads[id];
    return {
      ...(row?.closeoutReminderState ? { state: row.closeoutReminderState } : {}),
      ...(row?.closeoutRequestId ? { requestId: row.closeoutRequestId } : {}),
    };
  }
  claimCloseoutReminder(id: string, requestId: string): boolean {
    let claimed = false;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      if (row.closeoutReminderState === "sent" || row.closeoutReminderState === "pending") return;
      row.closeoutReminderState = "pending";
      row.closeoutRequestId = requestId;
      claimed = true;
    });
    return claimed;
  }
  markCloseoutReminderSent(id: string, requestId: string) {
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      row.closeoutReminderState = "sent";
      row.closeoutRequestId = requestId;
    });
  }
  rollbackCloseoutReminder(id: string, requestId: string) {
    this.change((s) => {
      const row = s.threads[id];
      if (!row || row.closeoutReminderState !== "pending") return;
      if (row.closeoutRequestId && row.closeoutRequestId !== requestId) return;
      delete row.closeoutReminderState;
      if (Object.keys(row).length === 0) delete s.threads[id];
    });
  }
  getAccountOverride(id: string): ThreadAccountOverride | undefined {
    const row = this.read().threads[id]?.accountOverride;
    return row ? { ...row } : undefined;
  }
  setAccountOverride(id: string, override: ThreadAccountOverride | null) {
    this.change((s) => {
      if (override === null) {
        if (s.threads[id]) delete s.threads[id].accountOverride;
        return;
      }
      (s.threads[id] ??= {}).accountOverride = ThreadAccountOverride.parse(override);
    });
  }
  consumeAccountSwitchBootstrap(id: string): string | undefined {
    let bootstrap: string | undefined;
    this.change((s) => {
      const override = s.threads[id]?.accountOverride;
      if (!override?.pendingBootstrap) return;
      bootstrap = override.pendingBootstrap;
      delete override.pendingBootstrap;
    });
    return bootstrap;
  }
  private pinEffectivePermissionBeforeUnlink(
    before: z.infer<typeof viewSchema> & { unreadable: boolean },
    after: z.infer<typeof viewSchema>,
    childId: string,
    globalMode: P.PermissionMode,
    projectIdByThreadId?: ThreadProjectIdLookup,
  ) {
    if (!before.threads[childId]?.parentThreadId) return;
    const childPid = this.lookupThreadProjectId(childId, undefined, projectIdByThreadId) ?? "";
    const clamped = this.resolveEffectivePermissionMode(childId, childPid, {
      state: before,
      globalMode,
      projectIdByThreadId,
    });
    (after.threads[childId] ??= {}).permissionMode = clamped;
  }
  updateThreadMetaAtomic(
    id: string,
    projectId: string,
    patch: Pick<P.UpdateThreadRequest, "permissionMode" | "parentThreadId" | "effort" | "pinned" | "favorited">,
    opts?: { projectIdByThreadId?: ThreadProjectIdLookup },
  ) {
    const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
    this.change((s, before) => {
      const currentRow = s.threads[id];
      const prevParentThreadId = currentRow?.parentThreadId ?? null;
      const nextParentThreadId =
        patch.parentThreadId !== undefined ? patch.parentThreadId : prevParentThreadId;
      const nextPermissionMode =
        patch.permissionMode !== undefined ? patch.permissionMode : (currentRow?.permissionMode ?? null);
      const explicitPermissionChange = patch.permissionMode !== undefined;
      const explicitParentAssign =
        patch.parentThreadId !== undefined && patch.parentThreadId !== null && patch.parentThreadId !== prevParentThreadId;
      const detachingParent = patch.parentThreadId === null && Boolean(before.threads[id]?.parentThreadId);

      if (nextParentThreadId) {
        if (explicitParentAssign || patch.parentThreadId !== undefined) {
          if (nextParentThreadId === id) throw httpError(400, "不能将对话设为自己的父对话");
          const visited = new Set<string>([id]);
          let cursor: string | undefined = nextParentThreadId;
          while (cursor) {
            if (visited.has(cursor)) throw httpError(400, "不能形成父子对话循环引用");
            visited.add(cursor);
            cursor = s.threads[cursor]?.parentThreadId;
          }
        }
        if (explicitPermissionChange || explicitParentAssign) {
          const parentPid = this.lookupThreadProjectId(nextParentThreadId, projectId, opts?.projectIdByThreadId) ?? projectId;
          const parentEffective = this.resolveEffectivePermissionMode(nextParentThreadId, parentPid, {
            state: s,
            globalMode,
            projectIdByThreadId: opts?.projectIdByThreadId,
          });
          if (nextPermissionMode !== null && isPermissionModeExceeding(nextPermissionMode, parentEffective)) {
            throw httpError(400, "子代理权限不能超过父对话");
          }
        }
      }

      if (detachingParent) {
        const clampedBeforeDetach = this.resolveEffectivePermissionMode(id, projectId, {
          state: before,
          globalMode,
          projectIdByThreadId: opts?.projectIdByThreadId,
        });
        const requestedEffective =
          patch.permissionMode === undefined
            ? (before.threads[id]?.permissionMode ?? s.projects[projectId] ?? globalMode)
            : patch.permissionMode === null
              ? (s.projects[projectId] ?? globalMode)
              : patch.permissionMode;
        const row = (s.threads[id] ??= {});
        row.permissionMode = minPermissionMode(requestedEffective, clampedBeforeDetach);
        delete row.parentThreadId;
      } else {
        if (patch.permissionMode !== undefined) {
          const row = (s.threads[id] ??= {});
          if (patch.permissionMode) row.permissionMode = patch.permissionMode;
          else delete row.permissionMode;
        }
        if (patch.parentThreadId !== undefined) {
          if (patch.parentThreadId === null) {
            if (s.threads[id]) delete s.threads[id].parentThreadId;
          } else {
            (s.threads[id] ??= {}).parentThreadId = patch.parentThreadId;
          }
        }
      }
      if (patch.effort !== undefined) {
        const normalized = typeof patch.effort === "string" ? patch.effort.trim() : null;
        if (!normalized) {
          if (s.threads[id]) delete s.threads[id].effort;
        } else {
          (s.threads[id] ??= {}).effort = normalized;
        }
      }
      if (patch.pinned !== undefined || patch.favorited !== undefined) {
        const nowIso = new Date().toISOString();
        if (patch.pinned !== undefined) {
          if (patch.pinned) {
            const row = (s.threads[id] ??= {});
            if (!row.pinned) row.pinnedAt = nowIso;
            else row.pinnedAt ??= nowIso;
            row.pinned = true;
          } else if (s.threads[id]) {
            delete s.threads[id].pinned;
            delete s.threads[id].pinnedAt;
          }
        }
        if (patch.favorited !== undefined) {
          if (patch.favorited) {
            const row = (s.threads[id] ??= {});
            if (!row.favorited) row.favoritedAt = nowIso;
            else row.favoritedAt ??= nowIso;
            row.favorited = true;
          } else if (s.threads[id]) {
            delete s.threads[id].favorited;
            delete s.threads[id].favoritedAt;
          }
        }
      }
      if (s.threads[id] && Object.keys(s.threads[id]).length === 0) {
        delete s.threads[id];
      }
    });
  }
  setParentThreadId(id: string, parentThreadId: string | null, projectIdByThreadId?: ThreadProjectIdLookup) {
    const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
    this.change((s, before) => {
      if (parentThreadId === null) {
        if (before.threads[id]?.parentThreadId) {
          this.pinEffectivePermissionBeforeUnlink(before, s, id, globalMode, projectIdByThreadId);
        }
        if (s.threads[id]) delete s.threads[id].parentThreadId;
        return;
      }
      if (parentThreadId === id) throw httpError(400, "不能将对话设为自己的父对话");
      const visited = new Set<string>([id]);
      let cursor: string | undefined = parentThreadId;
      while (cursor) {
        if (visited.has(cursor)) throw httpError(400, "不能形成父子对话循环引用");
        visited.add(cursor);
        cursor = s.threads[cursor]?.parentThreadId;
      }
      (s.threads[id] ??= {}).parentThreadId = parentThreadId;
    });
  }
  lockSensitiveLineage(id: string, reason: string) {
    const trimmed = reason.trim().slice(0, 500) || "敏感继承谱系已锁定";
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      if (!row.sensitiveLineageLocked) {
        row.sensitiveLineageLocked = { reason: trimmed, lockedAt: new Date().toISOString() };
      }
    });
  }
  orphanChildren(deletedParentIds: readonly string[], projectIdByThreadId?: ThreadProjectIdLookup): string[] {
    if (!deletedParentIds.length) return [];
    const dead = new Set(deletedParentIds);
    const promoted: string[] = [];
    const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
    this.change((s, before) => {
      for (const [tid, row] of Object.entries(s.threads)) {
        if (!dead.has(tid) && row.parentThreadId && dead.has(row.parentThreadId)) {
          this.pinEffectivePermissionBeforeUnlink(before, s, tid, globalMode, projectIdByThreadId);
          delete row.parentThreadId;
          promoted.push(tid);
        }
      }
    });
    return promoted;
  }
  removeAndOrphan(threadId: string, projectIdByThreadId?: ThreadProjectIdLookup) {
    const promoted: string[] = [], relinked: string[] = [];
    const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
    this.change((s, before) => {
      const removed = s.threads[threadId]?.worktree;
      for (const [tid, row] of Object.entries(s.threads)) {
        if (tid !== threadId && row.parentThreadId === threadId) {
          this.pinEffectivePermissionBeforeUnlink(before, s, tid, globalMode, projectIdByThreadId);
          delete row.parentThreadId;
          promoted.push(tid);
        }
      }
      delete s.threads[threadId];
      for (const [tid, row] of Object.entries(s.threads)) {
        // Keep the source read-only, even after its successor has left the project.
        const from = row.worktree;
        if (removed && from?.status === "handed_off" && from.handedOffTo === threadId &&
            from.path === removed.path && from.branch === removed.branch && (from.subdir ?? "") === (removed.subdir ?? "")) {
          relinked.push(tid);
          if (removed.status === "handed_off" && removed.handedOffTo) {
            from.handedOffTo = removed.handedOffTo;
          } else {
            delete from.handedOffTo;
            if (removed.mergeCommit && removed.mergedAt) {
              from.mergeCommit = removed.mergeCommit;
              from.mergedAt = removed.mergedAt;
            } else if (removed.status === "discarded" || removed.discardedAt) {
              // Legacy copies lack a timestamp. Record when this predecessor learned of the discard.
              from.discardedAt = removed.discardedAt ?? new Date().toISOString();
            }
          }
        }
      }
    });
    return { promoted, relinked };
  }
  runtime(id: string, patch: P.ThreadRuntimeInfo, clearKeys: (keyof P.ThreadRuntimeInfo)[] = []) {
    let result!: P.ThreadRuntimeInfo;
    this.change((s) => {
      const row = (s.threads[id] ??= {});
      const previous = row.runtime ?? {};
      const base: Record<string, unknown> = { ...previous };
      for (const key of clearKeys) delete base[key];
      result = row.runtime = P.ThreadRuntimeInfo.parse({
        ...base,
        ...patch,
        revision: (previous.revision ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      });
    }, undefined, id);
    return result;
  }
  prune(projectIds: Set<string>, threadIds: Set<string>) {
    const state = this.read();
    const projects = Object.keys(state.projects).filter((id) => !projectIds.has(id));
    const threads = Object.keys(state.threads).filter((id) => !threadIds.has(id));
    const orphaned = Object.entries(state.threads)
      .filter(([id, row]) => threadIds.has(id) && row.parentThreadId && !threadIds.has(row.parentThreadId))
      .map(([id]) => id);
    const archives = Object.keys(state.archivedProjects).filter(id => !projectIds.has(id));
    const metaIds = Object.keys(state.projectMeta).filter((id) => !projectIds.has(id));
    if (!state.unreadable && needsCatalogMigration(this.raw())) {
      try {
        this.change(() => { /* Repack the latest disk state under the existing file lock. */ });
      } catch (error) {
        console.warn("历史对话目录迁移失败，保留原配置，下次启动重试", error);
      }
    }
    const disk = state.unreadable ? undefined : this.raw().archivedProjects;
    const diskMeta = state.unreadable ? undefined : this.raw().projectMeta;
    if (projects.length || threads.length || orphaned.length || archives.length || metaIds.length || (disk && typeof disk === "object" && Object.keys(disk).some(id=>!projectIds.has(id))) || (diskMeta && typeof diskMeta === "object" && Object.keys(diskMeta).some(id=>!projectIds.has(id)))) {
      const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
      this.change((s, before) => {
        for (const id of orphaned) {
          if (s.threads[id]) {
            this.pinEffectivePermissionBeforeUnlink(before, s, id, globalMode);
            delete s.threads[id].parentThreadId;
          }
        }
        for (const id of archives) delete s.archivedProjects[id];
        for (const id of metaIds) delete s.projectMeta[id];
        for (const id of projects) delete s.projects[id];
        for (const id of threads) delete s.threads[id];
      },id=>!projectIds.has(id));
    }
  }
  remove(project: string | null, threads: string[], projectIdByThreadId?: ThreadProjectIdLookup) {
    const dead = new Set(threads);
    const globalMode = this.safeSettings().defaultPermissionMode ?? "ask";
    this.change((s, before) => {
      for (const [tid, row] of Object.entries(s.threads)) {
        if (!dead.has(tid) && row.parentThreadId && dead.has(row.parentThreadId)) {
          this.pinEffectivePermissionBeforeUnlink(before, s, tid, globalMode, projectIdByThreadId);
          delete s.threads[tid].parentThreadId;
        }
      }
      if (project) { delete s.projects[project]; delete s.archivedProjects[project]; delete s.projectMeta[project]; }
      for (const id of threads) delete s.threads[id];
    },id=>id===project);
  }
}
