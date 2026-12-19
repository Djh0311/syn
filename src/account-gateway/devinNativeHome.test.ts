import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addTombstone } from "../adapters/legacy-magpie/tombstones";
import { updateSelector } from "../infra/gateway/selector";
import { lennyModels } from "../kernel/acpEntries";
import { entryModelId } from "../kernel/claudeAdapter";
import { findNormalizedEffortOption } from "../kernel/agent/configOptions";
import { parseDevinAuthStatusOutput, withDevinInProcessArgs } from "../kernel/agent/devinAuth";
import { devinRouteAttribution } from "../kernel/agent/turnRunner";
import { IndexDb } from "../kernel/db";
import { EventBus } from "../kernel/eventBus";
import { TranscriptStore } from "../kernel/transcriptStore";
import { AcpEngine } from "../kernel/acpEngine";
import { AccountVault } from "./accountVault";
import { projectExecutableCatalog } from "./capabilityCatalog";
import { prepareManagedDevinHome, removeManagedDevinHome } from "./devinNativeHome";
import { candidateSlotKey } from "./router";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Lenny SWE removal + Devin native home & account switching", () => {
  it("excludes SWE models from Lenny catalog while keeping non-SWE Devin and other source offers", () => {
    const nowMs = Date.parse("2026-12-08T12:00:00Z");
    const expiresAt = "2026-12-09T12:00:00Z";
    const projected = projectExecutableCatalog({
      nowMs,
      eligibleSlotKeys: new Set([candidateSlotKey("devin", "acc1"), candidateSlotKey("cursor", "acc2")]),
      snapshot: {
        schemaVersion: 1,
        snapshotVersion: "v-test-1",
        generatedAt: "2026-12-08T12:00:00Z",
        offers: [
          {
            source: "devin",
            accountKey: "acc1",
            modelId: "swe-2-1",
            displayId: "swe-2-1",
            displayName: "SWE-2.1",
            vendor: "Cognition",
            routeAliases: [],
            inputModalities: null,
            serviceTiers: null,
            contextLength: null,
            maxOutputTokens: null,
            efforts: [],
            entitlement: "allowed",
            evidence: { kind: "account_probe", observedAt: "2026-12-08T12:00:00Z", expiresAt },
          },
          {
            source: "devin",
            accountKey: "acc1",
            modelId: "swe-2-lightning",
            displayId: "lenny/swe-2-lightning",
            displayName: "SWE-2 (lightning)",
            vendor: "Cognition",
            routeAliases: [],
            inputModalities: null,
            serviceTiers: null,
            contextLength: null,
            maxOutputTokens: null,
            efforts: [],
            entitlement: "allowed",
            evidence: { kind: "account_probe", observedAt: "2026-12-08T12:00:00Z", expiresAt },
          },
          {
            source: "devin",
            accountKey: "acc1",
            modelId: "claude-opus-5-5",
            displayId: "claude-opus-5-5",
            displayName: "Claude Opus 5.5",
            vendor: "Anthropic",
            routeAliases: [],
            inputModalities: null,
            serviceTiers: null,
            contextLength: null,
            maxOutputTokens: null,
            efforts: [],
            entitlement: "allowed",
            evidence: { kind: "account_probe", observedAt: "2026-12-08T12:00:00Z", expiresAt },
          },
          {
            source: "cursor",
            accountKey: "acc2",
            modelId: "gpt-6-2-sol",
            displayId: "gpt-6-2-sol",
            displayName: "GPT-6.2 Sol",
            vendor: "OpenAI",
            routeAliases: [],
            inputModalities: null,
            serviceTiers: null,
            contextLength: null,
            maxOutputTokens: null,
            efforts: [],
            entitlement: "allowed",
            evidence: { kind: "account_probe", observedAt: "2026-12-08T12:00:00Z", expiresAt },
          },
        ],
      },
    });
    const ids = projected.map((p) => p.descriptor.modelId);
    expect(ids).toEqual(["lenny/claude-opus-5-5", "lenny/gpt-6-2-sol"]);

    const legacy = lennyModels(
      [
        { id: "lenny/swe-2-1", key: "swe-2-1", name: "SWE-2.1", vendor: "Cognition", enabledSources: ["devin"] },
        { id: "lenny/swe-2", key: "swe-2", name: "SWE-2", vendor: "Cognition", enabledSources: ["devin"] },
        { id: "lenny/claude-opus-5-5", key: "claude-opus-5-5", name: "Claude Opus 5.5", vendor: "Anthropic", enabledSources: ["devin"] },
      ],
      [],
    );
    expect(legacy.map((m) => m.modelId)).toEqual(["lenny/claude-opus-5-5"]);
  });

  it("aligns lenny wire modelId across lenny-pi-acp (lenny/) and legacy lenny-acp (lenny:model/)", () => {
    const lennyEntry = {
      id: "lenny",
      label: "lenny",
      command: "lenny-acp",
      installed: true,
      models: [],
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    };
    // Modern lenny-pi-acp preserves exact lenny/ ID including context suffix
    expect(
      entryModelId(lennyEntry, "lenny/gemini-4-hydrogen@300k", ["lenny/gemini-4-hydrogen@300k", "lenny/claude-opus-5-5"]),
    ).toBe("lenny/gemini-4-hydrogen@300k");
    // Legacy lenny-acp maps lenny/<key> -> lenny:model/<key>
    expect(
      entryModelId(lennyEntry, "lenny/claude-opus-5-5", ["lenny:model/claude-opus-5-5", "lenny:model/gemini-4-hydrogen"]),
    ).toBe("lenny:model/claude-opus-5-5");
    // Legacy lenny-acp maps @300k/@1m suffix back to base lenny:model/<key> when only base is cataloged
    expect(
      entryModelId(lennyEntry, "lenny/gemini-4-hydrogen@300k", ["lenny:model/gemini-4-hydrogen"]),
    ).toBe("lenny:model/gemini-4-hydrogen");
  });

  it("prepares isolated Devin home from Vault and legacy Magpie plugin-auth without leaking secrets", () => {
    const dir = makeTmp("syn-devin-home-");
    const dataDir = path.join(dir, "data");
    const configHome = path.join(dir, "magpie");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(configHome, { recursive: true });
    const vault = new AccountVault({ dataDir, stateDir: path.join(dataDir, "account-gateway") });
    vault.upsert(
      { provider: "devin", accountId: "vault-devin@example.test" },
      {
        type: "api",
        key: "ws_secret_vault_key_123",
        accountId: "vault-devin@example.test",
        metadata: { email: "vault-devin@example.test" },
      },
    );

    const fromVault = prepareManagedDevinHome({
      dataDir,
      configHome,
      vault,
      accountId: "vault-devin@example.test",
    });
    expect(JSON.stringify(fromVault)).not.toContain("ws_secret_vault_key_123");
    const vaultCred = fs.readFileSync(path.join(fromVault.xdgDataHome, "devin", "credentials.toml"), "utf8");
    expect(vaultCred).toContain('windsurf_api_key = "ws_secret_vault_key_123"');
    expect(vaultCred).toContain('api_server_url = "https://server.codeium.com"');

    // Legacy Magpie plugin-auth fallback with "email · server"
    fs.writeFileSync(
      path.join(configHome, "plugin-auth.json"),
      JSON.stringify({
        "devin#slot1": {
          type: "api",
          key: "ws_secret_magpie_key_456",
          metadata: { email: "magpie-devin@example.test", server: "TeamA" },
        },
      }),
    );
    const fromMagpie = prepareManagedDevinHome({
      dataDir,
      configHome,
      vault,
      accountId: "magpie-devin@example.test",
    });
    expect(fromMagpie.accountId).toBe("magpie-devin@example.test · TeamA");
    expect(JSON.stringify(fromMagpie)).not.toContain("ws_secret_magpie_key_456");
    const magpieCred = fs.readFileSync(path.join(fromMagpie.xdgDataHome, "devin", "credentials.toml"), "utf8");
    expect(magpieCred).toContain('windsurf_api_key = "ws_secret_magpie_key_456"');

    // Removed account in selector must be refused
    updateSelector(dataDir, (state) => {
      state.excluded = { ...state.excluded, devin: ["vault-devin@example.test"] };
    });
    expect(() =>
      prepareManagedDevinHome({
        dataDir,
        configHome,
        vault,
        accountId: "vault-devin@example.test",
      }),
    ).toThrow(/移出号池|已删除/);

    // Tombstoned Magpie Devin account must be refused even when not in selector.excluded
    addTombstone({ dataDir }, "devin", "magpie-devin@example.test · TeamA");
    expect(() =>
      prepareManagedDevinHome({
        dataDir,
        configHome,
        vault,
        accountId: "magpie-devin@example.test · TeamA",
      }),
    ).toThrow(/已删除|移出号池/);
    removeManagedDevinHome(dataDir, "magpie-devin@example.test · TeamA");
    expect(fs.existsSync(fromMagpie.xdgDataHome)).toBe(false);
  });

  it("enforces cross-org Devin isolation, rejects ambiguous bare emails, and enforces in-process args + effort option matching", () => {
    const dir = makeTmp("syn-devin-orgs-");
    const dataDir = path.join(dir, "data");
    const configHome = path.join(dir, "magpie");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(configHome, { recursive: true });
    const vault = new AccountVault({ dataDir, stateDir: path.join(dataDir, "account-gateway") });
    fs.writeFileSync(
      path.join(configHome, "plugin-auth.json"),
      JSON.stringify({
        "devin#orgA": {
          type: "api",
          key: "ws_orgA_key",
          metadata: { email: "shared@example.test", server: "OrgA" },
        },
        "devin#orgB": {
          type: "api",
          key: "ws_orgB_key",
          metadata: { email: "shared@example.test", server: "OrgB" },
        },
      }),
    );

    const orgB = prepareManagedDevinHome({
      dataDir,
      configHome,
      vault,
      accountId: "shared@example.test · OrgB",
    });
    expect(orgB.accountId).toBe("shared@example.test · OrgB");
    expect(fs.readFileSync(path.join(orgB.xdgDataHome, "devin", "credentials.toml"), "utf8")).toContain("ws_orgB_key");

    // Ambiguous bare email with two active orgs must be rejected
    expect(() =>
      prepareManagedDevinHome({ dataDir, configHome, vault, accountId: "shared@example.test" }),
    ).toThrow(/多个 Devin 组织槽位/);

    // Tombstoned OrgB must fail 409, never fall back to OrgA
    addTombstone({ dataDir }, "devin", "shared@example.test · OrgB");
    expect(() =>
      prepareManagedDevinHome({ dataDir, configHome, vault, accountId: "shared@example.test · OrgB" }),
    ).toThrow(/已删除|移出号池/);

    // withDevinInProcessArgs overrides any existing --process-model
    expect(withDevinInProcessArgs(["acp", "--process-model=daemon"])).toEqual(["acp", "--process-model", "in-process"]);
    expect(withDevinInProcessArgs(["acp", "--process-model", "daemon"])).toEqual(["acp", "--process-model", "in-process"]);

    // findNormalizedEffortOption supports id: "effort" and category: "reasoning_effort"
    expect(
      findNormalizedEffortOption([
        {
          id: "effort",
          type: "select",
          name: "Effort",
          category: "reasoning_effort",
          interactive: true,
          currentValue: "high",
          options: [{ value: "high", name: "High" }],
        },
      ])?.id,
    ).toBe("effort");
  });

  it("parses devin auth status, formats in-process args, and preserves real Devin email in attribution", () => {
    const parsed = parseDevinAuthStatusOutput(
      "Logged in (via Devin).\n\nUser:\n  Email:             devin-user1@example.test\n\nAccount:\n  Tier:              Devin Max\n",
    );
    expect(parsed).toEqual({ loggedIn: true, email: "devin-user1@example.test", tier: "Devin Max" });
    expect(withDevinInProcessArgs(["acp"])).toEqual(["acp", "--process-model", "in-process"]);
    expect(withDevinInProcessArgs(["acp", "--process-model", "in-process"])).toEqual(["acp", "--process-model", "in-process"]);

    expect(devinRouteAttribution(undefined, undefined, "devin-user1@example.test")).toMatchObject({
      source: "devin",
      account: "devin-user1@example.test",
      alias: null,
      accessMode: "official-cli",
    });
    expect(devinRouteAttribution(undefined, undefined, undefined)).toMatchObject({
      source: "devin",
      account: "Devin CLI",
      alias: "Devin（官方 CLI）",
      accessMode: "official-cli",
    });
  });

  it("supports manual Devin account switching and clears stale runtime configOptions", async () => {
    const dir = makeTmp("syn-devin-switch-");
    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    const bus = new EventBus(() => {});
    const engine = new AcpEngine(
      db,
      store,
      bus,
      dir,
      [],
      () => ({
        id: "devin",
        label: "Devin（官方 CLI）",
        command: "devin",
        args: ["acp"],
        installed: true,
        isolated: true,
        automationAllowed: false,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [],
      }),
      () => {},
    );
    try {
      const proj = db.createProject("m1", "p", dir);
      const thread = db.createThread(proj.projectId, "devin", "Devin test", "swe-2-high");
      db.update(thread.threadId, { acpSessionId: "old-devin-sid" });
      engine.meta.runtime(thread.threadId, {
        configOptions: [
          {
            id: "thought_level",
            type: "select",
            name: "Thought Level",
            category: "thought_level",
            interactive: true,
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
        ],
      });

      const res = await engine.switchThreadAccount(thread.threadId, "devin-user2@example.test", [
        {
          id: "devin",
          accounts: [
            { id: "devin-user2@example.test · TeamA" },
            { id: "devin-user1@example.test · TeamA" },
          ],
        },
      ]);
      expect(res.mode).toBe("clean_session_bootstrap");
      expect(res.account).toBe("devin-user2@example.test · TeamA");
      expect(res.thread.acpSessionId).toBeNull();
      expect(res.thread.lastRouteAttribution?.account).toBe("devin-user2@example.test · TeamA");
      expect(engine.meta.read().threads[thread.threadId]?.runtime?.configOptions).toBeUndefined();
      expect(engine.meta.getAccountOverride(thread.threadId)?.provider).toBe("devin");
    } finally {
      await engine.dispose();
    }
  });
});
