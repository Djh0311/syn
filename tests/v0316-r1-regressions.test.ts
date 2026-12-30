import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as queueJournal from "../src/kernel/agent/queueJournal";
import { AcpEngine } from "../src/kernel/acpEngine";
import { saveKernelNodes } from "../src/kernel/config";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { MorningDecideRequest } from "../src/shared/protocol/memory";
import { createInitialFleetStages, type FleetUpgradeJob } from "../src/shared/contracts/upgradeFleet";
import { expectDesktopReceipt, expireUnclaimedDesktop, recordDesktopReceipt } from "../src/kernel/upgrade/desktopReceipt";
import { prepareWinUpdaterHandoff } from "../src/main/winUpdaterHandoff";
import { writeDesktopRecoveryLauncher } from "../src/shared/desktopUpgrade/recoveryLaunchers";
import { fixture } from "./kernelFixture";
import { readCachedDirectRows } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { dispatchCloudTask, finishCloudTask, type CloudComputeContext } from "../src/kernel/ops/cloudComputeService";
import { SwitchGuard, waitForIdleSwitch } from "../src/kernel/upgrade/switchGuard";
import { discoverHighestStagedVersion, mergeFleetJobTarget, writeFleetJobStore } from "../src/kernel/upgrade/fleetJobStore";
import { collectNodeOrigins, fetchPairingProbe, resolveProxyOriginAccess, isAllowedProxyOrigin } from "../src/main/deepLinkAndProxyGuard";
import { userRoots, collectNodeAllowedRoots, openNodeFile, resolveLocalNodeFileCandidates } from "../src/kernel/nodeFileLocator";
import { FILE_ERROR_CODES, ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MorningService } from "../src/kernel/memory/morningReport";
import {
  isDecisionReceiptActiveForTodo,
  isReceiptBoundToDifferentInstance,
  localDay,
  MORNING_DECISIONS_DEFERRED_REL,
  MORNING_DECISIONS_LEDGER_REL,
  resolveCompanionReceipt,
} from "../src/kernel/memory/decisionCoordinator";
import { detectArtifactMutation } from "../src/kernel/memory/decisionHelpers";
import { projectOverviewAwaitingFromResolved, resolveProjectOverviewAwaitingState } from "../src/kernel/memory/overviewDecisions";
import type { MorningCompanionDecision, MorningDecisionReceipt } from "../src/shared/protocol";
import type { LedgerItem } from "../src/shared/protocol/memory";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-v0316-r1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function finalizeCards(kbDir: string, date: string, featuredDecisions: MorningCompanionDecision[]) {
  putFile(path.join(kbDir, `晨报/${date}.md`), `# ${date} 晨报\n`);
  const doc = MorningCompanion.parse({ date, finalizedAt: new Date().toISOString(), editorModel: "fixture", featuredDecisions });
  putFile(path.join(kbDir, `晨报/${date}.companion.json`), JSON.stringify(doc));
}

function inboxWithLedger(dir: string, memory: MarkdownStore, ledger: LedgerStore, machineId: string, nodeId: string) {
  return buildInboxReadModel({
    dir, memory, ledger, machine: { machineId }, nodeConfigs: () => [{ nodeId, isLocal: true }],
    db: { threads: () => [], notifications: () => [] }, healthy: () => true,
  } as unknown as Parameters<typeof buildInboxReadModel>[0]);
}

