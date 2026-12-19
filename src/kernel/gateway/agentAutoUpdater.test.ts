import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_UPDATES_HISTORY_MAX_ITEMS,
  LENNY_VENDOR_SAFE_NOTE,
  MANAGED_AGENT_METADATA,
  type ManagedAgentId,
} from "../../shared/contracts/agentUpdates";
import type { AcpEngine } from "../acpEngine";
import { CapabilityRegistry } from "../capabilityRegistry";
import type { IndexDb } from "../db";
import { createGatewayDomain } from "../domains/gatewayDomain";
import { EventBus } from "../eventBus";
import type { JobQueue } from "../jobQueue";
import { ModuleRegistry } from "../moduleRegistry";
import { SettingsManager } from "../settingsManager";
import type { TerminalManager } from "../terminalManager";
import {
  AGY_WRAPPER_FINGERPRINT,
  DEFAULT_AGY_RELEASE_URL,
  DEFAULT_DEVIN_RELEASE_URL,
  checkAllManagedAgents,
  extractLatestVersionFromCheck,
  fetchJsonReleaseLatest,
  upgradeManagedAgent,
  type ExecImpl,
} from "./agentUpdateCatalog";
import { defaultExecImpl } from "./agentUpdateHelpers";
import { AgentAutoUpdater, registerAgentUpdateCapabilities } from "./agentAutoUpdater";

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-wb5-agent-updater-"));
  tempDirs.push(root);
  const dataDir = path.join(root, "data");
  const homeDir = path.join(root, "home");
  const localBin = path.join(homeDir, ".local", "bin");
  const lennyDir = path.join(homeDir, ".local", "share", "lenny");
  const lennyBin = path.join(lennyDir, "bin");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(lennyBin, { recursive: true });
  return { root, dataDir, homeDir, localBin, lennyDir, lennyBin };
}

