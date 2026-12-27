import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { describe, expect, it, onTestFinished } from "vitest";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { evaluateUnifiedAlerts } from "../src/kernel/alerts/unifiedAlerts";
import { BotManager, BOT_RECIPE_PRESETS, type BotManagerDeps } from "../src/kernel/botManager";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import type { KernelContext } from "../src/kernel/modules/context";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { TrashStore } from "../src/kernel/trashStore";
import { fetchAllNodesTrayThreads, trayMemoryLabel } from "../src/main/trayTicker";
import { KernelSnapshot, type UnifiedScheduleEntry } from "../src/shared/protocol";
import { normalizeTaskExitStatus } from "../src/shared/taskExitCode";
import { fixture } from "./kernelFixture";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("v0.2.7 S2-A kernel, alerts, trash, bots & tray deliverables", () => {
  it("F-088 AlertStateStore: ack stays closed, reopens ONLY on severity worsen or content change, snooze 1d/7d, and anti-zombie on source disconnect", () => {
    const dir = makeTempDir("v027-alert-store-");
    const alerts = new AlertStateStore(dir);
    const t0 = Date.parse("2026-12-07T00:00:00Z");

    const baseAlert = {
      id: "ops:disk:root",
      nodeId: "node-1",
      source: "ops",
      severity: "warn" as const,
      title: "磁盘空间不足",
      summary: "可用空间低于 15%",
    };

    // 1. Initial observe -> active
    let list = alerts.reconcile([baseAlert], new Set(), t0);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "ops:disk:root", status: "active", reopenCount: 0 });

    // 2. Ack ("知道了") -> stays acked on identical re-eval
    const acked = alerts.ack("ops:disk:root", t0 + 1000);
    expect(acked?.status).toBe("acked");
    list = alerts.reconcile([baseAlert], new Set(), t0 + 60_000);
    expect(list[0].status).toBe("acked");

    // 3. Source disconnects / probe fails -> MUST NOT auto-resolve! Anti-zombie keeps acked state!
    list = alerts.reconcile([], new Set(["ops"]), t0 + 120_000);
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe("acked");

    // Source reconnects with same alert -> still acked (no zombie re-popup)
    list = alerts.reconcile([baseAlert], new Set(), t0 + 180_000);
    expect(list[0].status).toBe("acked");
    expect(list[0].reopenCount).toBe(0);

    // 4. Severity worsens (warn -> critical) -> reopens!
    list = alerts.reconcile([{ ...baseAlert, severity: "critical" }], new Set(), t0 + 240_000);
    expect(list[0].status).toBe("active");
    expect(list[0].reopenCount).toBe(1);

    // 5. Ack again, then substantive content fingerprint changes -> reopens!
    alerts.ack("ops:disk:root", t0 + 250_000);
    list = alerts.reconcile(
      [{ ...baseAlert, severity: "critical", summary: "可用空间低于 2%，服务即将只读" }],
      new Set(),
      t0 + 300_000,
    );
    expect(list[0].status).toBe("active");
    expect(list[0].reopenCount).toBe(2);

    // 6. Snooze 1d -> suppressed during 24h, reopens after 1d
    const snoozed1d = alerts.snooze("ops:disk:root", { duration: "1d" }, t0 + 310_000);
    expect(snoozed1d?.status).toBe("snoozed");
    list = alerts.reconcile([baseAlert], new Set(), t0 + 310_000 + 23 * 3600_000);
    expect(list[0].status).toBe("snoozed");
    list = alerts.reconcile([baseAlert], new Set(), t0 + 310_000 + 24 * 3600_000 + 1);
    expect(list[0].status).toBe("active");

    // 7. Snooze 7d -> suppressed for 7 days
    const snoozed7d = alerts.snooze("ops:disk:root", { duration: "7d" }, t0 + 400_000);
    expect(snoozed7d?.status).toBe("snoozed");
    list = alerts.reconcile([baseAlert], new Set(), t0 + 400_000 + 6 * 86_400_000);
    expect(list[0].status).toBe("snoozed");
    list = alerts.reconcile([baseAlert], new Set(), t0 + 400_000 + 7 * 86_400_000 + 1);
    expect(list[0].status).toBe("active");
  });

  it("F-088 & §1.3: kernel GET /api/alerts, ack/snooze HTTP E2E + silence on quota-query-only failure", async () => {
    const f = await fixture();
    const baseline = await f.client.getAlerts();
    await f.client.createNotification({ title: "备份失败", message: "restic snapshot failed", level: "error" });
    // §1.3 noise filter: quota-query-only notification must stay silent
    await f.client.createNotification({ title: "wham/usage 额度查询 401", message: "quota query timeout", level: "warn" });

    const res = await f.client.getAlerts();
    expect(res.observedAt).toBeTruthy();
    expect(res.generatedAt).toBeTruthy();
    expect(res.alerts.some((a) => a.title === "备份失败" && a.status === "active")).toBe(true);
    expect(res.alerts.some((a) => a.title.includes("wham/usage"))).toBe(false);
    expect(res.counts.active).toBe(baseline.counts.active + 1);

    const target = res.alerts.find((a) => a.title === "备份失败")!;
    const ackRes = await f.client.ackAlert(target.id);
    expect(ackRes.ok).toBe(true);
    expect(ackRes.alert.status).toBe("acked");

    const afterAck = await f.client.getAlerts();
    expect(afterAck.counts.active).toBe(baseline.counts.active);
    expect(afterAck.counts.acked).toBe(baseline.counts.acked + 1);
    expect(afterAck.alerts.find((a) => a.id === target.id)?.status).toBe("acked");

    const snoozeRes = await f.client.snoozeAlert(target.id, { duration: "7d" });
    expect(snoozeRes.ok).toBe(true);
    expect(snoozeRes.alert.status).toBe("snoozed");
    expect(snoozeRes.alert.snoozedUntil).toBeTruthy();
  });

  it("F-083: single-source normalizeTaskExitStatus treats macOS launchd LastExitStatus 15/-15 as benign idle", () => {
    const mk = (patch: Partial<UnifiedScheduleEntry>): UnifiedScheduleEntry => ({
      id: "s1",
      name: "launchd-job",
      machine: "mac",
      source: "launchd",
      schedule: null,
      lastRunAt: null,
      nextRunAt: null,
      lastStatus: null,
      enabled: true,
      detail: "",
      ...patch,
    });
    expect(normalizeTaskExitStatus({ source: "launchd", lastStatus: "PID - / LastExitStatus 15" })).toMatchObject({
      status: "idle",
      failed: false,
    });
    expect(normalizeTaskExitStatus({ source: "launchd", lastStatus: "PID - / LastExitStatus -15" })).toMatchObject({
      status: "idle",
      failed: false,
    });
    expect(normalizeTaskExitStatus({ lastStatus: "PID - / LastExitStatus 15" })).toMatchObject({
      status: "idle",
      failed: false,
    });
    expect(normalizeTaskExitStatus({ lastStatus: "267009" })).toMatchObject({
      status: "running",
      failed: false,
      label: "运行中",
    });
    expect(normalizeTaskExitStatus({ lastStatus: "267011" })).toMatchObject({
      status: "idle",
      failed: false,
      label: "尚未运行",
    });
    expect(normalizeTaskExitStatus({ lastStatus: "267014" })).toMatchObject({
      status: "idle",
      failed: false,
      label: "已终止",
    });
    expect(normalizeTaskExitStatus(mk({ lastStatus: "PID - / LastExitStatus 15" })).failed).toBe(false);
    expect(normalizeTaskExitStatus(mk({ lastStatus: "PID - / LastExitStatus -15" })).failed).toBe(false);
    expect(normalizeTaskExitStatus(mk({ lastStatus: null, lastExitCode: 15 })).failed).toBe(false);
    expect(normalizeTaskExitStatus(mk({ lastStatus: "PID - / LastExitStatus 78" })).failed).toBe(true);
    expect(normalizeTaskExitStatus(mk({ lastStatus: "PID 421 / LastExitStatus 15" })).failed).toBe(false);
  });

  it("F-016: DELETE /api/threads/:id moves normal thread + .jsonl into trash without gavel, supports restore, and permanently deletes .jsonl on purge", async () => {
    const f = await fixture();
    const project = await f.project();
    const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "可恢复对话" });
    await f.message(thread.threadId, "保留这段历史记录");
    await f.done(thread.threadId);

    const liveJsonl = path.join(f.dataDir, "threads", `${thread.threadId}.jsonl`);
    expect(fs.existsSync(liveJsonl)).toBe(true);

    // Direct delete succeeds without 428 gavel
    await f.client.deleteThread(thread.threadId);
    expect(fs.existsSync(liveJsonl)).toBe(false);
    expect((await f.client.snapshot()).threads.some((t) => t.threadId === thread.threadId)).toBe(false);

    const trashItems = await f.client.listTrashItems();
    const trashed = trashItems.find((item) => item.kind === "thread" && item.resourceId === thread.threadId);
    expect(trashed).toBeTruthy();

    // Restore from trash brings back DB thread + .jsonl transcript
    await f.client.restoreTrashItem(trashed!.trashId);
    expect(fs.existsSync(liveJsonl)).toBe(true);
    const restoredDetail = await f.client.getThreadDetail(thread.threadId);
    expect(restoredDetail.items.some((i) => i.type === "user" && i.text === "保留这段历史记录")).toBe(true);

    // Delete again and permanently purge -> physically wipes .jsonl
    await f.client.deleteThread(thread.threadId);
    const trashed2 = (await f.client.listTrashItems()).find((i) => i.kind === "thread" && i.resourceId === thread.threadId)!;
    const parkedJsonl = path.join(f.dataDir, "modules/governance/trash/transcripts", `${thread.threadId}.jsonl`);
    expect(fs.existsSync(parkedJsonl)).toBe(true);

    const gavelErr = await f.client
      .request(`/api/trash/${encodeURIComponent(trashed2.trashId)}`, z.unknown(), { method: "DELETE" })
      .then(
        () => null,
        (err) => err as { code?: string; ticket?: { id: string } },
      );
    expect(gavelErr?.code).toBe("GAVEL_REQUIRED");
    // v0.3.13 explicit two-step mode for withGavelTicket retry
    await f.client.confirmGavelTicket(gavelErr!.ticket!.id, { autoExecute: false });
    await f.client
      .withGavelTicket(gavelErr!.ticket!.id)
      .request(`/api/trash/${encodeURIComponent(trashed2.trashId)}`, z.unknown(), { method: "DELETE" });
    expect(fs.existsSync(parkedJsonl)).toBe(false);
    expect(fs.existsSync(liveJsonl)).toBe(false);
  });

  it("F-092: clears 4 hard-locked presets, cascades bound thread cleanup on bot delete, supports project/worktree + whoami.md, and fixes first-write undoSpec ENOENT", async () => {
    expect(BOT_RECIPE_PRESETS).toHaveLength(0);

    // 1. Unit check: BotManager.initDefaults creates 0 presets; any bot can be deleted and cascades bound threads
    const dir = makeTempDir("v027-bot-align-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const storeTx = new TranscriptStore(dir);
    const bus = new EventBus(() => {});
    const deps: BotManagerDeps = {
      machineId: "m1",
      pickDefaultEntry: () => ({ entryId: "mock", modelId: "m" }),
      getEntry: () => ({
        id: "mock",
        label: "Mock",
        installed: true,
        command: "mock",
        models: [],
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      }),
      isThreadBusy: () => false,
      startThreadTurn: async () => ({ runId: randomUUID() }),
      enqueueThreadTurn: async () => ({ runId: randomUUID() }),
      archiveThread: async (id) => {
        db.update(id, { archived: true });
      },
      runNativeCompact: async () => ({ ok: false }),
    };
    const manager = new BotManager(db, bus, storeTx, dir, deps);
    manager.initDefaults();
    expect(manager.list()).toHaveLength(0);

    // Init git project for bot worktree binding
    const repoDir = makeTempDir("v027-bot-repo-");
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@local.invalid"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# bot repo\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // 2. Full kernel integration: create bot bound to project + worktree, verify whoami.md injection, first-write secret recipe undoSpec, and cascade delete
    const kbDir = makeTempDir("v027-bot-kb-");
    fs.writeFileSync(path.join(kbDir, "我是谁.md"), "# 我是谁\n\n## 一句话\n\n我是测试机器人主人林先生。\n");
    const f = await fixture({ kbDir });
    const proj = await f.client.createProject({ name: "bot-bound-proj", cwd: repoDir });
    const bot = await f.client.createBot({
      name: "项目跟进机器人",
      mode: "persistent",
      entryId: "mock",
      projectId: proj.projectId,
      useWorktree: true,
      recipeContent: "初始配方 sk-secret-token-1234567890",
    });
    expect(bot.projectId).toBe(proj.projectId);
    expect(bot.useWorktree).toBe(true);

    // Delete recipe file on disk to test missing-recipe first write without ENOENT
    fs.rmSync(bot.recipeFile, { force: true });
    await f.client.request(`/api/bots/${encodeURIComponent(bot.botId)}/recipe`, z.unknown(), {
      method: "PUT",
      body: JSON.stringify({ content: "含密配方 sk-secret-token-abcdef123456" }),
    });
    const updatedRecipe = await f.client.request(`/api/bots/${encodeURIComponent(bot.botId)}/recipe`, z.unknown(), {
      method: "PUT",
      body: JSON.stringify({ content: "更新后配方：保持严格验收" }),
    });
    expect((updatedRecipe as { content: string }).content).toBe("更新后配方：保持严格验收");

    // Send message -> bound project + worktree + 我是谁.md injected on first turn
    const sent = await f.client.sendBotMessage(bot.botId, { requestId: randomUUID(), text: "检查项目状态", openingDocs: { whoamiEnabled: true, agentsMdEnabled: false } });
    expect(sent.thread.projectId).toBe(proj.projectId);
    await f.done(sent.thread.threadId);
    const detail = await f.client.getThreadDetail(sent.thread.threadId);
    expect(detail.thread.worktree?.path).toBeTruthy();

    // Prompt sent to mock ACP MUST include both recipe and 我是谁.md content
    const promptCall = f.calls().find((c) => c.method === "session/prompt");
    const promptText = JSON.stringify(promptCall?.params ?? {});
    expect(promptText).toContain("更新后配方：保持严格验收");
    expect(promptText).toContain("林先生");

    // [旧预期：绑定普通项目的普通自定义助手误被锁 409 不可删 → 新预期：仅专属项目助手受 409 保护，普通自定义助手即使绑定普通项目也可正常删除，旧线程置 botId=null, archived=true, rolloverRetired=true 且保留原对话可读 → 依据：第 1 批交付项 6 Bug 3]
    await f.client.deleteBot(bot.botId);
    expect((await f.client.listBots()).some((b) => b.botId === bot.botId)).toBe(false);
    const preservedBoundDetail = await f.client.getThreadDetail(sent.thread.threadId);
    expect(preservedBoundDetail.thread.botId).toBeNull();
    expect(preservedBoundDetail.thread.archived).toBe(true);
    expect(preservedBoundDetail.thread.rolloverRetired).toBe(true);
    expect(preservedBoundDetail.items.some((i) => i.type === "user" && i.text.includes("检查项目状态"))).toBe(true);

    // Standalone user-created bot (no non-system project binding) can be deleted, retiring its thread while keeping transcript readable
    const customBot = await f.client.createBot({
      name: "普通自建可删助手",
      mode: "persistent",
      entryId: "mock",
      recipeContent: "普通自建配方",
    });
    const customSent = await f.client.sendBotMessage(customBot.botId, {
      requestId: randomUUID(),
      text: "自建助手留档问题",
    });
    await f.done(customSent.thread.threadId);
    await f.client.deleteBot(customBot.botId);
    expect((await f.client.listBots()).some((b) => b.botId === customBot.botId)).toBe(false);
    const preservedDetail = await f.client.getThreadDetail(customSent.thread.threadId);
    expect(preservedDetail.thread.botId).toBeNull();
    expect(preservedDetail.thread.archived).toBe(true);
    expect(preservedDetail.thread.rolloverRetired).toBe(true);
    expect(preservedDetail.items.some((i) => i.type === "user" && i.text.includes("自建助手留档问题"))).toBe(true);
  });

  it("F-058, F-060, F-098: icons/tray template valid, multi-node tray fallback preserves Mac counts, KernelSnapshot includes workflows, and runStartedAt/observedAt emitted", async () => {
    // F-058 icons
    for (const rel of ["build/icon.png", "build/icon.ico", "build/icon.icns", "build/trayTemplate.png", "build/trayTemplate@2x.png", "build/tray.ico"]) {
      const p = path.resolve(rel);
      expect(fs.existsSync(p)).toBe(true);
      expect(fs.statSync(p).size).toBeGreaterThan(100);
    }
    const tpl1x = fs.readFileSync(path.resolve("build/trayTemplate.png"));
    expect(tpl1x.readUInt32BE(16)).toBe(16);
    expect(tpl1x.readUInt32BE(20)).toBe(16);
    const tpl2x = fs.readFileSync(path.resolve("build/trayTemplate@2x.png"));
    expect(tpl2x.readUInt32BE(16)).toBe(32);
    expect(tpl2x.readUInt32BE(20)).toBe(32);

    // Multi-node tray polling preserves remote Mac running/approval counts
    const at = new Date().toISOString();
    const mkSnap = (machineId: string, displayName: string, status: "running" | "idle", approval = false) =>
      KernelSnapshot.parse({
        epoch: "e1",
        seq: 1,
        machine: { machineId, hostname: machineId, displayName, osKind: "mac" },
        entries: [],
        projects: [],
        threads: [
          {
            threadId: `${machineId}-t1`,
            projectId: "p1",
            entryId: "mock",
            title: `${displayName} 会话`,
            status,
            archived: false,
            queuedCount: 0,
            createdAt: at,
            updatedAt: at,
            lastActivityAt: at,
          },
        ],
        pendingApprovals: approval
          ? [
              {
                approvalId: "ap-1",
                threadId: `${machineId}-t1`,
                title: "允许执行",
                kind: "command",
                rawInput: {},
                options: [],
                createdAt: at,
              },
            ]
          : [],
        touchedFilesByThread: {},
      });

    const trayRes = await fetchAllNodesTrayThreads(
      async () => [
        { nodeId: "local-wsl", label: "WSL", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
        { nodeId: "remote-mac", label: "Mac", baseUrl: "http://mac.local:18940", isLocal: false, token: "t" },
      ],
      async (node) =>
        node.nodeId === "local-wsl"
          ? mkSnap("local-wsl", "WSL", "idle")
          : mkSnap("remote-mac", "Mac", "running", true),
    );
    expect(trayRes.threads).toHaveLength(1);
    expect(trayRes.threads[0]).toMatchObject({ nodeId: "remote-mac", machineLabel: "Mac", status: "approval" });

    // trayMemoryLabel surfaces machineLabel, observedAt, and error truthfully instead of silent "—"
    const errLabel = trayMemoryLabel({ machineLabel: "WSL", observedAt: at, error: "HTTP 503" });
    expect(errLabel).toContain("[WSL]");
    expect(errLabel).toContain("HTTP 503");

    // F-098 & F-060 against real kernel
    const f = await fixture();
    // R1-B01 契约升级：旧预期 createWorkflow 无需落槌 → 新预期走 428 identity_or_rules 确认后再写入 工作流/*.md。
    const wfReq = { title: "晨间巡检", body: "1. 检查状态" };
    const wfGavel = await f.client.createWorkflow(wfReq).catch((e) => e);
    expect(wfGavel).toMatchObject({ status: 428, code: "GAVEL_REQUIRED", ticket: { category: "identity_or_rules" } });
    await f.client.confirmGavelTicket(wfGavel.ticket.id, { autoExecute: false });
    await f.client.withGavelTicket(wfGavel.ticket.id).createWorkflow(wfReq);
    const snap = await f.client.snapshot();
    expect(Array.isArray(snap.workflows)).toBe(true);
    expect(snap.workflows?.some((w) => w.title === "晨间巡检")).toBe(true);

    // F-060: monitoring/devices/alerts/memory include observedAt / generatedAt
    const monitors = await f.client.opsMonitors();
    expect(monitors.observedAt).toBeTruthy();
    expect(monitors.generatedAt).toBeTruthy();
    const devices = await f.client.opsDevices();
    expect(devices.observedAt).toBeTruthy();
    const opsAlerts = await f.client.opsAlerts();
    expect(opsAlerts.observedAt).toBeTruthy();
    const mem = await f.client.request("/api/ops/memory", z.unknown());
    expect((mem as { observedAt?: string }).observedAt).toBeTruthy();

    // F-060: server-authoritative runStartedAt on active turn, cleared on completion
    const proj = await f.project();
    const thr = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "计时测试" });
    const started = await f.client.sendMessage(thr.threadId, { requestId: randomUUID(), text: "hold" });
    expect(started.thread.runStartedAt).toBeTruthy();
    const activeSnap = await f.client.snapshot();
    expect(activeSnap.threadRuntimeByThread?.[thr.threadId]?.runStartedAt).toBeTruthy();
    fs.writeFileSync(path.join(f.root, "release"), "");
    await f.done(thr.threadId);
    const doneDetail = await f.client.getThreadDetail(thr.threadId);
    expect(doneDetail.thread.runStartedAt ?? null).toBeNull();
  });

  it("MF-2: own gateway disconnect/timeout throws strict error instead of magpie fallback so acked/snoozed account alerts never zombie-reopen", async () => {
    const dir = makeTempDir("v027-mf2-own-gw-");
    const magpieDir = path.join(dir, "magpie");
    fs.mkdirSync(magpieDir, { recursive: true });
    // Put stale legacy magpie cache on disk to prove strict reconcile NEVER falls back to it.
    fs.writeFileSync(path.join(magpieDir, "quotas.json"), JSON.stringify({}));

    let gwMode: "healthy" | "quotas_down" | "all_down" = "healthy";
    const machine = { machineId: "m-mf2", displayName: "MF2", hostname: "mf2", osKind: "linux" as const };
    const server = http.createServer((req, res) => {
      if (gwMode === "all_down") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "gateway restarting" }));
        return;
      }
      if (req.url === "/api/accounts") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            accounts: [
              { provider: "codex", accountId: "acked@example.com", storage: "vault", renewalOwner: "syn-gateway", on: true },
              { provider: "codex", accountId: "snoozed@example.com", storage: "vault", renewalOwner: "syn-gateway", on: true },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/quotas") {
        if (gwMode === "quotas_down") {
          res.statusCode = 504;
          res.end(JSON.stringify({ error: "quotas timeout" }));
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            at: "2026-12-07T00:00:00Z",
            machine,
            sources: [
              {
                id: "codex",
                name: "Codex",
                kind: "agent",
                health: "attention",
                remainingPct: null,
                pools: [],
                accounts: [
                  { id: "acked@example.com", label: "acked@example.com", available: false, state: "needsLogin", windows: [] },
                  { id: "snoozed@example.com", label: "snoozed@example.com", available: false, state: "needsLogin", windows: [] },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const gw = new GatewayService({
      dataDir: dir,
      magpieConfigDir: magpieDir,
      backend: "own",
      ownGatewayUrl: `http://127.0.0.1:${port}`,
      machine,
    });
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const ctx = {
      dir,
      machine,
      db,
      control: gw,
      healthy: () => false,
    } as unknown as KernelContext;

    const t0 = Date.parse("2026-12-07T01:00:00Z");
    const first = await evaluateUnifiedAlerts(ctx, t0);
    const ackTarget = first.alerts.find((a) => a.id === "account:codex:acked@example.com");
    const snoozeTarget = first.alerts.find((a) => a.id === "account:codex:snoozed@example.com");
    expect(ackTarget?.status).toBe("active");
    expect(snoozeTarget?.status).toBe("active");

    const store = new AlertStateStore(dir);
    store.ack(ackTarget!.id, t0 + 1000);
    store.snooze(snoozeTarget!.id, { duration: "7d" }, t0 + 1000);

    // 1. Partial failure (getQuotas 504 while listAccounts 200) MUST throw instead of wiping state to undefined
    gwMode = "quotas_down";
    const duringPartialOutage = await evaluateUnifiedAlerts(ctx, t0 + 60_000);
    expect(duringPartialOutage.sourceErrors.some((e) => e.source === "account")).toBe(true);
    expect(duringPartialOutage.alerts.find((a) => a.id === ackTarget!.id)?.status).toBe("acked");
    expect(duringPartialOutage.alerts.find((a) => a.id === snoozeTarget!.id)?.status).toBe("snoozed");

    // 2. Total gateway outage / restart MUST throw instead of falling back to .config/magpie
    gwMode = "all_down";
    const duringFullOutage = await evaluateUnifiedAlerts(ctx, t0 + 120_000);
    expect(duringFullOutage.sourceErrors.some((e) => e.source === "account")).toBe(true);
    expect(duringFullOutage.alerts.find((a) => a.id === ackTarget!.id)?.status).toBe("acked");
    expect(duringFullOutage.alerts.find((a) => a.id === snoozeTarget!.id)?.status).toBe("snoozed");

    // 3. Gateway recovers -> acked & snoozed stay closed (never zombie-reopen!)
    gwMode = "healthy";
    const afterRecovery = await evaluateUnifiedAlerts(ctx, t0 + 180_000);
    expect(afterRecovery.sourceErrors.some((e) => e.source === "account")).toBe(false);
    expect(afterRecovery.alerts.find((a) => a.id === ackTarget!.id)).toMatchObject({ status: "acked", reopenCount: 0 });
    expect(afterRecovery.alerts.find((a) => a.id === snoozeTarget!.id)).toMatchObject({ status: "snoozed", reopenCount: 0 });
  });

  it("SF-2: TrashStore parks, restores, and deletes <threadId>.recovery.jsonl sidecar alongside .jsonl", async () => {
    const dir = makeTempDir("v027-sf2-recovery-");
    const threadsDir = path.join(dir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    const tid = "thr-recovery-1";
    const liveMain = path.join(threadsDir, `${tid}.jsonl`);
    const liveRec = path.join(threadsDir, `${tid}.recovery.jsonl`);
    fs.writeFileSync(liveMain, '{"type":"user","text":"hello"}\n');
    fs.writeFileSync(liveRec, '{"type":"recovery","note":"tail"}\n');

    const trash = new TrashStore(dir);
    expect(trash.parkTranscript(tid)).toBe(true);
    expect(fs.existsSync(liveMain)).toBe(false);
    expect(fs.existsSync(liveRec)).toBe(false);

    const parkedMain = path.join(dir, "modules/governance/trash/transcripts", `${tid}.jsonl`);
    const parkedRec = path.join(dir, "modules/governance/trash/transcripts", `${tid}.recovery.jsonl`);
    expect(fs.existsSync(parkedMain)).toBe(true);
    expect(fs.existsSync(parkedRec)).toBe(true);

    expect(trash.restoreTranscript(tid)).toBe(true);
    expect(fs.existsSync(liveMain)).toBe(true);
    expect(fs.existsSync(liveRec)).toBe(true);
    expect(fs.existsSync(parkedMain)).toBe(false);
    expect(fs.existsSync(parkedRec)).toBe(false);

    // Park again and permanently delete via item
    expect(trash.parkTranscript(tid)).toBe(true);
    const item = trash.put({ kind: "thread", resourceId: tid, title: "test", deletedBy: "tester", payload: {} });
    trash.permanentlyDelete(item.trashId);
    expect(fs.existsSync(parkedMain)).toBe(false);
    expect(fs.existsSync(parkedRec)).toBe(false);
    expect(fs.existsSync(liveMain)).toBe(false);
    expect(fs.existsSync(liveRec)).toBe(false);
  });
});