async function isolatedKernel(extra: Parameters<typeof fixture>[0] = {}) {
  const token = extra.authToken ?? randomUUID();
  const f = await fixture({ ...extra, authToken: token });
  const req = (
    route: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const auth = opts.token === "" ? undefined : (opts.token ?? token);
    const headers: Record<string, string> = {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(f.url + route, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  };
  return { f, token, req };
}

describe("v0.3.16 R1 Regressions · Backend & Security Seams", () => {
  it.each(["confirmed", "rejected"] as const)("R2-B01: 绑定单次授权 %s 只允许桌面审批及补投", async (resolution) => {
    const kbDir = tempDir("syn-r1-b01-kb-");
    const { f, req } = await isolatedKernel({ kbDir });
    const project = await f.project();

    // Create a thread genuinely waiting for approval.
    const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
    await f.message(thread.threadId, "permission");
    await expect
      .poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status, { interval: 10 })
      .toBe("waiting_approval");
    const pending = (await f.client.getThreadDetail(thread.threadId)).pendingApprovals[0]!;
    expect(pending).toBeTruthy();

    const health = await f.client.health();
    const today = localDay(new Date());
    const authDecisionId = "dec-auth-" + randomUUID().slice(0, 8);
    const normalDecisionId = "dec-normal-" + randomUUID().slice(0, 8);
    putFile(path.join(kbDir, `晨报/${today}.md`), `# ${today} 晨报\n`);
    const companionDoc = MorningCompanion.parse({
      schemaVersion: 1,
      date: today,
      finalizedAt: new Date().toISOString(),
      editorModel: "test-fixture",
      featuredDecisions: [
        {
          decisionId: authDecisionId,
          category: "authorize_once",
          title: "单次授权测试",
          summary: "绑定真实待审批",
          locator: {
            projectName: project.name,
            projectId: project.projectId,
            nodeId: health.machine.machineId,
            threadId: thread.threadId,
            approvalId: pending.approvalId,
          },
          options: [
            {
              optionId: pending.options[0]!.optionId,
              label: "允许一次",
              decisionText: "允许一次",
              kind: "authorize_once",
              resolution: "confirmed",
            },
          ],
        },
        {
          decisionId: normalDecisionId,
          category: "direction",
          title: "普通决定测试",
          summary: "不绑定审批",
          locator: {
            projectName: project.name,
            projectId: project.projectId,
            nodeId: health.machine.machineId,
          },
          options: [],
        },
      ],
    });
    putFile(path.join(kbDir, `晨报/${today}.companion.json`), JSON.stringify(companionDoc));

    const cliIssued = await req("/api/tokens/issue", { body: { caller: "cli", label: "r1-b01-cli" } });
    expect(cliIssued.status).toBe(200);
    const cliToken = ((await cliIssued.json()) as { token: string }).token;

    const desktop = readLocalCallerToken(f.dataDir, "desktop");
    expect(desktop).toBeTruthy();
    const route = "/api/overview/morning-report/decide";
    const decision = resolution === "confirmed" ? "允许一次" : "拒绝";
    const body = {
      source: "companion", reportDate: today, decisionId: authDecisionId, kind: "authorize_once",
      ...(resolution === "confirmed" ? { optionId: pending.options[0]!.optionId } : {}),
      resolution, decision, userVerbatim: decision, targetNodeId: health.machine.machineId,
      targetThreadId: thread.threadId, targetApprovalId: pending.approvalId,
    };
    const assertPending = async () => {
      const detail = await f.client.getThreadDetail(thread.threadId);
      expect(detail.thread.status).toBe("waiting_approval");
      expect(detail.pendingApprovals.map(a => a.approvalId)).toEqual([pending.approvalId]);
    };
    const denied = async (payload: typeof body & { retryDeliveryOf?: string }) => {
      const response = await req(route, { token: cliToken, body: payload });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("请由本人在桌面端审批");
      await assertPending();
    };
    await denied(body);
    if (resolution === "rejected") {
      // 旧调用方只写明确的拒绝文本，也不能从 CLI 关闭真实审批。
      const { resolution: _resolution, ...legacy } = body;
      const legacyDeny = await req(route, { token: cliToken, body: legacy });
      expect(legacyDeny.status).toBe(403);
      expect(await legacyDeny.text()).toContain("请由本人在桌面端审批");
      await assertPending();
    }

    // [旧预期：虚构 changeId 返回 403 → 新预期：桌面真实落盘且未投递后 CLI 补投返回 403 → 依据：R2-B01 必须命中历史回执权限分支]
    if (resolution === "confirmed") {
      const resolve = vi.spyOn(AcpEngine.prototype, "resolve").mockImplementationOnce(() => {
        throw new Error("模拟审批投递暂不可用");
      });
      const submitted = await req(route, { token: desktop!, body });
      expect(submitted.status).toBe(200);
      expect(resolve).toHaveBeenCalledWith(thread.threadId, pending.approvalId, { optionId: pending.options[0]!.optionId });
      resolve.mockRestore();
      const { decisionReceipt, changeId } = await submitted.json();
      expect(changeId).toBeTruthy();
      expect(decisionReceipt).toMatchObject({
        changeId, sourceApprovalId: pending.approvalId, sourceThreadId: thread.threadId,
        status: "authorized_once", threadDelivery: { attempted: true, delivered: false },
      });
      await assertPending();
      const retry = { ...body, retryDeliveryOf: changeId };
      const receiptFile = path.join(kbDir, MORNING_DECISIONS_LEDGER_REL);
      const saved = () => JSON.parse(fs.readFileSync(receiptFile, "utf8")).receipts[authDecisionId];
      expect(saved()).toMatchObject({ changeId, sourceApprovalId: pending.approvalId, threadDelivery: { delivered: false } });
      await denied(retry);
      expect(saved()).toMatchObject({ changeId, threadDelivery: { delivered: false } });
      const retried = await req(route, { token: desktop!, body: retry });
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ alreadyDecided: true, decisionReceipt: { threadDelivery: { delivered: true } } });
    } else {
      const rejected = await req(route, { token: desktop!, body });
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toMatchObject({ decisionReceipt: { resolution, threadDelivery: { delivered: true } } });
    }
    expect((await f.client.getThreadDetail(thread.threadId)).pendingApprovals).toHaveLength(0);

    // [旧预期：仅普通决定返回 200 → 新预期：普通决定及显式暂缓备注均放行 → 依据：R2-B01 权限只限制真正改变审批的决定]
    const note = resolution === "rejected";
    const normalOk = await req("/api/overview/morning-report/decide", {
      token: cliToken,
      body: {
        source: "companion",
        reportDate: today,
        decisionId: normalDecisionId,
        kind: "decide",
        ...(note ? { resolution: "deferred" } : {}),
        decision: note ? "记一下备注" : "采用第一版方案",
        userVerbatim: note ? "记一下备注" : "采用第一版方案",
      },
    });
    expect(normalOk.status).toBe(200);
    if (note) expect(await normalOk.json()).toMatchObject({ decisionReceipt: { status: "deferred" } });
  });

  it.each([undefined, "confirmed"] as const)("R2-B02: 旧客户端验收文本仅在显式确认时通过 (%s)", (resolution) => {
    const dir = tempDir();
    const kbDir = path.join(dir, "kb");
    const reportDate = localDay(new Date());
    const decisionId = "artifact-legacy";
    finalizeCards(kbDir, reportDate, [{
      decisionId, category: "accept_artifact", title: "报告验收", summary: "核对成品", options: [],
      locator: { projectName: "Demo", artifactRelPath: "out/report.md", artifactVersion: "v1" },
    }]);
    const store = new MarkdownStore(dir, kbDir);
    const service = new MorningService(store, new LedgerStore(store));
    const decision = "验收通过不了，必须返工";
    const result = service.decide(MorningDecideRequest.parse({
      source: "companion", reportDate, decisionId, kind: "accept_artifact", decision, userVerbatim: decision,
      ...(resolution ? { resolution } : {}),
    }));
    expect(result.decisionReceipt?.status).toBe(resolution ? "artifact_accepted" : "deferred");
    const persisted = JSON.parse(store.readOptional(MORNING_DECISIONS_LEDGER_REL) ?? "{}");
    expect(persisted.receipts?.[decisionId]?.status).toBe(resolution ? "artifact_accepted" : undefined);
  });

  it.each(["cancel", "shutdown"])("R2-B03: 排队消息落盘后 %s，重启按取消意图核对日志", async (mode) => {
    const f = await fixture();
    const { threadId } = await f.thread();
    await f.message(threadId, "segments");
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("running");
    const requestId = randomUUID();
    await f.client.queueMessage(threadId, { requestId, text: "尚未投递" });
    const queues = path.join(f.dataDir, "modules", "conversations", "queues");
    const journal = path.join(queues, createHash("sha256").update(threadId).digest("hex") + ".json");
    expect(JSON.parse(fs.readFileSync(journal, "utf8"))).toMatchObject({ threadId, entries: [{ req: { requestId } }] });
    if (mode === "cancel") {
      const cancel = vi.spyOn(AcpEngine.prototype, "cancel");
      await f.client.cancelThread(threadId, { clearQueue: true });
      expect(cancel).toHaveBeenCalledWith(threadId, false);
      cancel.mockRestore();
      expect(fs.existsSync(journal)).toBe(false);
    }
    // restart 在 dispose 完成后、sessionsDomain 调用 reconcileInterruptedQueues 之前执行回调。
    const reconcile = vi.spyOn(queueJournal, "reconcileInterruptedQueues");
    await f.restart(() => expect(fs.existsSync(journal)).toBe(mode === "shutdown"));
    expect(reconcile).toHaveBeenCalledWith(f.dataDir, expect.anything(), expect.anything());
    const { thread, items } = await f.client.getThreadDetail(threadId);
    const warning = "内核重启，排队消息未投递";
    const messages = items.filter(i => i.type === "system_error" && i.message.includes(warning));
    expect(thread.queuedCount).toBe(0);
    expect(fs.existsSync(journal)).toBe(false);
    if (mode === "shutdown") {
      expect(thread.status).toBe("error");
      expect(thread.errorMessage).toContain(warning);
      expect(messages).toHaveLength(1);
      expect(fs.readdirSync(queues).some(n => n.endsWith(".undelivered"))).toBe(true);
    } else {
      expect(thread.status).not.toBe("error");
      expect(thread.errorMessage ?? "").not.toContain(warning);
      expect(messages).toHaveLength(0);
      expect(fs.readdirSync(queues).some(n => n.endsWith(".undelivered"))).toBe(false);
    }
  });

  it.each(["claim", "expire"])("R2-B05: 仅从后台全部成功起计时，Windows 桌面 %s", (action) => {
    const dir = tempDir();
    const startedAt = new Date().toISOString();
    const later = (ms: number) => new Date(Date.parse(startedAt) + ms);
    const jobId = "fleet-" + randomUUID();
    const receiptId = randomUUID();
    const job: FleetUpgradeJob = {
      jobId, planDigest: "a".repeat(64), targetVersion: "0.3.16", previousVersion: "0.3.15",
      status: "queued_wait_idle", currentStage: "backend", startedAt, updatedAt: startedAt, stages: createInitialFleetStages(),
      targets: [{ nodeId: "mac", label: "Mac", platform: "darwin", status: "queued_wait_idle",
        previousVersion: "0.3.15", activeVersion: "0.3.15", rolledBack: false }],
    };
    expectDesktopReceipt(job, receiptId);
    writeFleetJobStore(dir, { schemaVersion: 1, updatedAt: startedAt, activeJob: job, history: [] });
    const win = (j: FleetUpgradeJob) => j.targets.find(t => t.platform === "win32")!;
    const minute = 60_000;
    expect(win(expireUnclaimedDesktop(dir, job, later(31 * minute))).status).toBe("pending");
    const running = mergeFleetJobTarget(dir, jobId, "mac", { status: "running" }, { nowIso: later(32 * minute).toISOString() })!;
    expect(running.desktopClaimReadyAt).toBeUndefined();
    expect(win(expireUnclaimedDesktop(dir, running, later(39 * minute))).status).toBe("pending");
    const readyAt = later(40 * minute).toISOString();
    const ready = mergeFleetJobTarget(dir, jobId, "mac", { status: "succeeded" }, { nowIso: readyAt })!;
    expect(ready.desktopClaimReadyAt).toBe(readyAt);
    const before = later(45 * minute - 1);
    expect(win(expireUnclaimedDesktop(dir, ready, before)).status).toBe("pending");
    const claim = { jobId, receiptId, event: "claim" as const };
    if (action === "claim") {
      expect(recordDesktopReceipt(dir, claim, before)).toEqual({ ok: true });
    } else {
      const after = later(45 * minute + 1);
      expect(win(expireUnclaimedDesktop(dir, ready, after)).status).toBe("failed");
      expect(() => recordDesktopReceipt(dir, claim, after)).toThrow(/失效/);
    }
  });

  it("R1-B03: two distinct gatewayExecutionIds sharing requestId/synCallId (with 2 copies each) retain exactly 2 rows with distinct non-null chargedUsd", () => {
    const dir = tempDir("syn-r1-b03-");
    const nowMs = Date.now();
    const dayStr = new Date(nowMs).toISOString().slice(0, 10);
    const sharedRequestId = "req-shared-" + randomUUID().slice(0, 8);
    const sharedCallId = "call-shared-" + randomUUID().slice(0, 8);

    const exec1 = {
      t: new Date(nowMs - 20_000).toISOString(),
      provider: "openai",
      model: "gpt-5.4",
      gatewayExecutionId: "gw-exec-1",
      requestId: sharedRequestId,
      synCallId: sharedCallId,
      chargedUsd: 0.15,
      billingMode: "metered",
      complete: true,
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    };
    const exec2 = {
      t: new Date(nowMs - 10_000).toISOString(),
      provider: "openai",
      model: "gpt-5.4",
      gatewayExecutionId: "gw-exec-2",
      requestId: sharedRequestId,
      synCallId: sharedCallId,
      chargedUsd: 0.42,
      billingMode: "metered",
      complete: true,
      usage: { input_tokens: 200, output_tokens: 80, total_tokens: 280 },
    };

    const usageFile = path.join(dir, "account-gateway", "usage.jsonl");
    const routingFile = path.join(dir, "account-gateway", "routing", `${dayStr}.jsonl`);
    // Write 2 copies of each distinct execution across usage.jsonl and routing/YYYY-MM-DD.jsonl.
    putFile(usageFile, [exec1, exec2].map((r) => JSON.stringify(r)).join("\n") + "\n");
    putFile(routingFile, [exec1, exec2].map((r) => JSON.stringify(r)).join("\n") + "\n");

    const usageLoaded = readCachedDirectRows(usageFile);
    const routingLoaded = readCachedDirectRows(routingFile);
    expect(usageLoaded.rows).toHaveLength(2);
    expect(routingLoaded.rows).toHaveLength(2);

    const ledger = readRequestLedger(dir, nowMs, 2, []);
    const matched = ledger.rows.filter((r) => r.synCallId === sharedCallId || r.requestId === sharedRequestId);
    expect(matched).toHaveLength(2);
    const amounts = matched.map((r) => r.chargedUsd).sort((a, b) => (a ?? -1) - (b ?? -1));
    expect(amounts).toEqual([0.15, 0.42]);
    expect(matched.every((r) => r.chargedUsd !== null)).toBe(true);
  });

  it("R1-B04: concurrent reconcile while InstaBox task is dispatching (no remoteJobId yet) does NOT falsely mark failed or suspend sandbox", async () => {
    const dataDir = tempDir("syn-r1-b04-data-");
    const projectDir = tempDir("syn-r1-b04-proj-");
    const binDir = tempDir("syn-r1-b04-bin-");
    const fakeBin = putFile(path.join(binDir, "instabox"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(fakeBin, 0o755);

    let wakeStarted!: () => void;
    let releaseWake!: () => void;
    const wakeStartedP = new Promise<void>((r) => { wakeStarted = r; });
    const releaseWakeP = new Promise<void>((r) => { releaseWake = r; });
    let suspendCalls = 0;

    const ctx: CloudComputeContext = {
      dataDir,
      binPaths: [fakeBin],
      resolveProject: () => ({ cwd: projectDir, name: "demo" }),
      resolveThread: (threadId) => ({ threadId, projectId: "p1" }),
      isThreadSensitive: () => false,
      detailedRunner: async (_file, args) => {
        const joined = args.join(" ");
        if (joined.includes("suspend") || joined.includes("sleep") || joined.includes("stop")) {
          suspendCalls++;
          return { ok: true, code: 0, stdout: "{}", stderr: "", timedOut: false };
        }
        if (joined.includes("wake") || joined.includes("start") || joined.includes("resume")) {
          wakeStarted();
          await releaseWakeP;
          return { ok: true, code: 0, stdout: "{}", stderr: "", timedOut: false };
        }
        if (joined.includes("jobs") || joined.includes("ps")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ jobs: [] }), stderr: "", timedOut: false };
        }
        if (joined.includes("list") || joined.includes("ls")) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ items: [{ id: "box-r1-b04", name: "box-r1-b04", status: "running" }] }),
            stderr: "",
            timedOut: false,
          };
        }
        // Background exec submission returning a jobId.
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ jobId: "remote-job-777" }),
          stderr: "",
          timedOut: false,
        };
      },
    };

    const taskId = "task-r1-b04-" + randomUUID().slice(0, 8);
    const dispatchP = dispatchCloudTask(
      {
        taskId,
        provider: "instabox",
        target: "box-r1-b04",
        projectId: "p1",
        threadId: "t1",
        command: "echo hi",
        background: true,
        externalTransferApproved: true,
      },
      ctx,
    );

    try {
      await Promise.race([
        wakeStartedP,
        dispatchP.then((r) => { throw new Error("dispatch exited before wake: " + JSON.stringify(r)); }),
      ]);
      // Reconcile while task is actively waking/dispatching with no remoteJobId yet.
      const reconciled = await finishCloudTask({ action: "reconcile", taskId }, ctx);
      expect(reconciled.task?.status).not.toBe("failed");
      expect(reconciled.task?.reclaimed).toBe(false);
      expect(suspendCalls).toBe(0);
    } finally {
      releaseWake();
    }
    const finished = await dispatchP;
    expect(finished.task.status).toBe("running");
    expect(suspendCalls).toBe(0);
  });

  it("R1-B07: SwitchGuard rejects immediately without waitForIdle, waits into ready when idle with timeout, and fails on timeout", async () => {
    let busy = true;
    const guard = new SwitchGuard(() => (busy ? ["活跃回合运行中"] : []));

    // 1. Without waitForIdle (default), busy guard MUST reject immediately with 409.
    await expect(guard.prepare(500, false)).rejects.toMatchObject({ status: 409 });

    // 2. With waitForIdle = true, prepare returns a socket; waitForIdleSwitch notifies busy then succeeds once idle.
    const preparedOk = await guard.prepare(500, true);
    let busyNotified = false;
    setTimeout(() => { busy = false; }, 60);
    const release = await waitForIdleSwitch(
      preparedOk.socketPath,
      500,
      () => { busyNotified = true; },
      15,
    );
    expect(busyNotified).toBe(true);
    release();
    preparedOk.close();

    // 3. Staying busy past timeout MUST fail with timeout error.
    busy = true;
    const preparedTimeout = await guard.prepare(80, true);
    try {
      await expect(waitForIdleSwitch(preparedTimeout.socketPath, 80, undefined, 15)).rejects.toThrow(/超时/);
    } finally {
      preparedTimeout.close();
    }
  });

  it("R1-B08: discoverHighestStagedVersion prefers staged/0.3.16 over stale staging/9.9.9", () => {
    const dataDir = tempDir("syn-r1-b08-");
    fs.mkdirSync(path.join(dataDir, "upgrade", "staging", "9.9.9"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "upgrade", "staged", "0.3.16"), { recursive: true });
    expect(discoverHighestStagedVersion(dataDir, "0.3.15")).toBe("0.3.16");
  });

  it("R2-B06: 两份 Windows 脚本使用同一安装目录锁，恢复脚本拿锁后重新读状态", async () => {
    const dir = tempDir();
    const repoRoot = path.join(dir, "repo");
    const installDir = path.join(dir, "Syn Desktop");
    const dataDir = path.join(dir, "data");
    const packageDir = path.join(dir, "delta");
    const version = "0.3.16";
    const electron = "43.1.0";
    fs.mkdirSync(installDir);
    putFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "syn-v2", version, main: "dist/main/main.cjs" }));
    const { WIN_DELTA_CORE_ARTIFACTS } = await import(new URL("../build/release-artifacts.mjs", import.meta.url).href);
    for (const file of WIN_DELTA_CORE_ARTIFACTS) putFile(path.join(repoRoot, file), "// test bundle");
    const { packWinDelta } = await import(new URL("../scripts/pack-win-delta.mjs", import.meta.url).href);
    await packWinDelta({ repoRoot, outDir: packageDir, version, expectedElectronVersion: electron });
    const handoff = prepareWinUpdaterHandoff({ packageDir, installDir, targetVersion: version },
      { dataDir, updaterDir: path.join(dir, "updater"), currentElectronVersion: electron });
    expect(handoff.ok, handoff.error).toBe(true);
    const updater = fs.readFileSync(handoff.scriptPath!, "utf8");
    const launcher = writeDesktopRecoveryLauncher(dataDir);
    const recovery = fs.readFileSync(path.join(path.dirname(launcher), "desktop-recovery.ps1"), "utf8");
    expect(updater).toContain(`$InstallDir = '${installDir}'`);
    expect(updater).toContain("$InstRoot = [System.IO.Path]::GetFullPath($InstallDir)");
    expect(recovery).toContain("$ResolvedLockInstall = [System.IO.Path]::GetFullPath($InstallDir)");
    expect(recovery).toContain("Resolve-PortablePath $RecoveryDir ($PeekBackup.installDir)");
    expect(recovery).toContain("Resolve-PortablePath $RecoveryDir ($PeekState.installDir)");
    expect(recovery).toMatch(/\$CandidateLockDir = Join-Path \$ResolvedLockInstall [\s\S]*?\$LockDir = \$CandidateLockDir[\s\S]*?\$LockPath = Join-Path \$LockDir/);
    const expected = path.win32.join(installDir, ".syn-recovery", "desktop-upgrade.lock");
    for (const [script, pattern] of [
      [updater, /\$LockDir = Join-Path \$InstRoot "([^"]+)"/],
      [recovery, /\$CandidateLockDir = Join-Path \$ResolvedLockInstall "([^"]+)"/],
    ] as const) {
      const lockDir = script.match(pattern)?.[1];
      const file = script.match(/\$LockPath = Join-Path \$LockDir "([^"]+)"/)?.[1];
      expect(path.win32.join(installDir, lockDir!, file!)).toBe(expected);
      expect(script).toContain("[System.IO.File]::Open($LockPath, [System.IO.FileMode]::CreateNew");
    }
    const acquired = recovery.indexOf("$LockAcquired = $true");
    expect(recovery.indexOf("$PeekState = Get-Content -LiteralPath $StatePath")).toBeGreaterThan(-1);
    expect(acquired).toBeGreaterThan(recovery.indexOf("$PeekState = Get-Content -LiteralPath $StatePath"));
    const reread = recovery.indexOf("$State = Get-Content -LiteralPath $StatePath");
    expect(reread).toBeGreaterThan(acquired);
    expect(reread).toBeLessThan(recovery.indexOf("$TargetInstall = if"));
  });

  it("R1-B10 / R2-B07: 代理白名单拒绝未配置和已移除节点，配对探测仅允许指定方法和路径", async () => {
    const localOrigin = "http://127.0.0.1:18940";
    const configuredNode = { nodeId: "n-peer", baseUrl: "http://192.168.1.50:18940", alternateUrls: ["http://100.64.0.12:18940"] };
    let configured = new Set(collectNodeOrigins([configuredNode]));

    // Local kernel origin allowed.
    expect(isAllowedProxyOrigin(new URL(localOrigin + "/api/health"), localOrigin, configured)).toBe(true);
    // Configured node origin & alternateUrl allowed.
    expect(isAllowedProxyOrigin(new URL("http://192.168.1.50:18940/api/snapshot"), localOrigin, configured)).toBe(true);
    expect(isAllowedProxyOrigin(new URL("http://100.64.0.12:18940/api/snapshot"), localOrigin, configured)).toBe(true);
    // Arbitrary unconfigured loopback port MUST be rejected.
    expect(isAllowedProxyOrigin(new URL("http://127.0.0.1:9999/api/snapshot"), localOrigin, configured)).toBe(false);
    expect(isAllowedProxyOrigin(new URL("http://localhost:54321/api/bots"), localOrigin, configured)).toBe(false);
    // Credentials in URL rejected.
    expect(isAllowedProxyOrigin(new URL("http://u:p@192.168.1.50:18940/api/health"), localOrigin, configured)).toBe(false);

    // After node changes address, old origin MUST immediately become invalid.
    const movedNode = { nodeId: "n-peer", baseUrl: "http://192.168.1.60:18940", alternateUrls: [] };
    configured = new Set(collectNodeOrigins([movedNode]));
    expect(isAllowedProxyOrigin(new URL("http://192.168.1.50:18940/api/snapshot"), localOrigin, configured)).toBe(false);
    expect(isAllowedProxyOrigin(new URL("http://192.168.1.60:18940/api/snapshot"), localOrigin, configured)).toBe(true);

    // [旧预期：仅检查探测辅助函数 → 新预期：普通代理拒绝未配置节点，专用探测独立放行 → 依据：R2-B07 代理与配对入口隔离]
    const unknown = "http://192.168.1.99:18940";
    const old = "http://192.168.1.50:18940";
    const cold = await resolveProxyOriginAccess({
      url: new URL(unknown + "/api/snapshot"), localOrigin, configuredOrigins: new Set(),
      initialized: false, loadCachedOrigins: async () => [movedNode.baseUrl],
    });
    expect(cold).toMatchObject({ allowed: false, initialized: true });
    const loadCachedOrigins = vi.fn(async () => [old]);
    for (const origin of [unknown, old, movedNode.baseUrl]) {
      const result = await resolveProxyOriginAccess({
        url: new URL(origin + "/api/snapshot"), localOrigin, configuredOrigins: configured,
        initialized: true, loadCachedOrigins,
      });
      expect(result.allowed).toBe(origin === movedNode.baseUrl);
      expect(result.configuredOrigins).toEqual(new Set([movedNode.baseUrl]));
    }
    expect(loadCachedOrigins).not.toHaveBeenCalled();
    const fetchFn = vi.fn(async (_url: URL, _init: RequestInit) => new Response("OK"));
    for (const [method, route] of [["GET", "health"], ["GET", "snapshot"], ["POST", "ws-ticket"]] as const) {
      const url = unknown + "/api/" + route;
      await expect(fetchPairingProbe({ url, method }, fetchFn)).resolves.toMatchObject({ status: 200 });
      expect(fetchFn).toHaveBeenLastCalledWith(new URL(url), expect.objectContaining({ method }), expect.any(Number));
      for (const host of ["169.254.169.254", "metadata.google.internal"]) {
        await expect(fetchPairingProbe({ url: `http://${host}/api/${route}`, method }, fetchFn)).rejects.toThrow(/拒绝/);
      }
      await expect(fetchPairingProbe({ url, method: method === "GET" ? "POST" : "GET" }, fetchFn)).rejects.toThrow(/拒绝/);
    }
    await expect(fetchPairingProbe({ url: unknown + "/api/threads", method: "GET" }, fetchFn)).rejects.toThrow(/拒绝/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("R1-B11: outside raster image under symlink parent dir is allowed (200), while leaf-node symlink pointing into fixed root remains rejected (403) across resolve, preview, and raw", async () => {
    const outsideBase = path.join("/var/tmp", `syn-r1-b11-${randomUUID()}`);
    const insideBase = tempDir("syn-r1-b11-in-");
    onTestFinished(() => fs.rmSync(outsideBase, { recursive: true, force: true }));

    const fixedRoots = userRoots();
    const realOutside = (() => {
      fs.mkdirSync(outsideBase, { recursive: true });
      return fs.realpathSync(outsideBase);
    })();
    for (const r of fixedRoots) {
      expect(realOutside.startsWith(r + path.sep) || realOutside === r).toBe(false);
    }

    const jpegBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
    ]);
    const realDir = path.join(outsideBase, "real-dir");
    putFile(path.join(realDir, "kf.jpg"), jpegBytes);
    const symlinkDir = path.join(outsideBase, "symlink-dir");
    fs.symlinkSync(realDir, symlinkDir);
    const viaSymlinkParent = path.join(symlinkDir, "kf.jpg");

    const insideRealImg = putFile(path.join(insideBase, "real.jpg"), jpegBytes);
    const outsideSymlinkToInside = path.join(outsideBase, "link.jpg");
    fs.symlinkSync(insideRealImg, outsideSymlinkToInside);

    const { req } = await isolatedKernel();
    // Aligned with owner decision 2026-12-30 21:21 (v0.3.26): legitimate raster images under symlinked parent directories
    // (e.g. WSL .gemini -> .config/magpie, Mac .gemini -> .poracode) are now readable across resolve, preview, and raw,
    // while leaf-node symlinks (outsideSymlinkToInside) remain rejected.
    {
      const rRes = await req("/api/fs/files/resolve", { body: { candidates: [viaSymlinkParent] } });
      expect(rRes.status, `resolve ${viaSymlinkParent}`).toBe(200);
      const rBody = ResolveFilesResponse.parse(await rRes.json());
      expect(rBody.results[0]?.status, `resolve status ${viaSymlinkParent}`).toBe("resolved");

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: viaSymlinkParent }));
      expect(pRes.status, `preview ${viaSymlinkParent}`).toBe(200);

      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: viaSymlinkParent }));
      expect(rawRes.status, `raw ${viaSymlinkParent}`).toBe(200);
      const rawBuf = Buffer.from(await rawRes.arrayBuffer());
      expect(rawBuf.equals(jpegBytes)).toBe(true);
    }

    {
      const rRes = await req("/api/fs/files/resolve", { body: { candidates: [outsideSymlinkToInside] } });
      expect(rRes.status, `resolve ${outsideSymlinkToInside}`).toBe(200);
      const rBody = ResolveFilesResponse.parse(await rRes.json());
      expect(rBody.results[0]?.status, `resolve status ${outsideSymlinkToInside}`).toBe("outside");

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: outsideSymlinkToInside }));
      expect(pRes.status, `preview ${outsideSymlinkToInside}`).toBe(403);

      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: outsideSymlinkToInside }));
      expect(rawRes.status, `raw ${outsideSymlinkToInside}`).toBe(403);
    }
  });

  it("R2-B08: 根外位图软链指向注册项目仍禁止，项目内同根软链正常解析", async () => {
    const { f } = await isolatedKernel();
    const base = fs.mkdtempSync("/var/tmp/syn-r2-symlink-");
    onTestFinished(() => fs.rmSync(base, { recursive: true, force: true }));
    const cwd = path.join(base, "project");
    const png = putFile(path.join(cwd, "real.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    const project = await f.client.createProject({ name: "png-project", cwd });
    const { machine } = await f.client.health();
    const ctx = {
      machine, dir: f.dataDir, db: { projects: () => [project], threads: () => [] },
      engine: { meta: { read: () => ({ threads: {} }) } },
    } as unknown as Parameters<typeof resolveLocalNodeFileCandidates>[0];
    const outside = path.join(base, "outside.png");
    const inside = path.join(cwd, "inside.png");
    fs.symlinkSync(png, outside);
    fs.symlinkSync(png, inside);
    const roots = collectNodeAllowedRoots(ctx);
    expect(roots).toContain(fs.realpathSync(cwd));
    expect(roots.some(root => outside.startsWith(root + path.sep))).toBe(false);
    const { results } = resolveLocalNodeFileCandidates(ctx, cwd, [outside, inside]);
    expect(results[0]).toMatchObject({ status: "outside", errorCode: FILE_ERROR_CODES.SENSITIVE_PATH, matches: [] });
    expect(() => openNodeFile(ctx, { scope: "user_root", path: outside })).toThrow(
      expect.objectContaining({ status: 403, code: FILE_ERROR_CODES.SENSITIVE_PATH }));
    expect(results[1]).toMatchObject({ status: "resolved", matches: [expect.objectContaining({ scope: "project" })] });
  });

  it("R2-B09: 复合待定在真实收件箱保留同级子题，摘要中的待验收不改变裁决", async () => {
    const dir = tempDir();
    const kbDir = path.join(dir, "kb");
    const clauses = ["确定发布日", "确定发布渠道"];
    putFile(path.join(kbDir, "总览.md"), `# 总览\n\n## 在跑\n\n### DemoProj\n- 等他定：${clauses.join("，")}\n`);
    const memory = new MarkdownStore(dir, kbDir);
    const ledger = new LedgerStore(memory);
    const parents = ledger.getOverviewPayload().decisions;
    expect(parents).toHaveLength(1);
    const [parent] = parents;
    for (const clause of clauses) expect(parent.title).toContain(clause);
    finalizeCards(kbDir, localDay(new Date()), clauses.map((clause, i) => ({
      category: "direction", decisionId: "child-" + i, overviewDecisionId: parent.itemId,
      subQuestionId: "q-" + i, subQuestionClause: clause, title: clause,
      summary: i ? "渠道清单待验收，请确定渠道" : "确认日期", options: [], locator: { projectName: "DemoProj" },
    })));
    const inbox = await inboxWithLedger(dir, memory, ledger, randomUUID(), "local-18940");
    const overview = inbox.items.filter(item => item.sourceKind.startsWith("overview_"));
    expect(overview).toHaveLength(2);
    clauses.forEach((clause, i) => {
      expect(overview.find(item => item.id === "overview-decision:child-" + i)).toMatchObject({
        sourceKind: "overview_decision", payload: { subQuestionClause: clause, ledgerItem: { itemId: "child-" + i } },
      });
    });
  });

  it("R1-B12: morningReport hides deferred items without finalized companion, and project harness-plan does not resurrect compound parent when all sub-questions are deferred", () => {
    const dir = tempDir("syn-r1-b12-");
    const kbDir = path.join(dir, "kb");
    const today = localDay(new Date());
    const futureIso = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

    putFile(path.join(kbDir, `晨报/${today}.md`), `# ${today} 晨报\n`);
    putFile(
      path.join(kbDir, "总览.md"),
      [
        "# 总览",
        "",
        "## 在跑",
        "",
        "### DemoProj",
        "- 等他定：子题一；子题二",
        "",
      ].join("\n"),
    );

    const store = new MarkdownStore(dir, kbDir);
    const service = new MorningService(store, new LedgerStore(store));
    const initialPending = service.report(today).pendingDecisions;
    expect(initialPending.length).toBeGreaterThanOrEqual(1);
    const ovDecisionId = initialPending[0]!.decisionId;
    expect(ovDecisionId).toBeTruthy();

    // Write standalone deferred note covering the overview decision (active snooze).
    putFile(
      path.join(kbDir, MORNING_DECISIONS_DEFERRED_REL),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        deferredNotes: {
          [ovDecisionId]: {
            decisionId: ovDecisionId,
            overviewDecisionId: ovDecisionId,
            decisionText: "暂缓处理",
            userVerbatim: "暂缓处理",
            projectName: "DemoProj",
            decidedAt: new Date().toISOString(),
            snoozeUntil: futureIso,
          },
        },
      }),
    );

    // 1. Without finalized companion JSON, report() MUST hide deferred item from pendingDecisions.
    const report = service.report(today);
    expect(report.companion).toBeNull();
    expect(report.pendingDecisions.some((d) => d.decisionId === ovDecisionId)).toBe(false);

    // 2. When all sub-questions of a compound overview decision are deferred, harness-plan MUST NOT resurrect the parent.
    const compoundId = "ov-compound-1";
    const sub1Id = "ov-sub-1";
    const sub2Id = "ov-sub-2";
    const nowIso = new Date().toISOString();
    const compoundLedger: LedgerItem = {
      itemId: compoundId,
      kind: "decision",
      projectName: "DemoProj",
      title: "子题一；子题二",
      detail: "复合待定项",
      overviewStatus: "awaiting_user",
      updatedAt: nowIso,
      createdAt: nowIso,
      deliveryEvidence: { status: "none", artifacts: [] },
    } as unknown as LedgerItem;

    const deferredSubNotes = {
      [sub1Id]: {
        decisionId: sub1Id,
        overviewDecisionId: compoundId,
        subQuestionClause: "子题一",
        decisionText: "暂缓",
        userVerbatim: "暂缓",
        projectName: "DemoProj",
        decidedAt: nowIso,
        snoozeUntil: futureIso,
      },
      [sub2Id]: {
        decisionId: sub2Id,
        overviewDecisionId: compoundId,
        subQuestionClause: "子题二",
        decisionText: "暂缓",
        userVerbatim: "暂缓",
        projectName: "DemoProj",
        decidedAt: nowIso,
        snoozeUntil: futureIso,
      },
    };
    const resolved = resolveProjectOverviewAwaitingState({
      projectName: "DemoProj",
      overviewDecisions: [compoundLedger],
      decisionReceipts: {},
      deferredNotes: deferredSubNotes,
      isReceiptActiveForTodo: (item, receipt, isAcc) => isDecisionReceiptActiveForTodo(item, receipt, isAcc),
      hasSplitSubQuestions: () => true,
      expandSubQuestions: () => [
        { decisionId: sub1Id, title: "子题一", subQuestionClause: "子题一" },
        { decisionId: sub2Id, title: "子题二", subQuestionClause: "子题二" },
      ],
    });
    expect(resolved.items).toHaveLength(0);
    expect(resolved.resolvedDecisionIds.has(compoundId)).toBe(true);
  });

  it("R2-B10: local-18940 验收 v1 且移除父项后，本机 UUID 定稿的 v2 重回总览、收件箱及项目待验收", async () => {
    const kbDir = tempDir("syn-r2-b10-");
    const dataDir = tempDir("syn-r2-b10-data-");
    const machineId = randomUUID();
    putFile(path.join(dataDir, "machine.json"), JSON.stringify({
      machineId, hostname: "test", displayName: "本机", osKind: "linux",
    }));
    const { f, req } = await isolatedKernel({ kbDir, dataDir });
    const { machine } = await f.client.health();
    expect(machine.machineId).toBe(machineId);
    const localIdentity = { machineId: machine.machineId, nodeId: "local-18940" };
    saveKernelNodes(f.dataDir, [{ nodeId: localIdentity.nodeId, baseUrl: f.url, isLocal: true, label: "本机", token: "" }]);
    const date = localDay(new Date());
    const memory = new MarkdownStore(f.dataDir, kbDir);
    const ledger = new LedgerStore(memory);
    const overview = path.join(kbDir, "总览.md");
    const header = "# 总览\n\n## 在跑\n\n### DemoProj\n";
    putFile(overview, header + "- 等他定：报告待验收\n");
    const [parent] = ledger.getOverviewPayload(localIdentity).decisions;
    const projectName = "DemoProj";
    const artifactRelPath = "out/report.md";
    const card = (version: string, nodeId: string): MorningCompanionDecision => ({
      decisionId: "report-" + version, overviewDecisionId: parent.itemId, category: "accept_artifact",
      title: "报告验收 " + version, summary: "核对报告 " + version, options: [],
      locator: { projectName, nodeId, artifactRelPath, artifactVersion: version },
    });
    const v1 = card("v1", localIdentity.nodeId);
    finalizeCards(kbDir, date, [v1]);
    const decidedAt = new Date().toISOString();
    const receipt: MorningDecisionReceipt = {
      decisionId: v1.decisionId, overviewDecisionId: parent.itemId, status: "artifact_accepted", resolution: "confirmed",
      decisionText: "验收通过 v1", projectName, sourceNodeId: localIdentity.nodeId, artifactRelPath, artifactVersion: "v1", decidedAt,
    };
    putFile(path.join(kbDir, MORNING_DECISIONS_LEDGER_REL), JSON.stringify({
      schemaVersion: 1, updatedAt: decidedAt, receipts: { [v1.decisionId]: receipt },
    }));
    expect(ledger.getOverviewPayload(localIdentity).decisions).toHaveLength(0);
    putFile(overview, header);
    expect(ledger.getOverviewPayload(localIdentity).decisions).toHaveLength(0);
    const v2 = card("v2", machine.machineId);
    finalizeCards(kbDir, date, [v2]);
    expect(ledger.getOverviewPayload({ ...localIdentity, nodeId: "local-other" }).decisions).toHaveLength(0);
    const expected = { itemId: parent.itemId, title: v2.title, overviewStatus: "awaiting_acceptance" };
    const binding = { decisionId: v2.decisionId, reportDate: date, artifactVersion: "v2" };
    expect(ledger.getOverviewPayload(localIdentity).decisions).toMatchObject([{ ...expected, morningAcceptance: binding }]);
    expect((await f.client.getOverview()).decisions).toMatchObject([expected]);
    const inbox = await inboxWithLedger(f.dataDir, memory, ledger, machine.machineId, localIdentity.nodeId);
    expect(inbox.items.filter(i => i.sourceKind === "overview_acceptance")).toMatchObject([
      { payload: { ledgerItem: expected, morningAcceptance: binding } },
    ]);
    const project = projectOverviewAwaitingFromResolved(ledger.resolveOverviewDecisionState({ localIdentity }), { projectName });
    expect(project.items).toMatchObject([{ decisionId: parent.itemId, title: v2.title, waitingKind: "verify" }]);

    // 普通模式走 knowledgeDomain，只读观察模式走 server.ts 独立的 getOverview。
    await f.restart(() => { vi.stubEnv("SYN_V2_READONLY_MACHINE", "1"); });
    expect(await (await req("/api/health")).json()).toMatchObject({ readOnlyMode: true });
    expect((await f.client.getOverview()).decisions).toMatchObject([expected]);
  });

  it("R1-B13: alternating machineId and local-* lets newer artifact re-enter pending acceptance, and modified workspace artifact reports mutated: true", () => {
    const nowIso = new Date().toISOString();
    const machineId = "mach-r1-b13-uuid";
    const localNodeId = "local-18940";

    const v1Receipt: MorningDecisionReceipt = {
      decisionId: "art-dec-1",
      overviewDecisionId: "ov-art-1",
      status: "artifact_accepted",
      decisionText: "验收通过 v1",
      userVerbatim: "验收通过 v1",
      projectName: "DemoProj",
      sourceNodeId: localNodeId,
      artifactRelPath: "out/report.md",
      artifactVersion: "v1",
      decidedAt: nowIso,
    };

    const v2Card: MorningCompanionDecision = {
      decisionId: "art-dec-2",
      overviewDecisionId: "ov-art-1",
      category: "accept_artifact",
      title: "验收报告 v2",
      summary: "新版本",
      locator: {
        projectName: "DemoProj",
        nodeId: machineId,
        artifactRelPath: "out/report.md",
        artifactVersion: "v2",
      },
      options: [],
    };

    // Newer version v2 MUST NOT be suppressed by old v1 receipt even when nodeId alternates between local-* and machineId.
    const matched = resolveCompanionReceipt(v2Card, { [v1Receipt.decisionId]: v1Receipt });
    expect(matched).toBeUndefined();
    // Same-machine alias with different version must be treated as a distinct instance conflict or non-matching version.
    expect(
      isDecisionReceiptActiveForTodo(
        {
          itemId: "ov-art-1",
          kind: "acceptance",
          projectName: "DemoProj",
          title: "验收报告 v2",
          detail: "out/report-v2.md",
          overviewStatus: "awaiting_user",
          createdAt: nowIso,
          updatedAt: nowIso,
          deliveryEvidence: { status: "claimed_done", artifacts: ["out/report-v2.md"] },
        } as unknown as LedgerItem,
        v1Receipt,
        true,
        {
          date: localDay(new Date()),
          finalizedAt: nowIso,
          summary: "s",
          featuredDecisions: [v2Card],
        } as never,
      ),
    ).toBe(false);
    expect(isReceiptBoundToDifferentInstance(v2Card, v1Receipt)).toBe(true);

    // Mutated workspace artifact after finalization MUST return mutated: true.
    const wsDir = tempDir("syn-r1-b13-ws-");
    const artifactFile = putFile(path.join(wsDir, "out", "report.md"), "ORIGINAL_CONTENT");
    const origSha = createHash("sha256").update("ORIGINAL_CONTENT").digest("hex");
    putFile(artifactFile, "MUTATED_AFTER_FINALIZATION");
    const mut = detectArtifactMutation({
      artifactRelPath: "out/report.md",
      artifactVersion: "v1",
      artifactSha256: origSha,
      projectName: "DemoProj",
      resolveWorkspaceDir: () => wsDir,
    });
    expect(mut.mutated).toBe(true);
  });
});