function writeExecFile(filePath: string, content = "#!/bin/sh\necho ok\n") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("W-B5 Agent & ACP unified version check + idle auto-updater", () => {
  it("shares a cold status lookup and runs at most two local version probes at a time", async () => {
    const sb = makeSandbox();
    const bins = ["codex", "devin", "opencode", "pi", "claude"];
    for (const name of bins) writeExecFile(path.join(sb.localBin, name));
    const calls: string[] = [];
    let active = 0, peak = 0;
    const execImpl: ExecImpl = async (cmd, args) => {
      calls.push(path.basename(cmd));
      peak = Math.max(peak, ++active);
      try {
        return await defaultExecImpl(process.execPath, args);
      } finally {
        active--;
      }
    };
    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" }, execImpl },
      getActivityState: () => ({ activeThreads: 0, activeJobs: 0, reasons: [] }),
    });
    const [first, second] = await Promise.all([updater.getStatus(), updater.getStatus()]);
    expect(calls.slice().sort()).toEqual(bins.slice().sort());
    expect(peak).toBeLessThanOrEqual(2);
    expect(first.items).toEqual(second.items);
    for (const name of bins) {
      expect(first.items.find(item => item.id === name)?.currentVersion).toBe(process.versions.node);
    }
    await updater.getStatus();
    expect(calls).toHaveLength(bins.length);
  });

  it("checks all 6 families (8 items) with real-format npm/CLI/release responses and degrades cleanly on network failure", async () => {
    const sb = makeSandbox();
    writeExecFile(
      path.join(sb.localBin, "agy"),
      `#!/bin/sh\n${AGY_WRAPPER_FINGERPRINT}: selector\nexec "${path.join(sb.localBin, "agy-bin")}" "$@"\n`,
    );
    writeExecFile(path.join(sb.localBin, "agy-bin"), "agy-binary-v1.5.25");
    writeExecFile(path.join(sb.localBin, "codex"));
    writeExecFile(path.join(sb.localBin, "devin"));
    writeExecFile(path.join(sb.localBin, "opencode"));
    writeExecFile(path.join(sb.localBin, "pi"));
    writeExecFile(path.join(sb.localBin, "claude"));

    const codexAcpPkgDir = path.join(
      sb.lennyDir,
      "vendor/codex-acp/2.6.0/node_modules/@agentclientprotocol/codex-acp",
    );
    fs.mkdirSync(path.join(codexAcpPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(codexAcpPkgDir, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "2.6.0" }));
    fs.writeFileSync(path.join(codexAcpPkgDir, "dist/index.js"), "console.log('2.6.0');\n");
    writeExecFile(
      path.join(sb.lennyBin, "codex-acp"),
      `#!/bin/sh\nexec node "${path.join(codexAcpPkgDir, "dist/index.js")}" "$@"\n`,
    );

    const piAcpPkgDir = path.join(sb.lennyDir, "vendor/pi-acp/0.0.34/node_modules/pi-acp");
    fs.mkdirSync(path.join(piAcpPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(piAcpPkgDir, "package.json"), JSON.stringify({ name: "pi-acp", version: "0.0.34" }));
    fs.writeFileSync(path.join(piAcpPkgDir, "dist/lenny-poracode.mjs"), "console.log('pi-acp');\n");
    writeExecFile(
      path.join(sb.lennyBin, "lenny-pi-acp"),
      `#!/bin/sh\nexec node "${path.join(piAcpPkgDir, "dist/lenny-poracode.mjs")}" "$@"\n`,
    );

    const execImpl: ExecImpl = async (cmd, args) => {
      const base = path.basename(cmd);
      if (args[0] === "--version") {
        if (base === "agy-bin") return { stdout: "1.5.25\n", stderr: "", exitCode: 0 };
        if (base === "codex") return { stdout: "codex-cli 0.164.0\n", stderr: "", exitCode: 0 };
        if (base === "devin") return { stdout: "devin 3000.16.16 (abc)\n", stderr: "", exitCode: 0 };
        if (base === "opencode") return { stdout: "2.5.1\n", stderr: "", exitCode: 0 };
        if (base === "pi") return { stdout: "1.6.0\n", stderr: "", exitCode: 0 };
        if (base === "claude") return { stdout: "2.1.322 (Claude Code)\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    };

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("%40openai%2Fcodex")) {
        return new Response(JSON.stringify({ version: "0.172.0" }), { status: 200 });
      }
      if (url.includes("%40agentclientprotocol%2Fcodex-acp")) {
        return new Response(JSON.stringify({ version: "2.7.0" }), { status: 200 });
      }
      if (url.includes("%40earendil-works%2Fpi-coding-agent")) {
        return new Response(JSON.stringify({ version: "1.6.0" }), { status: 200 });
      }
      if (url.includes("/pi-acp/latest")) {
        return new Response(JSON.stringify({ version: "0.0.35" }), { status: 200 });
      }
      if (url.includes("%40anthropic-ai%2Fclaude-code")) {
        return new Response(JSON.stringify({ version: "2.1.335" }), { status: 200 });
      }
      if (url.includes("agy-release")) {
        return new Response(JSON.stringify({ version: "1.5.30" }), { status: 200 });
      }
      if (url.includes("opencode-release")) {
        return new Response(JSON.stringify({ tag_name: "v2.6.0" }), { status: 200 });
      }
      // Simulate network error for devin to verify graceful degradation.
      throw new Error("ENETUNREACH");
    }) as typeof fetch;

    const items = await checkAllManagedAgents({
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      fetchImpl,
      releaseUrls: { agy: "https://example.test/agy-release", devin: "https://example.test/devin-release", opencode: "https://example.test/opencode-release" },
    });

    expect(items).toHaveLength(MANAGED_AGENT_METADATA.length);
    const byId = new Map(items.map((i) => [i.id, i]));

    expect(byId.get("agy")).toMatchObject({
      installed: true,
      currentVersion: "1.5.25",
      latestVersion: "1.5.30",
      updateAvailable: true,
      wrapperSafeNote: "仅升级 agy-bin 本体，保留选号包装壳",
    });
    expect(byId.get("codex")).toMatchObject({ currentVersion: "0.164.0", latestVersion: "0.172.0", updateAvailable: true });
    expect(byId.get("codex-acp")).toMatchObject({ currentVersion: "2.6.0", latestVersion: "2.7.0", updateAvailable: true });
    expect(byId.get("opencode")).toMatchObject({ currentVersion: "2.5.1", latestVersion: "2.6.0", updateAvailable: true });
    expect(byId.get("pi")).toMatchObject({ currentVersion: "1.6.0", latestVersion: "1.6.0", updateAvailable: false });
    expect(byId.get("pi-acp")).toMatchObject({ currentVersion: "0.0.34", latestVersion: "0.0.35", updateAvailable: true });
    expect(byId.get("claude")).toMatchObject({ currentVersion: "2.1.322", latestVersion: "2.1.335", updateAvailable: true });

    // Network failure on devin retains local version with clear error and does not throw
    expect(byId.get("devin")).toMatchObject({
      installed: true,
      currentVersion: "3000.16.16",
      latestVersion: null,
      updateAvailable: false,
    });
    expect(byId.get("devin")?.error).toContain("ENETUNREACH");
  });

  it("AGY upgrade creates agy-bin.bak-<oldVersion> during upgrade, cleans it up after smoke pass, and preserves ~/.local/bin/agy wrapper", async () => {
    const sb = makeSandbox();
    const wrapperPath = path.join(sb.localBin, "agy");
    const agyBinPath = path.join(sb.localBin, "agy-bin");
    const wrapperBody = `#!/bin/sh\n${AGY_WRAPPER_FINGERPRINT}: selector\nexec "${agyBinPath}" "$@"\n`;
    writeExecFile(wrapperPath, wrapperBody);
    writeExecFile(agyBinPath, "OLD-AGY-BIN-1.5.25");

    let currentBinVersion = "1.5.25";
    const execImpl: ExecImpl = async (_cmd, args) => {
      if (args[0] === "--version") return { stdout: `${currentBinVersion}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "acp" && args[1] === "--help") return { stdout: "Usage: agy-bin acp", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "unknown", exitCode: 1 };
    };

    const backupFile = path.join(sb.localBin, "agy-bin.bak-1.5.25");
    let backupContentDuringUpgrade = "";
    const result = await upgradeManagedAgent("agy", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "1.5.30",
      agyUpgradeImpl: async ({ binaryPath }) => {
        expect(fs.existsSync(backupFile)).toBe(true);
        backupContentDuringUpgrade = fs.readFileSync(backupFile, "utf8");
        fs.writeFileSync(binaryPath, "NEW-AGY-BIN-1.5.30", { mode: 0o755 });
        currentBinVersion = "1.5.30";
      },
    });

    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(result.smokeOk).toBe(true);
    expect(result.fromVersion).toBe("1.5.25");
    expect(result.toVersion).toBe("1.5.30");
    expect(backupContentDuringUpgrade).toBe("OLD-AGY-BIN-1.5.25");
    // Attempt-owned temporary .bak is cleaned up after smoke succeeds
    expect(fs.existsSync(backupFile)).toBe(false);
    expect(fs.readFileSync(agyBinPath, "utf8")).toBe("NEW-AGY-BIN-1.5.30");
    expect(fs.readFileSync(wrapperPath, "utf8")).toBe(wrapperBody);
  });

  it("AGY upgrade aborts and restores agy-bin.bak-<oldVersion> if ~/.local/bin/agy wrapper is overwritten", async () => {
    const sb = makeSandbox();
    const wrapperPath = path.join(sb.localBin, "agy");
    const agyBinPath = path.join(sb.localBin, "agy-bin");
    const wrapperBody = `#!/bin/sh\n${AGY_WRAPPER_FINGERPRINT}: selector\nexec "${agyBinPath}" "$@"\n`;
    writeExecFile(wrapperPath, wrapperBody);
    writeExecFile(agyBinPath, "OLD-AGY-BIN-1.5.25");

    const execImpl: ExecImpl = async (_cmd, args) => {
      if (args[0] === "--version") return { stdout: "1.5.25\n", stderr: "", exitCode: 0 };
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };

    const result = await upgradeManagedAgent("agy", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "1.5.30",
      agyUpgradeImpl: async ({ binaryPath, wrapperPath: wPath }) => {
        fs.writeFileSync(binaryPath, "CORRUPTED-NEW-BIN", { mode: 0o755 });
        // Simulate a rogue installer overwriting ~/.local/bin/agy without the launcher marker!
        fs.writeFileSync(wPath, "#!/bin/sh\necho hijacked\n", { mode: 0o755 });
      },
    });

    expect(result.ok).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.smokeOk).toBe(false);
    expect(result.summary).toContain("选号包装壳被改写或删除");
    // agy-bin must be restored to original 1.5.25 bytes and wrapper restored!
    expect(fs.readFileSync(agyBinPath, "utf8")).toBe("OLD-AGY-BIN-1.5.25");
    expect(fs.readFileSync(wrapperPath, "utf8")).toBe(wrapperBody);
  });

  it("refuses auto-upgrade and manual upgrade when active threads or scheduled jobs are running", async () => {
    const sb = makeSandbox();
    let activeThreads = 1;
    let activeJobs = 0;
    const upgradeCalls: string[] = [];

    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" } },
      getActivityState: () => ({
        activeThreads,
        activeJobs,
        reasons: activeThreads > 0 ? ["存在 1 个运行中对话"] : ["存在 1 个定时任务"],
      }),
      checkAllImpl: async ({ lockedIds }) =>
        MANAGED_AGENT_METADATA.map((m) => ({
          id: m.id,
          family: m.family,
          name: m.name,
          kind: m.kind,
          installed: true,
          currentVersion: "1.0.0",
          latestVersion: "2.0.0",
          updateAvailable: true,
          locked: lockedIds?.has(m.id) ?? false,
          checkedAt: "2026-12-09T00:00:00.000Z",
        })),
      upgradeOneImpl: async (id) => {
        upgradeCalls.push(id);
        return {
          agentId: id,
          fromVersion: "1.0.0",
          toVersion: "2.0.0",
          ok: true,
          rolledBack: false,
          smokeOk: true,
          summary: "ok",
        };
      },
    });

    updater.setPolicy({ autoUpgradeEnabled: true });

    const autoRes1 = await updater.runIdleAutoUpgrade();
    expect(autoRes1.ran).toBe(false);
    expect(autoRes1.reason).toContain("运行中对话");
    expect(upgradeCalls).toEqual([]);

    activeThreads = 0;
    activeJobs = 1;
    const manualRes = await updater.upgradeNow({ agentId: "codex" });
    expect(manualRes.upgraded).toEqual([]);
    expect(manualRes.skipped[0]?.reason).toContain("定时任务");
    expect(manualRes.snapshot.busy).toBe(true);
    expect(upgradeCalls).toEqual([]);
  });

  it("persists per-agent lock policy, skips locked agents, rolls back failed smoke checks, and bounds history", async () => {
    const sb = makeSandbox();
    const versions: Record<string, string> = { codex: "0.164.0", claude: "2.1.322", opencode: "1.0.0" };

    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" } },
      getActivityState: () => ({ activeThreads: 0, activeJobs: 0, reasons: [] }),
      checkAllImpl: async ({ lockedIds, agentIds }) => {
        const list = agentIds?.length
          ? MANAGED_AGENT_METADATA.filter((m) => agentIds.includes(m.id))
          : MANAGED_AGENT_METADATA;
        return list.map((m) => {
          const cur = versions[m.id] ?? "1.0.0";
          const latest = m.id === "codex" ? "0.172.0" : m.id === "claude" ? "2.1.335" : m.id === "opencode" ? "1.1.0" : cur;
          return {
            id: m.id,
            family: m.family,
            name: m.name,
            kind: m.kind,
            installed: m.id in versions,
            currentVersion: cur,
            latestVersion: latest,
            updateAvailable: cur !== latest,
            locked: lockedIds?.has(m.id) ?? false,
            checkedAt: "2026-12-09T00:00:00.000Z",
          };
        });
      },
      upgradeOneImpl: async (id, deps) => {
        if (id === "claude") {
          // Simulate smoke failure -> auto rollback
          return {
            agentId: id,
            fromVersion: versions[id],
            toVersion: deps.targetVersion ?? null,
            ok: false,
            rolledBack: true,
            smokeOk: false,
            summary: "升级后冒烟失败，已自动回退 (--version failed)",
          };
        }
        const prev = versions[id];
        versions[id] = deps.targetVersion ?? prev;
        return {
          agentId: id,
          fromVersion: prev,
          toVersion: versions[id],
          ok: true,
          rolledBack: false,
          smokeOk: true,
          summary: `已升级至 ${versions[id]}`,
        };
      },
    });

    // Lock codex and enable auto-upgrade
    updater.setPolicy({ autoUpgradeEnabled: true, lockAgentId: "codex", locked: true });
    const policyFile = path.join(sb.dataDir, "gateway/agent-upgrade-policy.json");
    expect(JSON.parse(fs.readFileSync(policyFile, "utf8"))).toMatchObject({
      autoUpgradeEnabled: true,
      lockedIds: ["codex"],
    });

    const autoRes = await updater.runIdleAutoUpgrade();
    expect(autoRes.ran).toBe(true);
    expect(autoRes.skipped.find((s) => s.agentId === "codex")?.reason).toContain("锁定");
    // claude failed smoke & rolled back, opencode still succeeded in the same run
    const claudeHist = autoRes.upgraded.find((u) => u.agentId === "claude");
    const opencodeHist = autoRes.upgraded.find((u) => u.agentId === "opencode");
    expect(claudeHist).toMatchObject({ ok: false, rolledBack: true, smokeOk: false, trigger: "idle-auto" });
    expect(opencodeHist).toMatchObject({ ok: true, rolledBack: false, smokeOk: true, toVersion: "1.1.0" });
    expect(versions.codex).toBe("0.164.0");
    expect(versions.claude).toBe("2.1.322");
    expect(versions.opencode).toBe("1.1.0");

    // Verify bounded history persistence (<= 500 items)
    const historyFile = path.join(sb.dataDir, "gateway/agent-upgrade-history.json");
    const seedEntries = Array.from({ length: 505 }, (_, i) => ({
      at: "2026-12-09T00:00:00.000Z",
      agentId: "opencode" as ManagedAgentId,
      fromVersion: `1.0.${i}`,
      toVersion: `1.0.${i + 1}`,
      trigger: "idle-auto" as const,
      ok: true,
      rolledBack: false,
      smokeOk: true,
      summary: "ok",
    }));
    fs.writeFileSync(historyFile, JSON.stringify(seedEntries));
    await updater.upgradeNow({ agentId: "claude" });
    const storedHistory = JSON.parse(fs.readFileSync(historyFile, "utf8")) as unknown[];
    expect(storedHistory.length).toBe(AGENT_UPDATES_HISTORY_MAX_ITEMS);
  });

  it("registers all 4 capabilities into CapabilityRegistry", async () => {
    const sb = makeSandbox();
    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" } },
      getActivityState: () => ({ activeThreads: 0, activeJobs: 0, reasons: [] }),
      checkAllImpl: async ({ lockedIds }) =>
        MANAGED_AGENT_METADATA.map((m) => ({
          id: m.id,
          family: m.family,
          name: m.name,
          kind: m.kind,
          installed: true,
          currentVersion: "1.0.0",
          latestVersion: "1.0.0",
          updateAvailable: false,
          locked: lockedIds?.has(m.id) ?? false,
          checkedAt: "2026-12-09T00:00:00.000Z",
        })),
    });

    const definitions: Parameters<typeof registerAgentUpdateCapabilities>[0]["definitions"] = [];
    registerAgentUpdateCapabilities({ definitions, updater });

    const registry = new CapabilityRegistry({ dataDir: sb.dataDir });
    for (const def of definitions) registry.register(def);

    const caps = registry.listCapabilities().map((c) => ({ id: c.id, mutating: c.mutating }));
    expect(caps).toEqual([
      { id: "agent_updates_status", mutating: false },
      { id: "agent_updates_check", mutating: false },
      { id: "agent_updates_policy_set", mutating: true },
      { id: "agent_updates_upgrade", mutating: true },
    ]);

    const policyRes = await registry.invoke(
      "agent_updates_policy_set",
      { autoUpgradeEnabled: true, lockAgentId: "agy", locked: true },
      { caller: "test" },
    );
    expect((policyRes.result as { autoUpgradeEnabled: boolean; lockedIds: string[] })).toMatchObject({
      autoUpgradeEnabled: true,
      lockedIds: ["agy"],
    });

    const checkRes = await registry.invoke("agent_updates_check", {}, { caller: "test" });
    expect((checkRes.result as { items: Array<{ id: string; locked: boolean }> }).items.find((i) => i.id === "agy")?.locked).toBe(true);
  });

  it("uses real AGY CHANGELOG.md & Devin manifest.json URLs and rejects HTML 301/404 responses", async () => {
    expect(DEFAULT_AGY_RELEASE_URL).toBe(
      "https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md",
    );
    expect(DEFAULT_DEVIN_RELEASE_URL).toBe("https://static.devin.ai/cli/current/manifest.json");

    // 1. HTML content-type (e.g. after 301 redirect to docs page) must NEVER extract doc numbers as version
    const htmlCtRes = await fetchJsonReleaseLatest("Devin", DEFAULT_DEVIN_RELEASE_URL, (async () =>
      new Response("<div>Devin CLI v9.9.9 documentation</div>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch);
    expect(htmlCtRes.latestVersion).toBeNull();
    expect(htmlCtRes.error).toContain("HTML");

    // 2. HTML body without content-type header must also be rejected
    const htmlBodyRes = await fetchJsonReleaseLatest("AGY", DEFAULT_AGY_RELEASE_URL, (async () =>
      new Response("<!DOCTYPE html><html><body>Version 99.0.0</body></html>", { status: 200 })) as typeof fetch);
    expect(htmlBodyRes.latestVersion).toBeNull();
    expect(htmlBodyRes.error).toContain("HTML");

    // 3. HTTP 404 must degrade cleanly
    const notFoundRes = await fetchJsonReleaseLatest("AGY", DEFAULT_AGY_RELEASE_URL, (async () =>
      new Response("Not Found 1.2.3", { status: 404 })) as typeof fetch);
    expect(notFoundRes.latestVersion).toBeNull();
    expect(notFoundRes.error).toContain("HTTP 404");

    // 4. Real AGY CHANGELOG.md & Devin manifest.json parsing
    const sb = makeSandbox();
    writeExecFile(path.join(sb.localBin, "agy-bin"));
    writeExecFile(path.join(sb.localBin, "devin"));
    const items = await checkAllManagedAgents({
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      agentIds: ["agy", "devin"],
      execImpl: async (cmd, args) => {
        if (args[0] === "--version") {
          return path.basename(cmd) === "agy-bin"
            ? { stdout: "1.5.25\n", stderr: "", exitCode: 0 }
            : { stdout: "devin 3000.16.15 (abc)\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 1 };
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === DEFAULT_AGY_RELEASE_URL) {
          return new Response(
            "# Changelog\n\n## [Unreleased]\n\n## v1.5.26 (2026-12-08)\n- Fix\n\n## v1.5.25\n- Prev\n",
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        }
        if (url === DEFAULT_DEVIN_RELEASE_URL) {
          return new Response(JSON.stringify({ version: "3000.16.16", url: "https://static.devin.ai/cli/devin" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
    });

    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("agy")).toMatchObject({ currentVersion: "1.5.25", latestVersion: "1.5.26", updateAvailable: true });
    expect(byId.get("devin")).toMatchObject({
      currentVersion: "3000.16.15",
      latestVersion: "3000.16.16",
      updateAvailable: true,
    });
  });

  it("AGY self-upgrade invokes `agy-bin update` without `--target` and keeps wrapper intact", async () => {
    const sb = makeSandbox();
    const wrapperPath = path.join(sb.localBin, "agy");
    const agyBinPath = path.join(sb.localBin, "agy-bin");
    const wrapperBody = `#!/bin/sh\n${AGY_WRAPPER_FINGERPRINT}: selector\nexec "${agyBinPath}" "$@"\n`;
    writeExecFile(wrapperPath, wrapperBody);
    writeExecFile(agyBinPath, "OLD-AGY-BIN-1.5.25");

    const calls: Array<{ cmd: string; args: string[] }> = [];
    let currentBinVersion = "1.5.25";
    const execImpl: ExecImpl = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "--version") return { stdout: `${currentBinVersion}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "update") {
        expect(args).toEqual(["update"]);
        fs.writeFileSync(agyBinPath, "NEW-AGY-BIN-1.5.26", { mode: 0o755 });
        currentBinVersion = "1.5.26";
        return { stdout: "Updated to 1.5.26", stderr: "", exitCode: 0 };
      }
      if (args[0] === "acp" && args[1] === "--help") return { stdout: "Usage: agy-bin acp", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };

    const res = await upgradeManagedAgent("agy", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "1.5.26",
    });

    expect(res.ok).toBe(true);
    expect(res.toVersion).toBe("1.5.26");
    expect(calls.some((c) => c.args.includes("--target"))).toBe(false);
    expect(calls.some((c) => c.cmd === agyBinPath && c.args.length === 1 && c.args[0] === "update")).toBe(true);
    expect(fs.readFileSync(wrapperPath, "utf8")).toBe(wrapperBody);
  });

  it("Hermes update --check parsing handles Up to date and never grabs Python/OpenAI SDK dependency versions", () => {
    const upToDateOutput = [
      "✓ Up to date with the latest release (stable v1.0.0, abc123)",
      "Environment:",
      "  Python: 3.14.9",
      "  OpenAI SDK: 2.54.0",
    ].join("\n");
    expect(extractLatestVersionFromCheck(upToDateOutput, "1.0.0")).toBe("1.0.0");

    const plainUpToDate = "✓ Up to date!\nPython: 3.14.9\nOpenAI SDK: 2.54.0\n";
    expect(extractLatestVersionFromCheck(plainUpToDate, "1.0.0")).toBe("1.0.0");

    const newReleaseOutput = "New release (stable v1.2.0) available\nPython: 3.14.9\nOpenAI SDK: 2.54.0\n";
    expect(extractLatestVersionFromCheck(newReleaseOutput, "1.0.0")).toBe("1.2.0");

    const noiseOnlyOutput = "Hermes environment check\nPython: 3.14.9\nOpenAI SDK: 2.54.0\n";
    expect(extractLatestVersionFromCheck(noiseOnlyOutput, "1.0.0")).toBeNull();
  });

  it("detects claude/codex standalone symlinks, runs official `update`, and preserves symlink on rollback", async () => {
    const sb = makeSandbox();
    const claudeOldTarget = path.join(sb.homeDir, ".local", "share", "claude", "versions", "2.1.322");
    const claudeNewTarget = path.join(sb.homeDir, ".local", "share", "claude", "versions", "2.1.335");
    writeExecFile(claudeOldTarget, "claude-2.1.322");
    writeExecFile(claudeNewTarget, "claude-2.1.335");
    const claudeLink = path.join(sb.localBin, "claude");
    fs.symlinkSync(claudeOldTarget, claudeLink);

    const codexOldTarget = path.join(sb.homeDir, ".codex", "packages", "standalone", "0.164.0", "codex");
    const codexBrokenTarget = path.join(sb.homeDir, ".codex", "packages", "standalone", "0.172.0", "codex");
    writeExecFile(codexOldTarget, "codex-0.164.0");
    writeExecFile(codexBrokenTarget, "codex-broken");
    const codexLink = path.join(sb.localBin, "codex");
    fs.symlinkSync(codexOldTarget, codexLink);

    const npmCalls: string[] = [];
    const execImpl: ExecImpl = async (cmd, args) => {
      const base = path.basename(cmd);
      if (base === "npm") {
        npmCalls.push(args.join(" "));
        return { stdout: "", stderr: "should not run npm", exitCode: 1 };
      }
      if (base === "claude" && args[0] === "--version") {
        const target = fs.readlinkSync(claudeLink);
        return { stdout: target.includes("2.1.335") ? "2.1.335 (Claude Code)\n" : "2.1.322 (Claude Code)\n", stderr: "", exitCode: 0 };
      }
      if (base === "claude" && args[0] === "update") {
        fs.unlinkSync(claudeLink);
        fs.symlinkSync(claudeNewTarget, claudeLink);
        return { stdout: "updated claude", stderr: "", exitCode: 0 };
      }
      if (base === "codex" && args[0] === "--version") {
        const target = fs.lstatSync(codexLink).isSymbolicLink() ? fs.readlinkSync(codexLink) : "regular-file";
        if (target.includes("0.172.0")) return { stdout: "", stderr: "segfault", exitCode: 139 };
        return { stdout: "codex-cli 0.164.0\n", stderr: "", exitCode: 0 };
      }
      if (base === "codex" && args[0] === "update") {
        fs.unlinkSync(codexLink);
        fs.symlinkSync(codexBrokenTarget, codexLink);
        return { stdout: "installed 0.172.0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 1 };
    };

    const claudeRes = await upgradeManagedAgent("claude", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "2.1.335",
    });
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.toVersion).toBe("2.1.335");
    expect(fs.lstatSync(claudeLink).isSymbolicLink()).toBe(true);

    const codexRes = await upgradeManagedAgent("codex", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "0.172.0",
    });
    expect(codexRes.ok).toBe(false);
    expect(codexRes.rolledBack).toBe(true);
    expect(codexRes.smokeOk).toBe(false);
    // Symlink MUST remain a symlink pointing to the original standalone version, never overwritten by a regular file
    expect(fs.lstatSync(codexLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(codexLink)).toBe(codexOldTarget);
    expect(npmCalls).toEqual([]);
  });

  it("marks Lenny vendor wrappers for pi/codex-acp/pi-acp and skips npm install -g during auto-upgrade", async () => {
    const sb = makeSandbox();
    const piPkgDir = path.join(sb.lennyDir, "vendor/pi/1.5.0/node_modules/@earendil-works/pi-coding-agent");
    fs.mkdirSync(path.join(piPkgDir, "dist/bundle"), { recursive: true });
    fs.writeFileSync(path.join(piPkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.0" }));
    fs.writeFileSync(path.join(piPkgDir, "dist/bundle/cli.js"), "console.log('1.5.0');\n");
    writeExecFile(
      path.join(sb.localBin, "pi"),
      `#!/bin/sh\nexec node "${path.join(piPkgDir, "dist/bundle/cli.js")}" "$@"\n`,
    );

    const codexAcpPkgDir = path.join(sb.lennyDir, "vendor/codex-acp/2.6.0/node_modules/@agentclientprotocol/codex-acp");
    fs.mkdirSync(path.join(codexAcpPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(codexAcpPkgDir, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "2.6.0" }));
    fs.writeFileSync(path.join(codexAcpPkgDir, "dist/index.js"), "console.log('2.6.0');\n");
    writeExecFile(
      path.join(sb.lennyBin, "codex-acp"),
      `#!/bin/sh\nexec node "${path.join(codexAcpPkgDir, "dist/index.js")}" "$@"\n`,
    );

    const piAcpPkgDir = path.join(sb.lennyDir, "vendor/pi-acp/0.0.34/node_modules/pi-acp");
    fs.mkdirSync(path.join(piAcpPkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(piAcpPkgDir, "package.json"), JSON.stringify({ name: "pi-acp", version: "0.0.34" }));
    fs.writeFileSync(path.join(piAcpPkgDir, "dist/lenny-poracode.mjs"), "console.log('0.0.34');\n");
    writeExecFile(
      path.join(sb.lennyBin, "lenny-pi-acp"),
      `#!/bin/sh\nexec node "${path.join(piAcpPkgDir, "dist/lenny-poracode.mjs")}" "$@"\n`,
    );

    const execCalls: string[] = [];
    const execImpl: ExecImpl = async (cmd, args) => {
      execCalls.push(`${path.basename(cmd)} ${args.join(" ")}`);
      if (path.basename(cmd) === "pi" && args[0] === "--version") return { stdout: "1.5.0\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 1 };
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("%40earendil-works%2Fpi-coding-agent")) return new Response(JSON.stringify({ version: "1.6.0" }), { status: 200 });
      if (url.includes("%40agentclientprotocol%2Fcodex-acp")) return new Response(JSON.stringify({ version: "2.7.0" }), { status: 200 });
      if (url.includes("/pi-acp/latest")) return new Response(JSON.stringify({ version: "0.0.35" }), { status: 200 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const checked = await checkAllManagedAgents({
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      agentIds: ["pi", "codex-acp", "pi-acp"],
      execImpl,
      fetchImpl,
    });
    for (const id of ["pi", "codex-acp", "pi-acp"] as const) {
      const row = checked.find((i) => i.id === id);
      expect(row?.updateAvailable).toBe(true);
      expect(row?.wrapperSafeNote).toBe(LENNY_VENDOR_SAFE_NOTE);
    }

    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" }, execImpl, fetchImpl },
      getActivityState: () => ({ activeThreads: 0, activeJobs: 0, reasons: [] }),
    });
    updater.setPolicy({ autoUpgradeEnabled: true });

    const autoRes = await updater.runIdleAutoUpgrade();
    expect(autoRes.ran).toBe(true);
    expect(autoRes.upgraded).toEqual([]);
    for (const id of ["pi", "codex-acp", "pi-acp"]) {
      expect(autoRes.skipped.find((s) => s.agentId === id)?.reason).toBe(LENNY_VENDOR_SAFE_NOTE);
    }
    expect(execCalls.some((c) => c.startsWith("npm "))).toBe(false);
  });

  it("gatewayDomain blocks idle auto-upgrade when a thread is in waiting_approval state", async () => {
    const sb = makeSandbox();
    const bus = new EventBus(() => {});
    const settings = new SettingsManager(sb.dataDir);
    const commands = new ModuleRegistry();
    const catalog = new Map();
    const machine = { machineId: "test-wsl", displayName: "Test WSL", hostname: "test", osKind: "wsl" as const };
    const fakeDb = {
      threads: () => [
        {
          threadId: "t-wait",
          projectId: "p-1",
          entryId: "claude",
          title: "Waiting approval",
          archived: false,
          status: "waiting_approval",
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
      ],
    } as unknown as IndexDb;

    const gw = createGatewayDomain({
      db: fakeDb,
      dir: sb.dataDir,
      machine,
      bus,
      settings,
      commands,
      options: {
        entries: [],
        gatewayService: {
          getQuotas: async () => ({ sources: [], updatedAt: new Date().toISOString() }) as never,
          getRouting: async () => ({ revision: "1", mcpConnections: [] }) as never,
          setRoutingStrategy: async () => ({}) as never,
          setAccountOrder: async () => ({}) as never,
          updateModels: async () => ({}) as never,
        },
      },
      getCatalog: () => catalog,
      setCatalog: () => {},
      entry: () => undefined as never,
      descriptors: () => [],
      getEngine: () => ({ busy: () => false }) as unknown as AcpEngine,
      getTerminals: () => ({}) as TerminalManager,
      getDeleting: () => new Set(),
      getJobs: () => ({ list: () => [], registerPeriodic: () => {} }) as unknown as JobQueue,
      getRenewals: () => undefined,
      getMemoryOptional: () => null,
      getUsageSummary: async () => ({}) as never,
      usageRange: {} as never,
      notify: () => {},
      isClosing: () => false,
    });

    try {
      gw.agentUpdater.setPolicy({ autoUpgradeEnabled: true });
      const status = await gw.agentUpdater.getStatus();
      expect(status.busy).toBe(true);
      expect(status.activeReason).toContain("等待审批");

      const autoRes = await gw.agentUpdater.runIdleAutoUpgrade();
      expect(autoRes.ran).toBe(false);
      expect(autoRes.reason).toContain("等待审批");
    } finally {
      gw.dispose();
    }
  });

  it("re-checks activity state and policy before each agent install and aborts remaining upgrades when user starts a session", async () => {
    const sb = makeSandbox();
    let activeThreads = 0;
    const upgradeCalls: ManagedAgentId[] = [];

    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" } },
      getActivityState: () => ({
        activeThreads,
        activeJobs: 0,
        reasons: activeThreads > 0 ? ["用户刚启动了新活跃对话"] : [],
      }),
      checkAllImpl: async ({ lockedIds }) =>
        MANAGED_AGENT_METADATA.map((m) => ({
          id: m.id,
          family: m.family,
          name: m.name,
          kind: m.kind,
          installed: m.id === "codex" || m.id === "claude" || m.id === "opencode",
          currentVersion: "1.0.0",
          latestVersion: "2.0.0",
          updateAvailable: m.id === "codex" || m.id === "claude" || m.id === "opencode",
          locked: lockedIds?.has(m.id) ?? false,
          checkedAt: "2026-12-09T00:00:00.000Z",
        })),
      upgradeOneImpl: async (id) => {
        upgradeCalls.push(id);
        // Simulate a new active conversation starting while the 1st agent (codex) is upgrading
        activeThreads = 1;
        return {
          agentId: id,
          fromVersion: "1.0.0",
          toVersion: "2.0.0",
          ok: true,
          rolledBack: false,
          smokeOk: true,
          summary: "ok",
        };
      },
    });

    updater.setPolicy({ autoUpgradeEnabled: true });
    const res = await updater.runIdleAutoUpgrade();

    expect(res.ran).toBe(true);
    expect(upgradeCalls).toEqual(["codex"]);
    expect(res.upgraded.map((u) => u.agentId)).toEqual(["codex"]);
    expect(res.skipped.find((s) => s.agentId === "claude")?.reason).toContain("活跃对话");
    expect(res.skipped.find((s) => s.agentId === "opencode")?.reason).toContain("活跃对话");
  });

  it("restores standalone symlink target file content and mode when an installer corrupts the target in-place", async () => {
    const sb = makeSandbox();
    const codexTarget = path.join(sb.homeDir, ".codex", "packages", "standalone", "0.164.0", "codex");
    fs.mkdirSync(path.dirname(codexTarget), { recursive: true });
    fs.writeFileSync(codexTarget, "codex-0.164.0-valid", { mode: 0o750 });
    fs.chmodSync(codexTarget, 0o750);

    const codexLink = path.join(sb.localBin, "codex");
    fs.symlinkSync(codexTarget, codexLink);

    const execImpl: ExecImpl = async (_cmd, args) => {
      if (args[0] === "--version") {
        const content = fs.readFileSync(codexTarget, "utf8");
        if (content !== "codex-0.164.0-valid") {
          return { stdout: "", stderr: "corrupted binary", exitCode: 1 };
        }
        return { stdout: "codex-cli 0.164.0\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "update") {
        // Standalone installer overwrites symlink target file in-place with broken bytes & mode
        fs.writeFileSync(codexTarget, "CORRUPTED-IN-PLACE", { mode: 0o644 });
        fs.chmodSync(codexTarget, 0o644);
        return { stdout: "updated in place", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 1 };
    };

    const res = await upgradeManagedAgent("codex", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "0.172.0",
    });

    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(res.smokeOk).toBe(false);
    expect(fs.lstatSync(codexLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(codexLink)).toBe(codexTarget);
    expect(fs.readFileSync(codexTarget, "utf8")).toBe("codex-0.164.0-valid");
    expect(fs.statSync(codexTarget).mode & 0o777).toBe(0o750);
  });

  it("returns rolledBack: false with explicit reason when AGY wrapper restoration fails", async () => {
    const sb = makeSandbox();
    const wrapperPath = path.join(sb.localBin, "agy");
    const agyBinPath = path.join(sb.localBin, "agy-bin");
    const wrapperBody = `#!/bin/sh\n${AGY_WRAPPER_FINGERPRINT}: selector\nexec "${agyBinPath}" "$@"\n`;
    fs.writeFileSync(wrapperPath, wrapperBody, { mode: 0o750 });
    fs.chmodSync(wrapperPath, 0o750);
    writeExecFile(agyBinPath, "OLD-AGY-BIN-1.5.25");

    const execImpl: ExecImpl = async (_cmd, args) => {
      if (args[0] === "--version") return { stdout: "1.5.25\n", stderr: "", exitCode: 0 };
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };

    const res = await upgradeManagedAgent("agy", {
      homeDir: sb.homeDir,
      lennyDir: sb.lennyDir,
      env: { PATH: "" },
      execImpl,
      targetVersion: "1.5.30",
      agyUpgradeImpl: async ({ binaryPath, wrapperPath: wPath }) => {
        fs.writeFileSync(binaryPath, "CORRUPTED-NEW-BIN", { mode: 0o755 });
        // Replace wrapper file with a directory so writeFileSync restoration fails with EISDIR
        fs.unlinkSync(wPath);
        fs.mkdirSync(wPath);
      },
    });

    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(false);
    expect(res.smokeOk).toBe(false);
    expect(res.summary).toContain("回退恢复失败");
    // Binary itself was restored even though wrapper restoration failed
    expect(fs.readFileSync(agyBinPath, "utf8")).toBe("OLD-AGY-BIN-1.5.25");
  });

  it("#02 passes upgraded agentIds to onUpdated so gatewayDomain clears catalog-cache.json", async () => {
    const sb = makeSandbox();
    const updatedBatches: Array<string[] | undefined> = [];
    const updater = new AgentAutoUpdater({
      dataDir: sb.dataDir,
      catalogDeps: { homeDir: sb.homeDir, lennyDir: sb.lennyDir, env: { PATH: "" } },
      getActivityState: () => ({ activeThreads: 0, activeJobs: 0, reasons: [] }),
      checkAllImpl: async () =>
        MANAGED_AGENT_METADATA.map((m) => ({
          id: m.id,
          family: m.family,
          name: m.name,
          kind: m.kind,
          installed: m.id === "codex",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
          updateAvailable: m.id === "codex",
          locked: false,
          checkedAt: "2026-12-12T00:00:00.000Z",
        })),
      upgradeOneImpl: async (id) => ({
        agentId: id,
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
        ok: true,
        rolledBack: false,
        smokeOk: true,
        summary: "ok",
      }),
      onUpdated: (ids) => {
        updatedBatches.push(ids ? [...ids] : undefined);
      },
    });

    const res = await updater.upgradeNow({ agentId: "codex" });
    expect(res.upgraded.every((u) => u.ok)).toBe(true);
    expect(updatedBatches).toEqual([["codex"]]);
  });
});
