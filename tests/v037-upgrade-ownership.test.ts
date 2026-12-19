import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, onTestFinished } from "vitest";
import { CapabilityRegistry, type CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { GavelGate, GavelRequiredError } from "../src/kernel/gavelGate";
import { registerFleetUpgradeCapabilities } from "../src/kernel/upgrade/fleetOrchestrator";
import { claimFleetUpdater, upsertFleetJob, readFleetJobStore, writeFleetJobStore } from "../src/kernel/upgrade/fleetJobStore";
import { createInitialFleetStages, type FleetUpgradeJob, type FleetUpgradeStatusResponse, type FleetUpgradeExecuteResult } from "../src/shared/contracts/upgradeFleet";

const version = "0.3.7";
const nodes = ["local", "peer", "win"].map((nodeId, index) => ({
  nodeId, label: nodeId, isLocal: nodeId === "local", online: true, version, baseUrl: "http://127.0.0.1:9", token: "",
  osKind: (["wsl", "mac", "win"] as const)[index],
}));
const ctx = { caller: "desktop" as const };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-receipt-"));
  onTestFinished(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const script = path.join(dir, "only-test.cjs");
  fs.writeFileSync(script, 'throw Error("should not launch")');
  const gavel = new GavelGate(dir);
  const trace: string[] = [];
  let now = Date.now(), peerJob: FleetUpgradeJob | null = null;
  const state = {
    online: true, disconnect: false, lostReply: false,
    beforePlan: async () => {},
    beforeReply: async () => {},
    present: (job: FleetUpgradeJob | null) => { peerJob = job; },
    after: (ms: number) => { now += ms; },
  };
  function register() {
    const registry = new CapabilityRegistry({ dataDir: dir, gavelGate: gavel });
    const definitions: CapabilityDefinition[] = [];
    registerFleetUpgradeCapabilities({
      dir, definitions, machine: { machineId: "m", displayName: "WSL", osKind: "wsl", hostname: "test" },
      nodeConfigs: () => nodes, getBaseUrl: () => nodes[0].baseUrl, isWslImpl: () => true,
      nodeStatus: async () => {
        await state.beforePlan();
        return { localNodeId: "local", nodes: nodes.map(n => ({ ...n, online: n.isLocal || state.online })) };
      },
      now: () => new Date(now), resolveNodeBin: () => process.execPath, resolveUpdaterScript: () => script,
      launchWslUpdater: async () => { trace.push("local"); return { unitName: "qa", command: "isolated", args: [], pid: process.pid }; },
      wslPathToWindows: async () => "C:\\fixture\\delta",
      createRemoteClient: () => ({
        invokeCapability: async (id, args) => {
          trace.push(id);
          const result = (value: unknown) => ({ idempotentReplay: false, result: value });
          if (id === "fleet_upgrade_plan") return result({ checksActiveWork: true, planDigest: "a".repeat(64), targets: [{ ready: true }] });
          if (id === "fleet_upgrade_execute") {
            await state.beforeReply();
            if (state.lostReply) throw Error("connection reset after write");
            return result({ ok: true, job: { jobId: "fleet-" + args?.handoffId, status: "running" } });
          }
          if (id !== "fleet_upgrade_status" || !args?.jobId) throw Error("bad lookup");
          if (state.disconnect) throw Error("unavailable");
          return result({ activeJob: peerJob, history: [] });
        },
        confirmGavelTicket: async () => { throw Error("unexpected"); },
        withGavelTicket: () => { throw Error("unexpected"); },
      }),
    });
    for (const def of definitions) registry.register(def);
    return registry;
  }
  let registry = register();
  const invoke = async (id: string, params: Record<string, unknown> = {}) => (await registry.invoke(id, params, ctx)).result;
  const status = async () => ((await invoke("fleet_upgrade_status")) as FleetUpgradeStatusResponse).activeJob!;
  async function dispatch(targetNodes: string[], options = {}) {
    const input = { targetNodes, targetVersion: version, ...options };
    const plan = await invoke("fleet_upgrade_plan", input) as { planDigest: string };
    const command = { ...input, handoffId: crypto.randomUUID(), planDigest: plan.planDigest };
    let ticket = "";
    try { await invoke("fleet_upgrade_execute", command); }
    catch (e) {
      if (!(e instanceof GavelRequiredError)) throw e;
      ticket = e.ticket.id;
    }
    gavel.confirmTicket(ticket, "desktop-user");
    const res = await registry.invoke("fleet_upgrade_execute", command, { ...ctx, gavelTicketId: ticket });
    return res.result as FleetUpgradeExecuteResult;
  }
  function saveAfterRestart(localState: "succeeded" | "running", updaterPid?: number) {
    const at = new Date(now).toISOString();
    const job: FleetUpgradeJob = {
      jobId: "fleet-" + crypto.randomUUID(), planDigest: "a".repeat(64), targetVersion: version, previousVersion: "0.3.6",
      status: "running", currentStage: "backend", startedAt: at, updatedAt: at, stages: createInitialFleetStages(),
      targets: nodes.slice(0, localState === "succeeded" ? 2 : 1).map(n => ({
        nodeId: n.nodeId, label: n.label, platform: n.isLocal ? "wsl" : "darwin", status: n.isLocal ? localState : "running",
        previousVersion: "0.3.6", activeVersion: n.isLocal ? version : "0.3.6", rolledBack: false,
      })),
    };
    writeFleetJobStore(dir, {
      schemaVersion: 1, updatedAt: at, activeJob: job, history: [],
      ...(updaterPid && { updaterJobId: job.jobId, updaterPid }),
    });
    registry = register();
    return job;
  }
  return { dir, trace, invoke, status, dispatch, state, saveAfterRestart, restart: () => { registry = register(); } };
}

it("本机先重启，另一端在线但查无本次任务，结束旧笔并允许重新授权，绝不自动重发", async () => {
  const f = setup();
  const job = f.saveAfterRestart("succeeded");
  f.state.after(60 * 60_000);
  const confirmed = await f.status();
  expect(confirmed.status).toBe("failed");
  expect(confirmed.targets.map(t => t.status)).toEqual(["succeeded", "failed"]);
  expect(confirmed.error).toMatch(/未查到|查无|没有找到/);
  expect(f.trace).toEqual(["fleet_upgrade_status"]);
  const next = await f.dispatch(["peer"]);
  expect(next.job.jobId).not.toBe(job.jobId);
  expect(f.trace.filter(c => c === "fleet_upgrade_execute")).toHaveLength(1);
  expect(readFleetJobStore(f.dir).history.find(j => j.jobId === job.jobId)?.status).toBe("failed");
});

it("发出后断线不能直接结案，恢复连接后按原号承认对端真实回执", async () => {
  const f = setup();
  f.state.lostReply = true;
  const reply = await f.dispatch(["peer"]);
  expect(reply.ok).toBe(false);
  expect(reply.job.status).toBe("running");
  f.state.disconnect = true;
  f.state.after(48 * 60 * 60_000);
  expect((await f.status()).status).toBe("running");
  f.state.disconnect = false;
  f.state.present({ ...reply.job, status: "succeeded" });
  expect((await f.status()).status).toBe("succeeded");
  expect(f.trace.filter(c => c === "fleet_upgrade_execute")).toHaveLength(1);
});

it("远端接收期间即使查询暂时为空也不能提前关单", async () => {
  const f = setup();
  f.state.beforeReply = async () => { expect((await f.status()).status).toBe("running"); };
  const reply = await f.dispatch(["peer"]);
  expect(reply.ok).toBe(true);
  f.state.present({ ...reply.job, status: "succeeded" });
  expect((await f.status()).status).toBe("succeeded");
});

it("只有已接手的更新器真的退出又未写结果时才判失败，不能看版本号猜", async () => {
  const f = setup();
  f.saveAfterRestart("running", process.pid);
  f.state.after(48 * 60 * 60_000);
  expect((await f.status()).status).toBe("running");
  const done = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(done.status).toBe(0);
  f.saveAfterRestart("running", done.pid);
  expect((await f.status()).status).toBe("failed");
});

it("Windows 未接手时即便同版在线也不能判成功，过期关闭本次，迟到的接手请求失效", async () => {
  const f = setup();
  const receiptId = crypto.randomUUID();
  const { job } = await f.dispatch(["win"], { winDeltaPackageDir: f.dir, desktopReceiptId: receiptId });
  expect((await f.status()).status).toBe("running");
  f.restart();
  f.state.after(10 * 60_000);
  const ended = await f.status();
  expect(ended.status).toBe("failed");
  expect(ended.error).toContain("未接手");
  await expect(f.invoke("fleet_upgrade_desktop_receipt", { jobId: job.jobId, receiptId, event: "claim" })).rejects.toThrow(/失效|过期/);
  const next = await f.dispatch(["win"], { winDeltaPackageDir: f.dir, desktopReceiptId: crypto.randomUUID() });
  expect(next.job.jobId).not.toBe(job.jobId);
  expect(f.trace).toEqual([]);
});

it("Windows 已接手时不靠超时结案，只有本次的回执才能完成，不能再次接手", async () => {
  const f = setup();
  const receiptId = crypto.randomUUID();
  const { job, desktopHandoff } = await f.dispatch(["win"], { winDeltaPackageDir: f.dir, desktopReceiptId: receiptId });
  expect(desktopHandoff).toMatchObject({ receiptRequired: true });
  expect(JSON.stringify(job)).not.toContain(receiptId);
  const report = (event: string, receipt = receiptId) => f.invoke("fleet_upgrade_desktop_receipt", { jobId: job.jobId, receiptId: receipt, event });
  await expect(report("installed")).rejects.toThrow();
  await expect(report("claim", crypto.randomUUID())).rejects.toThrow();
  const both = await Promise.allSettled([report("claim"), report("claim")]);
  expect(both.filter(r => r.status === "fulfilled")).toHaveLength(1);
  f.state.after(24 * 60 * 60_000);
  f.restart();
  expect((await f.status()).status).toBe("running");
  await expect(report("installed", crypto.randomUUID())).rejects.toThrow();
  await report("installed");
  const installed = await f.status();
  expect(installed.status).toBe("succeeded");
  expect(installed.stages.map(s => s.status)).toEqual(Array(5).fill("succeeded"));
  await expect(report("failed")).rejects.toThrow();
  expect((await f.status()).status).toBe("succeeded");
});

it.each([false, true])("Windows 预检或交接明确失败，保留本轮失败记录，已接手=%s", async claimed => {
  const f = setup();
  const receiptId = crypto.randomUUID();
  const { job } = await f.dispatch(["win"], { winDeltaPackageDir: f.dir, desktopReceiptId: receiptId });
  const report = (event: string) => f.invoke("fleet_upgrade_desktop_receipt", { jobId: job.jobId, receiptId, event });
  if (claimed) await report("claim");
  await report("failed");
  expect((await f.status()).status).toBe("failed");
  expect((await f.status()).stages.find(s => s.stage === "desktop")?.status).toBe("failed");
});

it("只选 WSL 但由本机 Windows 一起换包时仍必须等桌面端接手", async () => {
  const f = setup();
  const receiptId = crypto.randomUUID();
  const { job, desktopHandoff } = await f.dispatch(["local"], { desktopReceiptId: receiptId, winDeltaPackageDir: f.dir });
  expect(desktopHandoff?.required).toBe(true);
  expect(job.targets.find(t => t.platform === "win32")?.status).toBe("pending");
  expect(job.stages.find(s => s.stage === "backend")?.status).toBe("running");
});

it("本地启动器未登记就退出，超出五分钟接手窗口后旧更新器不能再动手", async () => {
  const f = setup();
  const job = f.saveAfterRestart("running");
  expect((await f.status()).status).toBe("running");
  f.state.after(6 * 60_000);
  expect((await f.status()).status).toBe("failed");
  const late = claimFleetUpdater({ jobId: job.jobId, dataDir: f.dir, targetVersion: version, platform: "wsl", nodeId: "local" }, () => job);
  expect(late.targets[0].status).toBe("failed");
  expect(readFleetJobStore(f.dir).updaterJobId).toBeUndefined();
});

it("收到调用正核对升级包，登记前查询不能确认查无此单", async () => {
  const f = setup();
  const id = crypto.randomUUID();
  let signal!: () => void;
  let proceed!: () => void;
  const ready = new Promise<void>(resolve => { signal = resolve; });
  const resume = new Promise<void>(resolve => { proceed = resolve; });
  f.state.beforePlan = async () => { signal(); await resume; };
  const execution = f.invoke("fleet_upgrade_execute", {
    targetNodes: ["local"], targetVersion: version, handoffId: id, planDigest: "0".repeat(64),
  }).catch(e => e);
  await ready;
  try {
    await expect(f.invoke("fleet_upgrade_status", { jobId: "fleet-" + id })).rejects.toThrow(/登记|核对/);
  } finally {
    proceed();
    await execution;
  }
  expect(await f.invoke("fleet_upgrade_status", { jobId: "fleet-" + id })).toMatchObject({ activeJob: null });
});

it("任务记录读坏时拒绝覆盖，原文件可恢复", async () => {
  const f = setup();
  const job = f.saveAfterRestart("running");
  const file = path.join(f.dir, "upgrade", "fleet-job.json");
  fs.writeFileSync(file, '{"schemaVersion":');
  await expect(f.status()).rejects.toThrow(/暂时无法读取/);
  expect(() => upsertFleetJob(f.dir, job)).toThrow(/暂时无法读取/);
  expect(fs.readFileSync(file, "utf8")).toBe('{"schemaVersion":');
});

it("缺少 Windows 包必须在计划标清，禁止新桌面先执行再预检", async () => {
  const f = setup();
  const input = { targetNodes: ["win"], targetVersion: version };
  const plan = await f.invoke("fleet_upgrade_plan", input) as { warnings: string[]; targets: { ready: boolean }[] };
  expect(plan.targets[0].ready).toBe(false);
  expect(plan.warnings.join(" ")).toContain("Windows");
  await expect(f.dispatch(["win"], { desktopReceiptId: crypto.randomUUID() })).rejects.toThrow(/Windows/);
  expect(readFleetJobStore(f.dir).activeJob).toBeNull();
});
