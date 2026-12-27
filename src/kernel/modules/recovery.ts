import { unpackConnection } from "./settingsMcp";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { getSnapshot, restoreSnapshot, captureConfigPreWriteSnapshot } from "../gitSnapshot";
import { loadKernelNodes, saveKernelNodes } from "../config";
import { httpError, now, type IndexDb } from "../db";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { sealGcm, unsealGcm } from "../../infra/secretBox";
import { loadOrCreateProtectedKey } from "../../infra/secretStore";
import type { BotManager } from "../botManager";
import type { EventBus } from "../eventBus";
import type { TrashStore } from "../trashStore";
import type { McpRegistry } from "../mcpRegistry";

import { createRoomService } from "../rooms/roomService";
import type { ConversationMeta } from "../conversationMeta";
export function createRecoveryService(
  dir: string,
  db: IndexDb,
  bots: BotManager,
  bus: EventBus,
  trash: TrashStore,
  mcp: McpRegistry,
  nodeConfigs: () => P.MachineNodeConfig[],
  meta: ConversationMeta,
) {
  const resources = {
    schedules: ["schedules", "schedule_id", "schedule"],
    tools: ["toolbox_items", "tool_id", "tool"],
    threads: ["threads", "thread_id", "thread"],
    bots: ["bots", "bot_id", "bot"],
    projects: ["projects", "project_id", "project"],
  } as const;
  const nodeTokenKey = () =>
    loadOrCreateProtectedKey({
      dataDir: dir,
      purpose: "governance-node-tokens",
      scope: "nodes",
    }).key;
  function sealNodeTokens(relPath: string, tokens: Array<{ nodeId: string; baseUrl: string; token: string }>) {
    const nonEmpty = tokens.filter((t) => Boolean(t.token));
    if (!nonEmpty.length) return;
    try {
      const storage = createModuleStorage(dir, "governance");
      const sealed = sealGcm(nodeTokenKey(), JSON.stringify(nonEmpty), relPath);
      storage.writeJson(relPath, sealed);
    } catch (error) {
      console.warn("节点令牌密封备份失败，恢复后可能需要重新配对:", error);
    }
  }
  function unsealNodeTokens(relPath: string): Array<{ nodeId: string; baseUrl: string; token: string }> {
    try {
      const storage = createModuleStorage(dir, "governance");
      const box = storage.readJson(
        relPath,
        z.object({ nonceB64: z.string(), tagB64: z.string(), dataB64: z.string() }),
      );
      if (!box) return [];
      const plain = unsealGcm(nodeTokenKey(), { nonce: box.nonceB64, tag: box.tagB64, data: box.dataB64 }, relPath);
      return z
        .array(z.object({ nodeId: z.string(), baseUrl: z.string(), token: z.string() }))
        .parse(JSON.parse(plain.toString("utf8")));
    } catch {
      return [];
    }
  }
  function configSnapshot(file: string, reason: string) {
    if (file !== "nodes.json" || !fs.existsSync(path.join(dir, file)))
      return captureConfigPreWriteSnapshot({ dataDir: dir, filePaths: [file], reason });
    // Pairing credentials are excluded from public history; keep sealed copy locally to restore remote tokens.
    const liveNodes = loadKernelNodes(dir);
    const storage = createModuleStorage(dir, "governance");
    const shadow = fs.mkdtempSync(path.join(storage.ensure(), "node-snapshot-"));
    try {
      saveKernelNodes(
        shadow,
        liveNodes.map((n) => ({ ...n, token: "" })),
      );
      const snapshot = {
        ...captureConfigPreWriteSnapshot({ dataDir: shadow, filePaths: [file], reason }),
        root: dir,
      };
      storage.writeJson("snapshots/" + snapshot.snapshotId + ".json", snapshot);
      sealNodeTokens(
        "snapshots/" + snapshot.snapshotId + ".node-tokens.json",
        liveNodes.map((n) => ({ nodeId: n.nodeId, baseUrl: n.baseUrl, token: n.token })),
      );
      return snapshot;
    } finally {
      fs.rmSync(shadow, { recursive: true, force: true });
    }
  }
  function recipePath(botId: string) {
    bots.get(botId);
    return path.join(
      dir,
      "bots",
      "recipes",
      z
        .string()
        .regex(/^[a-zA-Z0-9_-]+$/)
        .parse(botId) + ".md",
    );
  }
  function restoreConfig(snapshotId: string, expectedAfterHashes?: Record<string, string>) {
    const previous = getSnapshot(snapshotId, dir);
    let paired: P.MachineNodeConfig[] = [];
    if (
      previous?.files.some((f) => f.relPath === "nodes.json" && f.existed) &&
      fs.existsSync(path.join(dir, "nodes.json"))
    ) {
      try {
        paired = loadKernelNodes(dir);
      } catch (error) {
        if (expectedAfterHashes) throw httpError(409, "该设置之后又被改过");
        console.warn("节点配置已损坏，恢复后需要重新配对");
      }
    }
    const snapshot = restoreSnapshot(snapshotId, dir, expectedAfterHashes);
    if (snapshot.files.some((f) => f.relPath === "nodes.json" && f.existed)) {
      const sealedTokens = unsealNodeTokens("snapshots/" + snapshotId + ".node-tokens.json");
      saveKernelNodes(
        dir,
        loadKernelNodes(dir).map((n) => ({
          ...n,
          token:
            paired.find((p) => p.nodeId === n.nodeId && p.baseUrl === n.baseUrl && p.token)?.token ??
            sealedTokens.find((p) => p.nodeId === n.nodeId && p.baseUrl === n.baseUrl && p.token)?.token ??
            "",
        })),
      );
      bus.emit({ type: "nodes-updated" });
    }
  }
  function saveDeleted(section: string, id: string, caller: string) {
    if (section === "nodes") {
      const node = nodeConfigs().find((n) => n.nodeId === decodeURIComponent(id));
      if (node && !node.isLocal) {
        const item = trash.put({
          kind: "node",
          title: node.label,
          resourceId: node.nodeId,
          deletedBy: caller,
          payload: { ...node, token: "" },
        });
        sealNodeTokens("trash/" + item.trashId + ".node-token.json", [
          { nodeId: node.nodeId, baseUrl: node.baseUrl, token: node.token },
        ]);
        return item;
      }
    }
    if (!Object.hasOwn(resources, section)) return;
    const [table, key, kind] = resources[section as keyof typeof resources];
    const rows = db.sql.prepare("SELECT * FROM " + table + " WHERE " + key + "=?").all(id);
    if (!rows.length) return;
    const tables: Record<string, typeof rows> = { [table]: rows };
    const files: Record<string, string> = {};
    const linkedToolIds =
      kind === "project"
        ? db.sql
            .prepare("SELECT tool_id FROM toolbox_items WHERE project_id=?")
            .all(id)
            .map((r) => String(r.tool_id))
        : undefined;
    if (kind === "project") {
      for (const name of ["threads", "schedules"])
        tables[name] = db.sql.prepare("SELECT * FROM " + name + " WHERE project_id=?").all(id);
      for (const name of ["touched_files", "idempotency_requests"])
        tables[name] = db.sql
          .prepare(
            "SELECT * FROM " +
              name +
              " WHERE thread_id IN (SELECT thread_id FROM threads WHERE project_id=?)",
          )
          .all(id);
    }
    if (kind === "thread") {
      for (const name of ["touched_files", "idempotency_requests"])
        tables[name] = db.sql.prepare("SELECT * FROM " + name + " WHERE thread_id=?").all(id);
    }
    if (kind === "bot") {
      files["recipes/" + id + ".md"] = bots.getRecipe(id).content;
      const handoffs = path.join(dir, "bots/handoffs");
      if (fs.existsSync(handoffs)) {
        for (const f of fs.readdirSync(handoffs))
          if (f.startsWith(id + "-") && f.endsWith(".md"))
            files["handoffs/" + f] = fs.readFileSync(path.join(handoffs, f), "utf8");
      }
    }
    const attachments: Record<string, unknown> = {};
    if (kind === "project")
      attachments.conversations = meta.projectBackup(id, tables.threads.map(t=>String(t.thread_id)));
    if (kind === "thread") {
      const threadMeta = meta.read().threads[id];
      if (threadMeta) {
        const { runtime: _r, ...rest } = threadMeta;
        attachments.threadMeta = rest;
      }
    }
    if (kind === "bot") {
      attachments.requests = db.sql
        .prepare(
          "SELECT * FROM idempotency_requests WHERE thread_id=? ORDER BY created_at DESC, request_id DESC LIMIT 500",
        )
        .all("bot:" + id);
      const botRecord = bots.get(id);
      const activePrimaryThreadId =
        botRecord.activeThreadId
          ? (() => {
              try {
                const activeThread = db.thread(botRecord.activeThreadId);
                return activeThread.originKind === "bot" && !activeThread.archived && !activeThread.rolloverRetired
                  ? activeThread.threadId
                  : null;
              } catch {
                return null;
              }
            })()
          : null;
      attachments.activeThreadId = activePrimaryThreadId;
      if (botRecord.enabled === false || botRecord.effort || botRecord.projectId || botRecord.useWorktree || botRecord.worktreeBaseBranch) {
        attachments.binding = {
          enabled: botRecord.enabled, effort: botRecord.effort,
          projectId: botRecord.projectId ?? null,
          useWorktree: Boolean(botRecord.useWorktree),
          worktreeBaseBranch: botRecord.worktreeBaseBranch ?? null,
        };
      }
    }
    if (kind === "tool") {
      const file = path.join(dir, "toolbox-logs", id + ".log");
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
        attachments.log = redactSecrets(fs.readFileSync(file, "utf8")).slice(-16000);
    }
    const title = kind === "thread" ? String(rows[0].title ?? id) : String(rows[0].name ?? id);
    return trash.put({
      attachments,
      kind,
      resourceId: id,
      title,
      deletedBy: caller,
      payload: { tables, files, linkedToolIds },
    });
  }
  function restore(id: string) {
    return trash.restore(id, (item) => {
      if (item.kind === "mcp") {
        mcp.restoreFromTrash(unpackConnection(item.payload));
        bus.emit({ type: "trash-updated", trashId: id });
        return;
      }
      if (item.kind === "node") {
        const node = P.MachineNodeConfig.parse(item.payload);
        const sealed = unsealNodeTokens("trash/" + item.trashId + ".node-token.json");
        const preservedToken =
          sealed.find((p) => p.nodeId === node.nodeId && p.baseUrl === node.baseUrl)?.token ?? "";
        saveKernelNodes(dir, [...nodeConfigs(), { ...node, token: preservedToken }]);
        bus.emit({ type: "nodes-updated" });
        return;
      }
      if (item.kind === "generic" && item.resourceId.startsWith("room:")) {
        createRoomService({ dir, bus }).restoreRoomFromSnapshot(item.payload);
        bus.emit({ type: "trash-updated", trashId: id });
        return;
      }
      const payload = z
        .object({
          linkedToolIds: z.array(z.string()).default([]),
          tables: z.record(
            z.string(),
            z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
          ),
          files: z.record(z.string(), z.string()),
        })
        .parse(item.payload);
      const written: {file:string; backup?:string}[] = [];
      function replaceFile(file:string, root:string, content:string) {
        const parent = fs.realpathSync(path.dirname(file));
        const allowed = path.join(fs.realpathSync(dir), root);
        if (parent !== allowed && !parent.startsWith(allowed + path.sep)) throw httpError(403,"恢复路径超出范围");
        const target = path.join(parent,path.basename(file));
        const temp = path.join(parent,".restore-"+randomUUID());
        const prior = fs.lstatSync(target,{throwIfNoEntry:false});
        if (prior && !prior.isFile()) throw httpError(409,"恢复目标不是普通文件");
        const backup = prior ? temp+".original" : undefined;
        const fd = fs.openSync(temp,"wx",0o600);
        let linked = false;
        try {
          try { fs.writeFileSync(fd,content); } finally { fs.closeSync(fd); }
          if (backup) {
            fs.linkSync(target,backup);
            linked = true;
          }
          fs.renameSync(temp,target);
          written.push({file:target,backup});
        } catch (error) {
          fs.rmSync(temp,{force:true});
          if (linked && backup) fs.rmSync(backup,{force:true});
          throw error;
        }
      }
      let restoredActiveThreadId: string | null = null;
      try {
        db.transaction(() => {
          if (item.kind === "bot" && item.attachments?.requests)
            payload.tables.idempotency_requests = z
              .array(
                z.object({
                  thread_id: z.literal("bot:" + item.resourceId),
                  request_id: z.string(),
                  run_id: z.string(),
                  created_at: z.string(),
                  response_json: z.string(),
                }),
              )
              .parse(item.attachments.requests);
          if (item.kind === "tool" && typeof item.attachments?.log === "string") {
            const file = path.join(dir, "toolbox-logs", z.uuid().parse(item.resourceId) + ".log");
            replaceFile(file,"toolbox-logs",item.attachments.log);
          }
          if (item.kind === "thread") {
            const threadRow = payload.tables.threads?.[0];
            const projectId = typeof threadRow?.project_id === "string" ? threadRow.project_id : "";
            const proj = projectId ? db.sql.prepare("SELECT 1 FROM projects WHERE project_id=?").get(projectId) : undefined;
            if (!proj) throw httpError(409, "所属项目已删除，请先恢复项目");
          }
          for (const [table, rows] of Object.entries(payload.tables)) {
            if (
              ![
                "projects",
                "threads",
                "schedules",
                "toolbox_items",
                "bots",
                "touched_files",
                "idempotency_requests",
              ].includes(table)
            )
              throw Error("Unknown restore table");
            for (const row of rows) {
              if (table === "toolbox_items" && row.status === "running") row.status = "stopped";
              if (table === "threads" && (row.status === "running" || row.status === "waiting_approval")) {
                row.status = "error";
                row.error_message = "对话已中断，已产出部分已保留，可重试";
              }
              if (table === "threads") {
                row.queued_count = 0;
              }
              if (table === "threads" && typeof row.previous_thread_id === "string") {
                const prevExists = db.sql.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(row.previous_thread_id);
                if (!prevExists) row.previous_thread_id = null;
              }
              if (table === "bots" && item.kind === "bot") {
                const restoredBotId = typeof row.bot_id === "string" ? row.bot_id : item.resourceId;
                const hasExplicitActiveAttachment = Boolean(
                  item.attachments && Object.hasOwn(item.attachments, "activeThreadId"),
                );
                const candidateActiveId = hasExplicitActiveAttachment
                  ? (typeof item.attachments?.activeThreadId === "string" ? item.attachments.activeThreadId : null)
                  : (typeof row.active_thread_id === "string" ? row.active_thread_id : null);
                if (candidateActiveId && !row.archived) {
                  const activeRow = db.sql
                    .prepare("SELECT thread_id, origin_kind, bot_id FROM threads WHERE thread_id=?")
                    .get(candidateActiveId) as
                    | { thread_id?: unknown; origin_kind?: unknown; bot_id?: unknown }
                    | undefined;
                  if (
                    activeRow &&
                    activeRow.origin_kind === "bot" &&
                    (activeRow.bot_id == null || activeRow.bot_id === restoredBotId)
                  ) {
                    row.active_thread_id = candidateActiveId;
                    restoredActiveThreadId = candidateActiveId;
                  } else {
                    row.active_thread_id = null;
                  }
                } else if (hasExplicitActiveAttachment && !candidateActiveId) {
                  row.active_thread_id = null;
                } else if (
                  typeof row.active_thread_id === "string" &&
                  !db.sql.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(row.active_thread_id)
                ) {
                  row.active_thread_id = null;
                }
                if (typeof row.previous_thread_id === "string" && !db.sql.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(row.previous_thread_id)) {
                  row.previous_thread_id = null;
                }
                row.status = "idle";
              }
              const keys = Object.keys(row);
              if (!keys.every((k) => /^[a-z_]+$/.test(k))) throw Error("Invalid restore column");
              db.sql
                .prepare(
                  "INSERT INTO " +
                    table +
                    " (" +
                    keys.join(",") +
                    ") VALUES (" +
                    keys.map(() => "?").join(",") +
                    ")",
                )
                .run(...Object.values(row));
              if (table === "bots" && item.kind === "bot" && restoredActiveThreadId) {
                const restoredBotId = typeof row.bot_id === "string" ? row.bot_id : item.resourceId;
                db.sql
                  .prepare(
                    "UPDATE threads SET bot_id=?, archived=0, rollover_retired=0, archive_batch_id=NULL, updated_at=? WHERE thread_id=?",
                  )
                  .run(restoredBotId, now(), restoredActiveThreadId);
              }
            }
          }
          if (item.kind === "thread") {
            if (item.attachments?.threadMeta) {
              meta.restoreThread(item.resourceId, item.attachments.threadMeta);
            }
            trash.restoreTranscript(item.resourceId);
          }
          if (item.kind === "project") {
            if (item.attachments?.conversations)
              meta.restoreProject(item.resourceId, payload.tables.threads.map(t=>String(t.thread_id)), item.attachments.conversations);
            for (const row of payload.tables.threads ?? []) {
              if (typeof row.thread_id === "string" && row.thread_id) {
                trash.restoreTranscript(row.thread_id);
              }
            }
            const relink = db.sql.prepare("UPDATE toolbox_items SET project_id=? WHERE tool_id=?");
            for (const toolId of payload.linkedToolIds) relink.run(item.resourceId, toolId);
          }
          for (const [rel, content] of Object.entries(payload.files)) {
            if (!/^(recipes|handoffs)\/[\w-]+\.md$/.test(rel)) throw Error("Invalid recipe path");
            const file = path.join(dir, "bots", rel);
            replaceFile(file,"bots",content);
          }
        });
      } catch (error) {
        for (const {file,backup} of written.reverse()) {
          if (backup) fs.renameSync(backup,file); else fs.unlinkSync(file);
        }
        throw error;
      }
      for (const {backup} of written) if (backup) fs.unlinkSync(backup);
      const key = item.resourceId;
      if (item.kind === "bot") {
        if (item.attachments?.binding && typeof item.attachments.binding === "object") {
          bots.restoreBinding(key, item.attachments.binding as { projectId?: string | null; useWorktree?: boolean; worktreeBaseBranch?: string | null });
        }
        if (restoredActiveThreadId) {
          bus.emit({ type: "thread-updated", thread: meta.thread(db.thread(restoredActiveThreadId)) });
        }
        bus.emit({ type: "bot-updated", bot: bots.get(key) });
      }
      if (item.kind === "thread") bus.emit({ type: "thread-updated", thread: meta.thread(db.thread(key)) });
      if (item.kind === "schedule") bus.emit({ type: "schedule-updated", schedule: db.schedule(key) });
      if (item.kind === "tool") bus.emit({ type: "tool-updated", tool: db.tool(key) });
      if (item.kind === "project") {
        bus.emit({ type: "project-updated", project: db.project(key) });
        for (const tool of db.tools().filter((t) => t.projectId === key))
          bus.emit({ type: "tool-updated", tool });
        for (const t of db.threads().filter((t) => t.projectId === key))
          bus.emit({ type: "thread-updated", thread: t });
        for (const schedule of db.schedules().filter((s) => s.projectId === key))
          bus.emit({ type: "schedule-updated", schedule });
      }
      bus.emit({ type: "trash-updated", trashId: id });
    });
  }
  return { resources, saveDeleted, configSnapshot, restore, restoreConfig, recipePath };
}
