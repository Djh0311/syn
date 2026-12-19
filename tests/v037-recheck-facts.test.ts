import { collectDefaultScanTargets, localOpsMachineIds } from "../src/kernel/userEnvConfig";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { evaluateRenewal } from "@/kernel/memory/renewals";
import { startKernel } from "@/kernel/server";
import { recordTurn } from "@/kernel/usage/turnLedger";
import { RemoteKernelClient } from "@/shared/remoteClient";
import {
  matchRenewalSource, recomputeRenewalSummary, resolveRenewalCardPrimaryDisplay,
} from "@/renderer/features/capabilities/RenewalParts";
import { findFleetDeviceForSynNode } from "@/renderer/features/ops/opsShared";

it("an empty installation never treats a reserved ID as a configured remote host", () => {
  const dir = mkdtempSync(join(tmpdir(), "syn-empty-ops-"));
  for (const kind of ["mac", "linux", "win", "wsl"] as const) {
    const targets = collectDefaultScanTargets(dir, kind);
    expect(targets.filter(id => !localOpsMachineIds(kind).includes(id))).toEqual([]);
  }
  expect(collectDefaultScanTargets(dir, "linux")).toEqual([]);
  expect(collectDefaultScanTargets(dir, "wsl")).toEqual(["win-wsl", "windows-tasks"]);
  expect(collectDefaultScanTargets(dir, "win")).toEqual(["windows-tasks"]);
  expect(collectDefaultScanTargets(dir, "mac")).toEqual(["mac"]);
});

it("A3: a native Linux node with no identity match must not inherit another WSL device", () => {
  const node = {
    config: { nodeId: "linux-a", label: "A", isLocal: true },
    snapshot: { machine: { machineId: "ma", hostname: "linux-a", osKind: "linux" } },
  };
  const fleet = [{ id: "win-wsl", host: "desktop-b", name: "B" }];
  expect(findFleetDeviceForSynNode(node as never, fleet as never)?.id).toBeUndefined();
});

it("A3: a reserved local device requires its own node, explicit local transport and no conflicting identities", () => {
  const node = {
    config: { nodeId: "n1", label: "A", isLocal: true },
    snapshot: { machine: { machineId: "ma", hostname: "desktop-a", osKind: "wsl" } },
  } as never;
  const local = { id: "win-wsl", name: "A", transport: "local" };
  expect(findFleetDeviceForSynNode(node, [local] as never, "n1")).toBe(local);
  expect(findFleetDeviceForSynNode(node, [local] as never, "n2")).toBeUndefined();
  expect(findFleetDeviceForSynNode(node, [{ ...local, host: "desktop-b" }] as never, "n1")).toBeUndefined();
  expect(findFleetDeviceForSynNode(node, [local, { id: "ma" }] as never, "n1")).toBeUndefined();
  const mac = { config: { nodeId: "remote-mac" }, snapshot: { machine: { osKind: "mac", hostname: "laptop.example.test" } } };
  const fleet = [{ id: "mac", name: "Mac", transport: "local" }];
  expect(findFleetDeviceForSynNode(mac as never, fleet as never, "n1")).toBeUndefined();
  expect(findFleetDeviceForSynNode(mac as never, [{ ...fleet[0], host: "laptop.example.test" }] as never, "n1")?.id).toBe("mac");
});

it("A4: a partial usage breakdown must preserve the reported total in /api/usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "syn-usage-"));
  const work = mkdtempSync(join(tmpdir(), "syn-project-"));
  const kernel = await startKernel({ dataDir: dir, port: 0, authToken: "fixture", disableAutoMagpie: true });
  try {
    const client = new RemoteKernelClient(kernel.baseUrl, { token: "fixture" });
    const project = await client.createProject({ cwd: work, name: "partial" });
    const row = recordTurn(dir, {
      id: "turn-1", threadId: "thread-1", projectId: project.projectId, entryId: "opencode",
      model: "big-pickle", effort: null, status: "ok", durationMs: 120, retryCount: 0,
    }, undefined, { totalTokens: 1000, outputTokens: 100, cacheReadTokens: 200 });
    const summary = await client.usage("7d");
    expect(row.totalTokens).toBe(1000);
    expect(summary.overview.providers.find(p => p.provider === "opencode")?.totalTokens).toBe(row.totalTokens);
  } finally {
    await kernel.dispose();
  }
});

it("A5: a live zero balance takes priority over an old amount in the notes", () => {
  const item = evaluateRenewal({
    id: "a", name: "G4", category: "AI订阅额度", cycle: "按量", method: "按量余额",
    costRaw: "待补", risk: "P1", notes: "余额 USD 50", nextDueDate: "待补",
  } as never);
  const source = matchRenewalSource(item, [
    { key: "g4", label: "G4", sourceKind: "live", status: "ok", balance: 0, currency: "USD" } as never,
  ]);
  expect(source?.balance).toBe(0);
  const card = resolveRenewalCardPrimaryDisplay(item, source);
  const summary = recomputeRenewalSummary([item], { activeCreditUsd: 0 } as never, new Map([[item.id, source!]]));
  expect(card.primary).toContain("0.00");
  expect(summary.activeCreditUsd).toBe(0);
});
