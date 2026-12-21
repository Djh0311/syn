import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import * as fleet from "../src/kernel/upgrade/fleetOrchestrator";
import { readFleetJobStore, runUpdaterJobFile } from "../src/kernel/upgrade/updaterRunner";
import { getAppVersion } from "../src/shared/serviceUnit";
import type { FleetUpgradePlan, FleetUpgradeExecuteResult } from "../src/shared/contracts/upgradeFleet";
import { fixture } from "./kernelFixture";

it("two kernels use the same upgrade receipt over HTTP for a busy, failed and successful switch", async () => {
  const register = fleet.registerFleetUpgradeCapabilities;
  const token = randomUUID();
  const version = getAppVersion();
  let peerUrl = "";
  let registered = 0;
  let launched = 0;
  let switches = 0;
  let failLaunch = true;
  const injection = vi.spyOn(fleet, "registerFleetUpgradeCapabilities").mockImplementation(deps => {
    const isPeer = registered++ === 0;
    const script = path.join(deps.dir, "test-only.cjs");
    fs.writeFileSync(script, 'throw Error("do not launch"); // switchGuardSocket');
    const peer = { nodeId: "peer", label: "peer", baseUrl: peerUrl, token, isLocal: false };
    const local = { ...peer, nodeId: "local", isLocal: true };
    const desktop = { ...peer, nodeId: "win", label: "Windows" };
    const nodes = isPeer ? [local] : [local, peer, desktop];
    register({
      ...deps,
      nodeConfigs: () => nodes,
      nodeStatus: async () => ({
        localNodeId: "local", nodes: nodes.map(n => ({ ...n, osKind: n === desktop ? "win" : "wsl", online: true, version })),
      }),
      resolveNodeBin: () => process.execPath,
      resolveUpdaterScript: () => script,
      launchMacUpdater: async () => { throw Error("Unexpected platform"); },
      launchWslUpdater: async ({ jobFile }) => {
        if (!isPeer) throw Error("Wrong kernel");
        launched++;
        if (failLaunch) throw Error("isolated launcher failed");
        const result = await runUpdaterJobFile(jobFile, {
          runWsl: async opts => {
            await opts.beforeSwitch!();
            switches++;
            await opts.onStep?.("health-probe");
            return { ok: true, targetVersion: version, previousVersion: version, activeVersion: version, rolledBack: false, steps: [] };
          },
        });
        if (!result.ok) throw Error(result.job.error);
        return { unitName: "test", command: "", args: [] };
      },
    });
  });
  onTestFinished(() => injection.mockRestore());
  const peer = await fixture({ authToken: token });
  peerUrl = peer.url;
  const controller = await fixture();
  expect(registered).toBe(2);
  const dispatch = async (includeDesktop = false) => {
    const targetNodes = includeDesktop ? ["peer", "win"] : ["peer"];
    const input = { targetNodes, targetVersion: version };
    const { result: plan } = await controller.client.invokeCapability("fleet_upgrade_plan", input);
    expect(plan).toMatchObject({ checksActiveWork: true });
    expect((plan as FleetUpgradePlan).targets.map(t => t.nodeId)).toEqual(targetNodes);
    const command = { ...input, planDigest: (plan as FleetUpgradePlan).planDigest, handoffId: randomUUID() };
    const { client } = controller;
    let ticketId = "";
    try { await client.invokeCapability("fleet_upgrade_execute", command); }
    catch (err) {
      expect(err).toMatchObject({ status: 428, code: "GAVEL_REQUIRED" });
      ticketId = (err as { ticket: { id: string } }).ticket.id;
    }
    // v0.3.13 explicit two-step mode for withGavelTicket retry
    await client.confirmGavelTicket(ticketId, { autoExecute: false });
    const reply = await client.withGavelTicket(ticketId).invokeCapability("fleet_upgrade_execute", command);
    const result = reply.result as FleetUpgradeExecuteResult;
    expect(result.job.jobId).toBe("fleet-" + command.handoffId);
    return result;
  };

  const { threadId } = await peer.thread();
  await peer.client.updateThread(threadId, { permissionMode: "ask" });
  await peer.message(threadId, "permission");
  await expect.poll(async () => (await peer.client.getThreadDetail(threadId)).pendingApprovals.length).toBe(1);
  const busy = await dispatch(true);
  expect(busy.ok).toBe(false);
  expect(busy.desktopHandoff).toBeUndefined();
  expect(busy.job.status).toBe("failed");
  expect(busy.job.error).toContain("升级已延后");
  expect(launched).toBe(0);
  const [approval] = (await peer.client.getThreadDetail(threadId)).pendingApprovals;
  await peer.client.resolveApproval(threadId, approval.approvalId, { optionId: "yes" });
  await peer.done(threadId);

  const failed = await dispatch(true);
  expect(failed.desktopHandoff).toBeUndefined();
  expect(failed.job.status).toBe("failed");
  expect(readFleetJobStore(peer.dataDir).activeJob?.jobId).toBe(failed.job.jobId);
  expect(failed.ok).toBe(false);
  expect(failed.job.error).toContain("isolated launcher failed");
  expect(switches).toBe(0);
  failLaunch = false;
  const ok = await dispatch();
  expect(ok.ok).toBe(true);
  const status = await controller.client.invokeCapability("fleet_upgrade_status", { jobId: ok.job.jobId });
  expect(status.result).toMatchObject({ activeJob: { jobId: ok.job.jobId, status: "succeeded" } });
  expect(readFleetJobStore(peer.dataDir).activeJob).toMatchObject({ jobId: ok.job.jobId, status: "succeeded" });
  expect(launched).toBe(2);
  expect(switches).toBe(1);
  expect(peer.calls().filter(c => c.method === "session/prompt")).toHaveLength(1);
}, 30_000);
