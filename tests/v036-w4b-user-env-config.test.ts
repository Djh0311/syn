import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectAllowedOpsHosts,
  ensureUserEnvMigrated,
  resolveDefaultBackupLogPath,
  resolveUserEnvConfig,
} from "../src/kernel/userEnvConfig";
import { RenewalStore } from "../src/kernel/memory/renewals";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { readFleetDevices } from "../src/kernel/ops/scanParser";
import { getResticBackupSummary, clearResticCacheForTest } from "../src/kernel/ops/resticBackup";
import { checkReleaseFeed } from "../src/kernel/upgrade/releaseFeed";
import { executeClipHubQuery, executeG4Call, executeIntelRadarQuery } from "../src/kernel/ops/serviceActions";

const tempDirs: string[] = [];

function makeTempDir(prefix = "syn-v036-userenv-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearResticCacheForTest();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v036 Wave 4B-1: Externalized UserEnvConfig & Lossless 0.3.5 Migration", () => {
  it("boots cleanly on a blank new dataDir with zero errors and no hardcoded personal hosts/bills/services", async () => {
    const dir = makeTempDir();
    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });

    const envCfg = resolveUserEnvConfig(dir);
    expect(envCfg.releaseFeed.host).toBeUndefined();
    expect(envCfg.ops.remoteMachines).toEqual([]);
    expect(envCfg.ops.sshFallbackHosts).toEqual({});
    expect(envCfg.ops.protectedServices).toEqual([]);
    expect(envCfg.ops.protectedPaths).toEqual([]);
    expect(envCfg.ops.businessContainerPatterns).toEqual([]);
    expect([...collectAllowedOpsHosts(dir)]).toEqual(["mac", "win-wsl", "windows-tasks"]);
    expect(path.basename(resolveDefaultBackupLogPath(undefined, dir) ?? "backup.log")).toBe("backup.log");

    // Migration on blank dataDir performs zero unnecessary writes
    expect(ensureUserEnvMigrated(dir).migrated).toBe(false);
    expect(fs.existsSync(path.join(dir, "settings.json"))).toBe(false);

    // Renewals seed creates empty header-only ledger
    const store = new MarkdownStore(dir, kbDir);
    const renewals = new RenewalStore(store);
    const seeded = renewals.seed();
    expect(seeded.initialized).toBe(true);
    expect(seeded.summary.totalCount).toBe(0);

    // Ops fleet, restic backup, release feed, and remote services degrade cleanly when unconfigured
    expect(readFleetDevices({ kbDir, dataDir: dir }).map((d) => d.id)).toEqual([
      "mac",
      "win-wsl",
      "windows-tasks",
    ]);
    expect(await getResticBackupSummary({ dataDir: dir })).toEqual({ configured: false, reachable: false });
    await expect(checkReleaseFeed({ dataDir: dir })).rejects.toThrow("未配置发布源");
    expect(await executeG4Call({ action: "health" }, { dataDir: dir, binPaths: [] })).toMatchObject({ ok: false });
    expect(await executeClipHubQuery({ action: "status" }, { dataDir: dir, kbDir })).toMatchObject({ ok: false });
    expect(await executeIntelRadarQuery({ action: "status" }, { dataDir: dir })).toMatchObject({ ok: false });

    const catalog = await buildCapabilityCatalog({
      localNodeId: "local",
      localMachine: "mac",
      listCapabilities: () => [],
      remoteServices: envCfg.ops.remoteServices,
    });
    expect(catalog.items.filter((i) => i.kind === "remote_service")).toEqual([]);
  });

  it("losslessly migrates existing 0.3.5 settings.json & nodes.json without overwriting existing user fields", async () => {
    const dir = makeTempDir();
    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });

    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify(
        {
          kbDir,
          kbWriteMode: "read-write",
          kbPrimary: {
            host: "primary-host",
            fallbackHost: "primary-host-ts",
            helperCommand: "python3 ~/syn-kb/kb_write.py v1",
            enabled: true,
          },
          ops: {
            backupLogPath: "/tmp/custom-backup.log",
            scanTargets: ["edge-node-1"],
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(dir, "nodes.json"),
      JSON.stringify([
        { nodeId: "edge-node-2", label: "Node Edge", baseUrl: "http://100.64.0.10:18940", token: "tok", isLocal: false },
      ]),
    );

    const firstMig = ensureUserEnvMigrated(dir);
    expect(firstMig.migrated).toBe(true);
    // Idempotent second run
    expect(ensureUserEnvMigrated(dir).migrated).toBe(false);

    const migratedRaw = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, any>;
    expect(migratedRaw.kbDir).toBe(kbDir);
    expect(migratedRaw.kbWriteMode).toBe("read-write");
    expect(migratedRaw.ops.backupLogPath).toBe("/tmp/custom-backup.log");
    expect(migratedRaw.releaseFeed).toMatchObject({
      host: "primary-host",
      fallbackHost: "primary-host-ts",
    });
    expect(migratedRaw.ops.sshFallbackHosts).toEqual({
      "primary-host": "primary-host-ts",
    });
    expect(migratedRaw.ops.remoteMachines).toEqual([{ id: "edge-node-2", name: "Node Edge" }]);

    const resolved = resolveUserEnvConfig(dir);
    expect(resolved.releaseFeed.host).toBe("primary-host");
    expect(resolved.ops.backup.localLogPath).toBe("/tmp/custom-backup.log");
    expect(collectAllowedOpsHosts(dir)).toEqual(
      new Set(["mac", "win-wsl", "windows-tasks", "primary-host", "primary-host-ts", "edge-node-1", "edge-node-2"]),
    );
  });

  it("matches both generic ## 待拍板 and legacy ## 等XXX拍板 decision headings in MorningService", () => {
    const dir = makeTempDir();
    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      [
        "# 总览",
        "## 在跑",
        "### Alpha",
        "- 现在：进行中",
        "- 等他定：是否开启新功能？",
        "",
        "### Beta",
        "- 现在：待定",
        "- 等他定：是否迁移旧配置？",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(kbDir, "项目卡-Alpha.md"),
      "# 项目卡：Alpha\n\n## 待拍板\n- 是否开启新功能？\n- 保留条目\n\n## 关键决定\n",
    );
    fs.writeFileSync(
      path.join(kbDir, "项目卡-Beta.md"),
      "# 项目卡：Beta\n\n## 等团队负责人拍板\n- 是否迁移旧配置？\n- 遗留条目\n\n## 关键决定\n",
    );

    const store = new MarkdownStore(dir, kbDir);
    const morning = new MorningService(store);
    const report = morning.report();
    expect(report.pendingDecisions).toHaveLength(2);
    morning.decide({ source: "overview_md", decisionId: report.pendingDecisions[0].decisionId, decision: "开启" });
    morning.decide({ source: "overview_md", decisionId: report.pendingDecisions[1].decisionId, decision: "迁移" });
    const alphaText = fs.readFileSync(path.join(kbDir, "项目卡-Alpha.md"), "utf8");
    const betaText = fs.readFileSync(path.join(kbDir, "项目卡-Beta.md"), "utf8");
    expect(alphaText.split("## 待拍板")[1].split("## ")[0]).not.toContain("是否开启新功能？");
    expect(alphaText).toContain("保留条目");
    expect(alphaText).toContain("定了 是否开启新功能？ → 开启");
    expect(betaText.split("## 等团队负责人拍板")[1].split("## ")[0]).not.toContain("是否迁移旧配置？");
    expect(betaText).toContain("遗留条目");
    expect(betaText).toContain("定了 是否迁移旧配置？ → 迁移");
  });
});
