import fs from "node:fs";
import { createHash } from "node:crypto";
import { assertAdapterWriter, cliAdapterStatus, writeCliAdapter } from "../src/kernel/agent/cliAdapterLoader";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  deleteApiKeyProvider,
  getApiKeyProvider,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpVault } from "../src/account-gateway/mcpVault";
import { readGlobalRulesSource } from "../src/infra/config/globalRulesDistribute";
import {
  UnifiedConfigError,
  commitUnifiedConfig,
  isUnifiedConfigInitialized,
  listUnifiedConfigRevisions,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
  readUnifiedConfigRevision,
  rollbackUnifiedConfig,
  updateUnifiedConfigLocal,
} from "../src/infra/config/unifiedConfigStore";
import { applyMcpVaultSyncBundle } from "../src/infra/gateway/credentialBundleOwner";
import {
  mutateMcpOverrides,
  mutateMcpRemoteSyncRecord,
  readMcpOverrides,
  recordExplicitMcpServiceDeletion,
} from "../src/infra/gateway/mcpRemoteSyncStore";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { entries, resolveLocalCliPathOverride } from "../src/kernel/acpEntries";
import { getBackupStatus, runIncrementalBackup } from "../src/kernel/backup";
import {
  deliverCredentialSyncEnvelopeViaOwner,
  exportCredentialSyncEnvelope,
  mergeCredentialSyncEnvelope,
  recordDeletedApiKeyProviderTombstone,
  recordExplicitMcpSecretDeletion,
} from "../src/kernel/credentialSync";
import {
  PRIMARY_WRITER_OFFLINE_MESSAGE,
  createDefaultUnifiedConfigDomains,
  type UnifiedConfigDomains,
} from "../src/shared/contracts/unifiedConfig";
import { fixture } from "./kernelFixture";

const tempDirs: string[] = [];

function makeTempDir(prefix = "syn-w3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildRev1Domains(): UnifiedConfigDomains {
  return {
    "entries-and-connections": {
      entries: {
        claude: {
          id: "claude",
          enabled: true,
          transport: "cli",
          label: "Claude Code",
          credentialRefId: "ref-claude-api",
        },
      },
      mcpConnections: {
        notion: {
          id: "notion",
          enabled: true,
          transport: "http",
          url: "https://mcp.notion.example.test/mcp",
          description: "Notion workspace MCP",
          credentialRefId: "ref-notion-oauth",
        },
      },
      credentialRefs: {
        // [旧预期：serviceId: "anthropic" 与 entries.claude 键名不一致 → 新预期：serviceId: "claude" 严格绑定 entryId → 依据：R1 B-03]
        "ref-claude-api": {
          refId: "ref-claude-api",
          serviceId: "claude",
          secretScope: "api-key-provider:claude",
          allowedOrigins: ["https://api.anthropic.com"],
          description: "Claude API key reference",
        },
        "ref-notion-oauth": {
          refId: "ref-notion-oauth",
          serviceId: "notion",
          secretScope: "mcp-vault:notion",
          allowedOrigins: ["https://mcp.notion.example.test", "stdio:notion-mcp"],
          description: "Notion OAuth credential reference",
        },
      },
    },
    "roles-and-preferences": {
      primaryWriterMachineId: "wsl-a",
      defaultEntryId: "claude",
      defaultModelId: "claude-sonnet-4",
      roles: {
        main: { entryId: "claude", modelId: "claude-sonnet-4", permissionMode: "auto" },
        subagent: { entryId: "codex", permissionMode: "ask" },
      },
      preferences: {
        language: "zh-CN",
        morningStaleDays: 3,
      },
    },
    permissions: {
      allowWrite: { notion: true, github: false },
      codeModeWriteExceptions: ["notion__create_page"],
      globalConfigWriteRoles: ["main"],
      rolePolicies: {
        schedule: { allowExternalWrite: false, allowSynLocalWrite: true },
        room: { allowExternalWrite: false, allowSynLocalWrite: false },
      },
      groups: [],
    },
    "runtime-and-automation": {
      projectTools: {
        "syn-v2": {
          docRelPath: "docs/TOOLS.md",
          roots: ["scripts", "tools"],
          include: ["*.mjs"],
          exclude: ["node_modules/**"],
        },
      },
      sharedFacts: [],
      automation: {
        missedRunWindowMinutes: 45,
        morningOrchestratorNode: "wsl-a",
        renewalSyncNode: "wsl-a",
      },
      backup: {
        retentionDays: 14,
      },
    },
  };
}

function expectUnifiedConfigError(fn: () => unknown, status: number, code: string): UnifiedConfigError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(UnifiedConfigError);
  const typed = caught as UnifiedConfigError;
  expect(typed.statusCode).toBe(status);
  expect(typed.code).toBe(code);
  return typed;
}

describe("Wave 3B: Unified Config Layer, Backup Whitelist, Multi-Kernel Single-Primary-Writer & Credential Sync Bug Fixes", () => {
  const prevSecretStore = process.env.SYN_SECRET_STORE;

  beforeEach(() => {
    process.env.SYN_SECRET_STORE = "file";
    clearProtectedKeyCacheForTests();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevSecretStore;
    clearProtectedKeyCacheForTests();
  });

  it("1. read-only queries on an uninitialized temp dataDir return clean defaults and create ZERO files, directories, or locks", () => {
    const dataDir = makeTempDir("syn-w3-ro-");

    expect(isUnifiedConfigInitialized(dataDir)).toBe(false);
    expect(readCommittedUnifiedConfig(dataDir)).toEqual({
      initialized: false,
      current: null,
      domains: createDefaultUnifiedConfigDomains(),
      globalRulesMd: "",
    });
    expect(readUnifiedConfigLocal(dataDir, "wsl-a")).toBeNull();
    expect(listUnifiedConfigRevisions(dataDir)).toEqual([]);
    expect(readUnifiedConfigRevision(dataDir, 1)).toBeNull();

    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it("2. performs 4-domain atomic commit, automatic snapshots, baseRev conflict rejection (409), and monotonic rollback to rev 3", () => {
    const dataDir = makeTempDir("syn-w3-commit-");
    const rev1Domains = buildRev1Domains();
    const rev1Rules = "# Global Rules v1\n- Prefer clean verification.\n";

    const commit1 = commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: 0,
        domains: rev1Domains,
        globalRulesMd: rev1Rules,
        summary: "Initial 4-domain commit",
      },
    });

    expect(isUnifiedConfigInitialized(dataDir)).toBe(true);
    expect(commit1.current.currentRev).toBe(1);
    expect(commit1.meta.rev).toBe(1);
    expect(commit1.meta.parentRev).toBe(0);
    expect(commit1.meta.globalRulesUpdated).toBe(true);
    expect(commit1.meta.changedDomains).toEqual([
      "entries-and-connections",
      "roles-and-preferences",
      "permissions",
      "runtime-and-automation",
    ]);
    expect(commit1.domains).toEqual(rev1Domains);
    expect(commit1.globalRulesMd).toBe(rev1Rules);

    const rev2Domains: UnifiedConfigDomains = {
      ...rev1Domains,
      permissions: {
        ...rev1Domains.permissions,
        allowWrite: { notion: false, github: true },
        codeModeWriteExceptions: ["linear__update_issue"],
      },
      "runtime-and-automation": {
        ...rev1Domains["runtime-and-automation"],
        projectTools: {
          "syn-v2": {
            docRelPath: "docs/TOOLS-V2.md",
            roots: ["scripts"],
          },
        },
        backup: { retentionDays: 30 },
      },
    };
    const rev2Rules = "# Global Rules v2\n- Updated rule text.\n";

    const commit2 = commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: 1,
        domains: {
          permissions: rev2Domains.permissions,
          "runtime-and-automation": rev2Domains["runtime-and-automation"],
        },
        globalRulesMd: rev2Rules,
        summary: "Rev 2 permissions & automation update",
      },
    });
    expect(commit2.current.currentRev).toBe(2);
    expect(commit2.meta.parentRev).toBe(1);
    expect(commit2.meta.changedDomains).toEqual(["permissions", "runtime-and-automation"]);

    // Stale baseRev=1 must fail with 409 REVISION_CONFLICT
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          callerRole: "main",
          input: {
            baseRev: 1,
            summary: "Stale commit",
          },
        }),
      409,
      "REVISION_CONFLICT",
    );

    // Monotonic rollback to rev 1 produces rev 3 while keeping rev 1 & rev 2 snapshots intact
    const rolled = rollbackUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: 2,
        targetRev: 1,
        summary: "Rollback to rev 1",
      },
    });

    expect(rolled.current.currentRev).toBe(3);
    expect(rolled.current.rollbackFromRev).toBe(1);
    expect(rolled.meta.rev).toBe(3);
    expect(rolled.meta.parentRev).toBe(2);
    expect(rolled.meta.rollbackFromRev).toBe(1);
    expect(rolled.domains).toEqual(rev1Domains);
    expect(rolled.globalRulesMd).toBe(rev1Rules);

    const committed = readCommittedUnifiedConfig(dataDir);
    expect(committed.current?.currentRev).toBe(3);
    expect(committed.current?.rollbackFromRev).toBe(1);
    expect(committed.domains).toEqual(rev1Domains);
    expect(committed.globalRulesMd).toBe(rev1Rules);
    // [旧预期：commit/rollback 同时镜像写入顶层 modules/config/global-rules.md → 新预期：已提交后唯一真相源为 revisions/<currentRev>/global-rules.md，不再冗余镜像顶层 global-rules.md → 依据：第 1 批纠偏重构 & Astra R2 P1-06（unifiedConfigStore.ts）]
    expect(fs.readFileSync(path.join(dataDir, "modules", "config", "revisions", "3", "global-rules.md"), "utf8")).toBe(rev1Rules);
    expect(fs.existsSync(path.join(dataDir, "modules", "config", "global-rules.md"))).toBe(false);

    expect(listUnifiedConfigRevisions(dataDir).map((m) => m.rev)).toEqual([3, 2, 1]);
    const snap1 = readUnifiedConfigRevision(dataDir, 1);
    const snap2 = readUnifiedConfigRevision(dataDir, 2);
    expect(snap1?.domains).toEqual(rev1Domains);
    expect(snap1?.globalRulesMd).toBe(rev1Rules);
    expect(snap2?.domains).toEqual(rev2Domains);
    expect(snap2?.globalRulesMd).toBe(rev2Rules);
  });

  it("3. real backup.ts integration includes unified config files & local/<machineId>.json while excluding runtime/unified-config*.lock", () => {
    const dataDir = makeTempDir("syn-w3-backup-src-");
    const destDir = makeTempDir("syn-w3-backup-dst-");

    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: {
        baseRev: 0,
        domains: buildRev1Domains(),
        globalRulesMd: "# Rules for backup test\n",
        summary: "Backup baseline",
      },
    });

    updateUnifiedConfigLocal(dataDir, "wsl-a", {
      cliPaths: { codex: "/usr/local/bin/codex" },
      localEndpoints: { gateway: "http://127.0.0.1:3460" },
      projectPaths: { "syn-v2": "/workspace/syn-v2" },
    });

    fs.mkdirSync(path.join(dataDir, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "runtime", "unified-config.lock"), "pid=99999\n");
    fs.writeFileSync(path.join(dataDir, "runtime", "unified-config-local-wsl-a.lock"), "pid=99999\n");

    const backupRes = runIncrementalBackup({ dataDir, destDir });
    expect(backupRes.copiedCount).toBeGreaterThanOrEqual(8);

    const manifest = JSON.parse(fs.readFileSync(path.join(destDir, "manifest.json"), "utf8")) as {
      files: Record<string, unknown>;
    };
    const backedKeys = Object.keys(manifest.files);

    // [旧预期：备份清单同时包含顶层 modules/config/global-rules.md → 新预期：已提交后不再镜像顶层 global-rules.md，备份清单包含唯一真相源 modules/config/revisions/1/global-rules.md → 依据：第 1 批纠偏重构 & Astra R2 P1-06（unifiedConfigStore.ts）]
    const expectedIncluded = [
      "modules/config/CURRENT.json",
      "modules/config/revisions/1/entries-and-connections.json",
      "modules/config/revisions/1/roles-and-preferences.json",
      "modules/config/revisions/1/permissions.json",
      "modules/config/revisions/1/runtime-and-automation.json",
      "modules/config/revisions/1/meta.json",
      "modules/config/revisions/1/global-rules.md",
      "modules/config/local/wsl-a.json",
    ];
    for (const key of expectedIncluded) {
      expect(backedKeys, `Expected backup manifest to include ${key}`).toContain(key);
      expect(fs.existsSync(path.join(destDir, key)), `Expected backup file on disk: ${key}`).toBe(true);
    }

    expect(backedKeys.some((k) => k.startsWith("runtime/") || k.endsWith(".lock"))).toBe(false);
    expect(fs.existsSync(path.join(destDir, "runtime", "unified-config.lock"))).toBe(false);
    expect(fs.existsSync(path.join(destDir, "runtime", "unified-config-local-wsl-a.lock"))).toBe(false);

    const status = getBackupStatus({ dataDir, backupDir: destDir, verify: true });
    expect(status.exists).toBe(true);
    expect(status.integrityOk).toBe(true);
  });

  it("4. enforces single-primary-writer offline (503) & non-primary direct write rejection (409 PRIMARY_WRITER_REQUIRED), while keeping local config editable", () => {
    const dataDir = makeTempDir("syn-w3-offline-");

    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, summary: "Rev 1 by primary" },
    });

    const commitOfflineErr = expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "mac-b",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: false,
          input: { baseRev: 1, summary: "Secondary offline commit" },
        }),
      503,
      "PRIMARY_WRITER_OFFLINE",
    );
    expect(commitOfflineErr.message).toBe(PRIMARY_WRITER_OFFLINE_MESSAGE);
    expect(commitOfflineErr.message).toBe("主写机离线，待主机在线后再改");

    const rollbackOfflineErr = expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "mac-b",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: false,
          input: { baseRev: 1, targetRev: 1 },
        }),
      503,
      "PRIMARY_WRITER_OFFLINE",
    );
    expect(rollbackOfflineErr.message).toBe("主写机离线，待主机在线后再改");

    // R1 B-01: direct store commit/rollback by secondary when primaryWriterOnline=true throws 409 PRIMARY_WRITER_REQUIRED
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "mac-b",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 1, summary: "Direct secondary write forbidden" },
        }),
      409,
      "PRIMARY_WRITER_REQUIRED",
    );
    expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "mac-b",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 1, targetRev: 1 },
        }),
      409,
      "PRIMARY_WRITER_REQUIRED",
    );

    // Same offline secondary machine succeeds with updateUnifiedConfigLocal
    // [旧预期：credentialBindings 键 "notion" 与 refId "local-notion" 不同 → 新预期：键名严格匹配 refId "local-notion" → 依据：R1 B-03]
    const localSaved = updateUnifiedConfigLocal(dataDir, "mac-b", {
      cliPaths: { claude: "/opt/homebrew/bin/claude", codex: "/opt/homebrew/bin/codex" },
      localEndpoints: { mcpHub: "http://127.0.0.1:3450/mcp/hub" },
      projectPaths: { "syn-v2": "/Users/dev/workspace/syn-v2" },
      credentialBindings: {
        "local-notion": {
          refId: "local-notion",
          serviceId: "notion",
          secretScope: "mcp-vault:notion",
          allowedOrigins: ["https://mcp.notion.example.test"],
        },
      },
    });
    expect(localSaved.machineId).toBe("mac-b");
    expect(localSaved.cliPaths.claude).toBe("/opt/homebrew/bin/claude");
    expect(localSaved.localEndpoints.mcpHub).toBe("http://127.0.0.1:3450/mcp/hub");
    expect(localSaved.projectPaths["syn-v2"]).toBe("/Users/dev/workspace/syn-v2");
    expect(localSaved.credentialBindings["local-notion"]?.serviceId).toBe("notion");
    expect(readUnifiedConfigLocal(dataDir, "mac-b")).toEqual(localSaved);

    // Passing shared domain keys into updateUnifiedConfigLocal fails with LOCAL_CONFIG_CONTAINS_SHARED_FIELD
    expectUnifiedConfigError(
      () =>
        updateUnifiedConfigLocal(dataDir, "mac-b", {
          cliPaths: { claude: "/opt/homebrew/bin/claude" },
          permissions: { allowWrite: { notion: true } },
        } as unknown as Parameters<typeof updateUnifiedConfigLocal>[2]),
      400,
      "LOCAL_CONFIG_CONTAINS_SHARED_FIELD",
    );
  });

  it("5. R1 B-03 security & strict CredentialRef guards: rejects plaintext secrets, URL credentials, mismatched keys/serviceIds/origins/stdio, local widening, and corrupt rollback snapshots", () => {
    const dataDir = makeTempDir("syn-w3-guards-");

    // Plaintext secret key & value patterns in shared commit & local update
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 0, apiKey: "abc" } as unknown as Parameters<typeof commitUnifiedConfig>[1]["input"],
        }),
      400,
      "PLAINTEXT_SECRET_FORBIDDEN",
    );
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 0, summary: "sk-1234567890abcdef1234" },
        }),
      400,
      "PLAINTEXT_SECRET_FORBIDDEN",
    );
    expectUnifiedConfigError(
      () => updateUnifiedConfigLocal(dataDir, "wsl-a", { notes: { apiKey: "abc" } }),
      400,
      "PLAINTEXT_SECRET_FORBIDDEN",
    );
    expectUnifiedConfigError(
      () => updateUnifiedConfigLocal(dataDir, "wsl-a", { notes: { tokenHint: "sk-1234567890abcdef1234" } }),
      400,
      "PLAINTEXT_SECRET_FORBIDDEN",
    );

    // R1 B-03 + R2 #7: URL with embedded user:pass@, ?api_key=, ?refresh_token=, ?client_secret= rejected as PLAINTEXT_SECRET_FORBIDDEN
    for (const badUrl of [
      "https://user:pass@mcp.notion.example.test/mcp",
      "https://mcp.notion.example.test/mcp?api_key=secret123",
      "https://mcp.notion.example.test/mcp?refresh_token=abc",
      "https://mcp.notion.example.test/mcp?client_secret=xyz",
    ]) {
      expectUnifiedConfigError(
        () =>
          commitUnifiedConfig(dataDir, {
            machineId: "wsl-a",
            primaryWriterMachineId: "wsl-a",
            primaryWriterOnline: true,
            input: {
              baseRev: 0,
              domains: {
                "entries-and-connections": {
                  entries: {},
                  mcpConnections: {
                    notion: {
                      id: "notion",
                      enabled: true,
                      transport: "http",
                      url: badUrl,
                    },
                  },
                  credentialRefs: {},
                },
              },
            },
          }),
        400,
        "PLAINTEXT_SECRET_FORBIDDEN",
      );
    }

    // R2 #7: entry.id !== entryKey and conn.id !== connKey rejected
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: { claude: { id: "different-entry-id", enabled: true } },
                mcpConnections: {},
                credentialRefs: {},
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: { notion: { id: "different-conn-id", enabled: true, transport: "http" } },
                credentialRefs: {},
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // Dangling credentialRefId
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {
                  notion: {
                    id: "notion",
                    enabled: true,
                    transport: "http",
                    url: "https://mcp.notion.example.test/mcp",
                    credentialRefId: "missing-ref-id",
                  },
                },
                credentialRefs: {},
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // Invalid allowedOrigins in shared & local
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {},
                credentialRefs: {
                  badref: {
                    refId: "badref",
                    serviceId: "notion",
                    secretScope: "mcp-vault:notion",
                    allowedOrigins: ["ftp://invalid.example.com"],
                  },
                },
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );
    expectUnifiedConfigError(
      () =>
        updateUnifiedConfigLocal(dataDir, "wsl-a", {
          credentialBindings: {
            bad: {
              refId: "bad",
              serviceId: "notion",
              secretScope: "mcp-vault:notion",
              allowedOrigins: ["not-a-valid-origin"],
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // R1 B-03: map key !== ref.refId
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {},
                credentialRefs: {
                  "wrong-key": {
                    refId: "actual-ref-id",
                    serviceId: "notion",
                    secretScope: "mcp-vault:notion",
                    allowedOrigins: ["https://mcp.notion.example.test"],
                  },
                },
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // R1 B-03: MCP connection referencing wrong serviceId
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {
                  notion: {
                    id: "notion",
                    enabled: true,
                    transport: "http",
                    url: "https://mcp.notion.example.test/mcp",
                    credentialRefId: "ref-linear",
                  },
                },
                credentialRefs: {
                  "ref-linear": {
                    refId: "ref-linear",
                    serviceId: "linear",
                    secretScope: "mcp-vault:linear",
                    allowedOrigins: ["https://mcp.notion.example.test"],
                  },
                },
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // R1 B-03: MCP connection URL origin mismatch against allowedOrigins
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {
                  notion: {
                    id: "notion",
                    enabled: true,
                    transport: "http",
                    url: "https://evil.other.example.test/mcp",
                    credentialRefId: "ref-notion",
                  },
                },
                credentialRefs: {
                  "ref-notion": {
                    refId: "ref-notion",
                    serviceId: "notion",
                    secretScope: "mcp-vault:notion",
                    allowedOrigins: ["https://mcp.notion.example.test"],
                  },
                },
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // R1 B-03: stdio transport missing `stdio:<id>` in allowedOrigins
    expectUnifiedConfigError(
      () =>
        commitUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: {
            baseRev: 0,
            domains: {
              "entries-and-connections": {
                entries: {},
                mcpConnections: {
                  "local-stdio": {
                    id: "local-stdio",
                    enabled: true,
                    transport: "stdio",
                    credentialRefId: "ref-stdio",
                  },
                },
                credentialRefs: {
                  "ref-stdio": {
                    refId: "ref-stdio",
                    serviceId: "local-stdio",
                    secretScope: "mcp-vault:local-stdio",
                    allowedOrigins: ["https://mcp.notion.example.test"],
                  },
                },
              },
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // Commit valid rev 1 & rev 2 so we can test local binding widening AND corrupt historical snapshot on rollback
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, domains: buildRev1Domains(), summary: "Valid rev 1" },
    });
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 1, summary: "Valid rev 2" },
    });

    // R1 B-03: local binding widening allowedOrigins beyond shared ref is rejected
    expectUnifiedConfigError(
      () =>
        updateUnifiedConfigLocal(dataDir, "wsl-a", {
          credentialBindings: {
            "ref-notion-oauth": {
              refId: "ref-notion-oauth",
              serviceId: "notion",
              secretScope: "mcp-vault:notion",
              allowedOrigins: ["https://mcp.notion.example.test", "https://attacker.example.test"],
            },
          },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );

    // R2 #7: secret pattern in rollbackUnifiedConfig summary rejected as PLAINTEXT_SECRET_FORBIDDEN
    expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 2, targetRev: 1, summary: "sk-1234567890abcdef1234" },
        }),
      400,
      "PLAINTEXT_SECRET_FORBIDDEN",
    );

    // R1 B-03: corrupt historical snapshot (tampered mismatched serviceId) rejected on rollback!
    const rev1EacPath = path.join(dataDir, "modules", "config", "revisions", "1", "entries-and-connections.json");
    const tampered = JSON.parse(fs.readFileSync(rev1EacPath, "utf8")) as UnifiedConfigDomains["entries-and-connections"];
    tampered.credentialRefs["ref-notion-oauth"]!.serviceId = "wrong-service";
    fs.writeFileSync(rev1EacPath, JSON.stringify(tampered, null, 2));

    expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 2, targetRev: 1 },
        }),
      400,
      "CREDENTIAL_REF_INVALID",
    );
  });

  it("6. real Kernel HTTP & Capability seam enforces role isolation, rejects mixed shared+localPatch (R1 B-05), and consumes local cliPaths via resolveLocalCliPathOverride + entries()", async () => {
    const authToken = "wave3-kernel-seam-token-1234";
    const fx = await fixture({ authToken });

    const req = async (
      pathname: string,
      opts: { method?: string; body?: unknown; role?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${authToken}`,
        accept: "application/json",
      };
      if (opts.role) headers["x-syn-caller-role"] = opts.role;
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`${fx.url}${pathname}`, {
        method: opts.method ?? "GET",
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    const initial = await req("/api/settings/unified-config", { role: "main" });
    expect(initial.status).toBe(200);
    expect(initial.json.initialized).toBe(false);
    expect(initial.json.isPrimaryWriter).toBe(true);

    const c1 = await req("/api/settings/unified-config/commit", {
      method: "POST",
      role: "main",
      body: {
        baseRev: 0,
        domains: {
          permissions: {
            allowWrite: { notion: true },
            codeModeWriteExceptions: ["notion__create_page"],
            globalConfigWriteRoles: ["main"],
            rolePolicies: {},
          },
        },
        globalRulesMd: "# HTTP Rev 1\n",
        summary: "HTTP commit 1",
      },
    });
    expect(c1.status).toBe(200);
    expect(c1.json.ok).toBe(true);
    expect((c1.json.current as { currentRev: number }).currentRev).toBe(1);

    // R1 B-05: update_unified_config rejects mixed shared + localPatch with 400 INVALID_CONFIG_INPUT (never silently drops localPatch)
    const mixedRes = await req("/api/capabilities/update_unified_config/invoke", {
      method: "POST",
      role: "main",
      body: {
        input: {
          baseRev: 1,
          domains: { permissions: { allowWrite: { notion: false }, codeModeWriteExceptions: [], globalConfigWriteRoles: ["main"], rolePolicies: {} } },
          localPatch: { notes: { dropped: "never" } },
        },
      },
    });
    expect(mixedRes.status).toBe(400);
    expect(mixedRes.json.code).toBe("INVALID_CONFIG_INPUT");
    expect(readCommittedUnifiedConfig(fx.dataDir).current?.currentRev).toBe(1);
    expect(readUnifiedConfigLocal(fx.dataDir, String(initial.json.machineId))).toBeNull();

    // Local patch & capability commit/rollback succeed cleanly for main
    const localRes = await req("/api/settings/unified-config/local", {
      method: "PATCH",
      role: "main",
      body: { cliPaths: { codex: "/usr/bin/codex" } },
    });
    expect(localRes.status).toBe(200);
    expect((localRes.json.local as { cliPaths: Record<string, string> }).cliPaths.codex).toBe("/usr/bin/codex");

    const capGet = await req("/api/capabilities/get_unified_config/invoke", {
      method: "POST",
      role: "main",
      body: { input: { includeRevisions: true, includeGlobalRules: true } },
    });
    expect(capGet.status).toBe(200);
    expect(((capGet.json.result as Record<string, unknown>).current as { currentRev: number }).currentRev).toBe(1);

    const capUpdate = await req("/api/capabilities/update_unified_config/invoke", {
      method: "POST",
      role: "main",
      body: { input: { baseRev: 1, globalRulesMd: "# Capability Rev 2\n", summary: "Capability commit 2" } },
    });
    expect(capUpdate.status).toBe(200);
    expect(((capUpdate.json.result as Record<string, unknown>).current as { currentRev: number }).currentRev).toBe(2);

    const capLocal = await req("/api/capabilities/update_unified_config/invoke", {
      method: "POST",
      role: "main",
      body: { input: { localPatch: { projectPaths: { demo: "/tmp/demo" } } } },
    });
    expect(capLocal.status).toBe(200);
    expect(
      ((capLocal.json.result as Record<string, unknown>).local as { projectPaths: Record<string, string> }).projectPaths
        .demo,
    ).toBe("/tmp/demo");

    const capRollback = await req("/api/capabilities/rollback_unified_config/invoke", {
      method: "POST",
      role: "main",
      body: { input: { baseRev: 2, targetRev: 1, summary: "Capability rollback to 1" } },
    });
    expect(capRollback.status).toBe(200);
    expect(((capRollback.json.result as Record<string, unknown>).current as { currentRev: number }).currentRev).toBe(3);

    // Non-main roles (subagent, schedule, room)
    for (const forbiddenRole of ["subagent", "schedule", "room"] as const) {
      const getOk = await req("/api/settings/unified-config", { role: forbiddenRole });
      expect(getOk.status, `GET should succeed for ${forbiddenRole}`).toBe(200);

      for (const [pathname, method, body] of [
        ["/api/settings/unified-config/commit", "POST", { baseRev: 3, summary: "Forbidden" }],
        ["/api/settings/unified-config/rollback", "POST", { baseRev: 3, targetRev: 1 }],
        ["/api/settings/unified-config/local", "PATCH", { notes: { attempt: forbiddenRole } }],
        ["/api/settings/unified-config/distribute-global-rules", "POST", { homeDir: fx.root, dryRun: true }],
        ["/api/capabilities/update_unified_config/invoke", "POST", { input: { baseRev: 3, summary: "Forbidden" } }],
        ["/api/capabilities/rollback_unified_config/invoke", "POST", { input: { baseRev: 3, targetRev: 1 } }],
      ] as const) {
        const res = await req(pathname, { method, role: forbiddenRole, body });
        expect(res.status, `${method} ${pathname} must 403 for ${forbiddenRole}`).toBe(403);
        expect(res.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");
      }
    }

    // R1 B-05: real cliPaths consumer (resolveLocalCliPathOverride + entries()) on an offline secondary machine
    const offlineSecDir = makeTempDir("syn-w3-clipath-");
    const fakeCodexBin = path.join(offlineSecDir, "custom-codex-bin");
    fs.writeFileSync(fakeCodexBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    fs.chmodSync(fakeCodexBin, 0o755);
    fs.writeFileSync(
      path.join(offlineSecDir, "machine.json"),
      JSON.stringify({ machineId: "mac-offline-sec", displayName: "Mac", hostname: "mac", osKind: "mac" }),
    );
    updateUnifiedConfigLocal(offlineSecDir, "mac-offline-sec", {
      cliPaths: { codex: fakeCodexBin },
    });
    expect(resolveLocalCliPathOverride(offlineSecDir, "mac-offline-sec", "codex")).toBe(fakeCodexBin);
    const catalog = entries(offlineSecDir, [], path.join(offlineSecDir, "entries.json"), process.env, offlineSecDir, "mac-offline-sec");
    const codexResolved = catalog.get("codex");
    expect(codexResolved?.command).toBe(fakeCodexBin);
    expect(codexResolved?.installed).toBe(true);
  });

  it("7. Sync Bug #1 regression: preserves top-level allowWrite and custom service allowWrite:true across readMcpOverrides, mutateMcpOverrides, and remote MCP sync merge", async () => {
    const dataDir = makeTempDir("syn-w3-syncbug1-");
    const mcpDir = path.join(dataDir, "account-gateway", "mcp");
    fs.mkdirSync(mcpDir, { recursive: true, mode: 0o700 });

    const initialOverrides = {
      enabled: { notion: true, "custom-remote": true },
      allowWrite: { notion: true, github: false },
      fields: {},
      services: [
        {
          id: "custom-remote",
          name: "Custom Remote",
          description: "Initial description",
          transport: "http",
          url: "https://mcp.custom.example.test/mcp",
          enabled: true,
          allowWrite: true,
        },
      ],
    };
    fs.writeFileSync(path.join(mcpDir, "overrides.json"), JSON.stringify(initialOverrides, null, 2));

    const read1 = readMcpOverrides(dataDir);
    expect(read1.allowWrite).toEqual({ notion: true, github: false });
    expect(read1.services.find((s) => s.id === "custom-remote")?.allowWrite).toBe(true);

    mutateMcpOverrides(dataDir, (cur) => ({
      next: { ...cur, enabled: { ...cur.enabled, github: true } },
      value: undefined,
    }));
    const read2 = readMcpOverrides(dataDir);
    expect(read2.allowWrite).toEqual({ notion: true, github: false });
    expect(read2.services.find((s) => s.id === "custom-remote")?.allowWrite).toBe(true);

    const deliveryRes = await deliverCredentialSyncEnvelopeViaOwner(
      { dir: dataDir },
      {
        version: 1,
        sourceMachineId: "peer-mac",
        exportedAt: "2026-12-26T01:00:00.000Z",
        apiKeyProviders: [],
        mcpSecrets: [],
        mcpRemoteServices: [
          {
            serviceId: "custom-remote",
            name: "Custom Remote Renamed",
            description: "Synced from peer",
            transport: "http",
            url: "https://mcp.custom.example.test/v2",
            enabled: true,
            updatedAt: "2026-12-26T01:00:00.000Z",
          },
          {
            serviceId: "peer-http-svc",
            name: "Peer HTTP Service",
            transport: "http",
            url: "https://mcp.peer.example.test/mcp",
            enabled: true,
            updatedAt: "2026-12-26T01:00:00.000Z",
          },
        ],
      },
    );
    expect(deliveryRes.appliedMcpServices).toBe(2);

    const bundleRes = applyMcpVaultSyncBundle(dataDir, {
      version: 1,
      exportedAt: "2026-12-26T02:00:00.000Z",
      items: [],
      remoteServices: [
        {
          serviceId: "custom-remote",
          name: "Custom Remote V3",
          description: "Second remote sync update",
          transport: "http",
          url: "https://mcp.custom.example.test/v3",
          enabled: true,
          updatedAt: "2026-12-26T02:00:00.000Z",
        },
      ],
    });
    expect(bundleRes.appliedMcpServices).toBe(1);

    const afterRaw = JSON.parse(fs.readFileSync(path.join(mcpDir, "overrides.json"), "utf8")) as {
      allowWrite?: Record<string, boolean>;
      services: Array<{ id: string; allowWrite?: boolean; url?: string; description?: string }>;
    };
    const afterParsed = readMcpOverrides(dataDir);

    expect(afterRaw.allowWrite).toEqual({ notion: true, github: false });
    expect(afterParsed.allowWrite).toEqual({ notion: true, github: false });

    const customAfter = afterParsed.services.find((s) => s.id === "custom-remote");
    expect(customAfter).toMatchObject({
      id: "custom-remote",
      url: "https://mcp.custom.example.test/v3",
      description: "Second remote sync update",
      allowWrite: true,
    });
    expect(afterRaw.services.find((s) => s.id === "custom-remote")?.allowWrite).toBe(true);
  });

  it("8. Sync Bug #2 + R1 B-02 & P2-04: explicit last-item deletion under active migration, receive protection against implicit older-peer tombstones, and stale allowWrite cleanup", () => {
    // --- Case A: Migration guard blocks implicit tombstones on export ---
    const dirA = makeTempDir("syn-w3-syncbug2-mig-");
    commitUnifiedConfig(dirA, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, summary: "Activate unified config" },
    });

    upsertApiKeyProvider(dirA, {
      providerId: "deepseek",
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-deepseek-keep-111111111111",
      enabled: true,
      models: [{ id: "deepseek-chat", displayName: "DeepSeek Chat", enabled: true }],
    });
    new McpVault(path.join(dirA, "account-gateway")).update("kept-mcp", {
      accessToken: "kept_mcp_access_token_1234",
    });
    mutateMcpOverrides(dirA, (cur) => ({
      next: {
        ...cur,
        services: [
          {
            id: "kept-remote",
            name: "Kept Remote",
            transport: "http",
            url: "https://mcp.kept.example.test/mcp",
            enabled: true,
          },
        ],
      },
      value: undefined,
    }));

    fs.mkdirSync(path.join(dirA, "modules", "credential-sync"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dirA, "modules", "credential-sync", "state.json"),
      JSON.stringify(
        {
          version: 1,
          apiKeyProviders: { openrouter: { updatedAt: "2026-12-25T10:00:00.000Z", deleted: false } },
          mcpSecrets: { mobbin: { updatedAt: "2026-12-25T10:00:00.000Z", hash: "abc123", deleted: false } },
        },
        null,
        2,
      ),
    );
    mutateMcpRemoteSyncRecord(dirA, () => ({
      next: {
        version: 1,
        localCatalog: [],
        conflicts: {},
        remoteMeta: { "legacy-remote-svc": { updatedAt: "2026-12-25T10:00:00.000Z", hash: "def456", deleted: false } },
      },
      value: undefined,
    }));

    const envA = exportCredentialSyncEnvelope(dirA, "wsl-a");
    expect(envA.apiKeyProviders.find((p) => p.providerId === "openrouter")).toBeUndefined();
    expect(envA.mcpSecrets.find((s) => s.serviceId === "mobbin")).toBeUndefined();
    expect((envA.mcpRemoteServices ?? []).find((r) => r.serviceId === "legacy-remote-svc")).toBeUndefined();

    // --- Case B: Sudden empty snapshot without CURRENT.json blocks implicit tombstones ---
    const dirB = makeTempDir("syn-w3-syncbug2-empty-");
    fs.mkdirSync(path.join(dirB, "modules", "credential-sync"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dirB, "modules", "credential-sync", "state.json"),
      JSON.stringify(
        {
          version: 1,
          apiKeyProviders: { openrouter: { updatedAt: "2026-12-25T10:00:00.000Z", deleted: false } },
          mcpSecrets: { mobbin: { updatedAt: "2026-12-25T10:00:00.000Z", hash: "abc123", deleted: false } },
        },
        null,
        2,
      ),
    );
    mutateMcpRemoteSyncRecord(dirB, () => ({
      next: {
        version: 1,
        localCatalog: [],
        conflicts: {},
        remoteMeta: { "legacy-remote-svc": { updatedAt: "2026-12-25T10:00:00.000Z", hash: "def456", deleted: false } },
      },
      value: undefined,
    }));
    const envB = exportCredentialSyncEnvelope(dirB, "mac-b");
    expect(envB.apiKeyProviders).toEqual([]);
    expect(envB.mcpSecrets).toEqual([]);
    expect(envB.mcpRemoteServices).toBeUndefined();

    // --- Case C (R1 B-02): Under active migration (CURRENT.json present) AND deleting the LAST item, explicit deletions STILL export deleted:true + explicit:true ---
    const dirLast = makeTempDir("syn-w3-syncbug2-last-");
    const lennyLast = path.join(dirLast, "lenny");
    fs.mkdirSync(lennyLast, { recursive: true });
    commitUnifiedConfig(dirLast, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, summary: "Migration active on dirLast" },
    });

    upsertApiKeyProvider(dirLast, {
      providerId: "only-api",
      displayName: "Only API",
      baseUrl: "https://api.only.example.test/v1",
      apiKey: "sk-only-api-111111111111",
      enabled: true,
      models: [{ id: "m1", displayName: "M1", enabled: true }],
    });
    const hubLast = new McpHub(lennyLast, undefined, undefined, undefined, undefined, {
      stateDir: path.join(dirLast, "account-gateway"),
      dataDir: dirLast,
    });
    try {
      hubLast.upsertService({
        id: "only-remote",
        name: "Only Remote",
        transport: "http",
        url: "https://mcp.only.example.test/mcp",
        enabled: true,
      });
      new McpVault(path.join(dirLast, "account-gateway")).update("only-secret", {
        accessToken: "only_secret_token_1234",
      });

      // Baseline export records live meta for all 3 sole items
      const lastBase = exportCredentialSyncEnvelope(dirLast, "wsl-a");
      expect(lastBase.apiKeyProviders.map((p) => p.providerId)).toEqual(["only-api"]);
      expect(lastBase.mcpSecrets.map((s) => s.serviceId)).toEqual(["only-secret"]);
      expect((lastBase.mcpRemoteServices ?? []).map((r) => r.serviceId)).toEqual(["only-remote"]);

      // Now explicitly delete the LAST item in each category (leaving all 3 stores EMPTY!)
      deleteApiKeyProvider(dirLast, "only-api");
      recordDeletedApiKeyProviderTombstone(dirLast, "only-api");
      new McpVault(path.join(dirLast, "account-gateway")).update("only-secret", { accessToken: undefined });
      recordExplicitMcpSecretDeletion(dirLast, "only-secret");
      hubLast.removeService("only-remote");
      recordExplicitMcpServiceDeletion(dirLast, "only-remote");
    } finally {
      hubLast.close();
    }

    const lastExported = exportCredentialSyncEnvelope(dirLast, "wsl-a");
    expect(lastExported.apiKeyProviders).toEqual([
      expect.objectContaining({ providerId: "only-api", deleted: true, explicit: true }),
    ]);
    expect(lastExported.mcpSecrets).toEqual([
      expect.objectContaining({ serviceId: "only-secret", deleted: true, explicit: true }),
    ]);
    expect(lastExported.mcpRemoteServices).toEqual([
      expect.objectContaining({ serviceId: "only-remote", deleted: true, explicit: true }),
    ]);

    // --- Case D (R1 B-02 + P2-04): Receive protection under active migration & stale allowWrite cleanup ---
    const dirRecv = makeTempDir("syn-w3-syncbug2-recv-");
    commitUnifiedConfig(dirRecv, {
      machineId: "mac-b",
      primaryWriterMachineId: "mac-b",
      primaryWriterOnline: true,
      input: { baseRev: 0, summary: "Migration active on receiver" },
    });
    upsertApiKeyProvider(dirRecv, {
      providerId: "live-api",
      displayName: "Live API",
      baseUrl: "https://api.live.example.test/v1",
      apiKey: "sk-live-api-111111111111",
      enabled: true,
      models: [{ id: "m1", displayName: "M1", enabled: true }],
    });
    const vaultRecv = new McpVault(path.join(dirRecv, "account-gateway"));
    vaultRecv.update("live-mcp", { accessToken: "live_mcp_access_1234" });
    vaultRecv.update("disabled-builtin", { headers: { Authorization: "Bearer builtin-keep-secret" } });
    mutateMcpRemoteSyncRecord(dirRecv, () => ({
      next: {
        version: 1,
        localCatalog: [
          {
            id: "disabled-builtin",
            name: "Disabled Builtin",
            transport: "http",
            url: "https://mcp.builtin.example.test/mcp",
            enabled: true,
            source: "disk",
            hasAuth: true,
          },
        ],
        conflicts: {},
        remoteMeta: {},
      },
      value: undefined,
    }));
    mutateMcpOverrides(dirRecv, () => ({
      next: {
        enabled: { "live-svc": true, "disabled-builtin": false },
        allowWrite: { "live-svc": true },
        fields: { "disabled-builtin": { url: "https://mcp.builtin-override.example.test/mcp", transport: "http" } },
        services: [
          {
            id: "live-svc",
            name: "Live Svc",
            transport: "http",
            url: "https://mcp.live.example.test/mcp",
            enabled: true,
            allowWrite: true,
          },
        ],
      },
      value: undefined,
    }));

    // 1) Incoming older-peer deleted:true WITHOUT explicit:true MUST NOT wipe live local items OR disabled non-custom service overrides/vault headers (R2 #2)!
    const futureBaseMs = Date.now() + 86_400_000;
    const implicitTs = new Date(futureBaseMs).toISOString();
    const implicitMerge = mergeCredentialSyncEnvelope(dirRecv, {
      version: 1,
      sourceMachineId: "old-peer",
      exportedAt: implicitTs,
      apiKeyProviders: [
        { providerId: "live-api", displayName: "", baseUrl: "", enabled: false, models: [], updatedAt: implicitTs, deleted: true },
      ],
      mcpSecrets: [{ serviceId: "live-mcp", updatedAt: implicitTs, deleted: true }],
      mcpRemoteServices: [
        { serviceId: "live-svc", updatedAt: implicitTs, deleted: true },
        { serviceId: "disabled-builtin", updatedAt: implicitTs, deleted: true },
      ],
    });
    expect(implicitMerge.appliedApiKeys).toBe(0);
    expect(implicitMerge.appliedMcp).toBe(0);
    expect(getApiKeyProvider(dirRecv, "live-api")).toBeDefined();
    expect(vaultRecv.get("live-mcp")?.accessToken).toBe("live_mcp_access_1234");
    expect(readMcpOverrides(dirRecv).services.find((s) => s.id === "live-svc")).toBeDefined();
    expect(readMcpOverrides(dirRecv).allowWrite?.["live-svc"]).toBe(true);
    expect(readMcpOverrides(dirRecv).fields["disabled-builtin"]?.url).toBe("https://mcp.builtin-override.example.test/mcp");
    expect(vaultRecv.get("disabled-builtin")?.headers?.Authorization).toBe("Bearer builtin-keep-secret");

    // 2) Incoming deleted:true WITH explicit:true DOES delete all 3 AND clears stale overrides.allowWrite["live-svc"] (P2-04)!
    const explicitTs = new Date(futureBaseMs + 86_400_000).toISOString();
    const explicitMerge = mergeCredentialSyncEnvelope(dirRecv, {
      version: 1,
      sourceMachineId: "new-peer",
      exportedAt: explicitTs,
      apiKeyProviders: [
        {
          providerId: "live-api",
          displayName: "",
          baseUrl: "",
          enabled: false,
          models: [],
          updatedAt: explicitTs,
          deleted: true,
          explicit: true,
        },
      ],
      mcpSecrets: [{ serviceId: "live-mcp", updatedAt: explicitTs, deleted: true, explicit: true }],
      mcpRemoteServices: [{ serviceId: "live-svc", updatedAt: explicitTs, deleted: true, explicit: true }],
    });
    expect(explicitMerge.appliedApiKeys).toBe(1);
    expect(explicitMerge.appliedMcp).toBe(1);
    expect(explicitMerge.appliedMcpServices).toBe(1);
    expect(getApiKeyProvider(dirRecv, "live-api")).toBeUndefined();
    expect(vaultRecv.get("live-mcp")).toBeUndefined();
    const afterExplicitOv = readMcpOverrides(dirRecv);
    expect(afterExplicitOv.services.find((s) => s.id === "live-svc")).toBeUndefined();
    expect(afterExplicitOv.allowWrite?.["live-svc"]).toBeUndefined();

    // P2-04: Recreating the same service ID does NOT inherit stale allowWrite:true!
    const recreateTs = new Date(futureBaseMs + 2 * 86_400_000).toISOString();
    mergeCredentialSyncEnvelope(dirRecv, {
      version: 1,
      sourceMachineId: "new-peer",
      exportedAt: recreateTs,
      apiKeyProviders: [],
      mcpSecrets: [],
      mcpRemoteServices: [
        {
          serviceId: "live-svc",
          name: "Recreated Live Svc",
          transport: "http",
          url: "https://mcp.live-v2.example.test/mcp",
          enabled: true,
          updatedAt: recreateTs,
        },
      ],
    });
    const recreatedOv = readMcpOverrides(dirRecv);
    expect(recreatedOv.services.find((s) => s.id === "live-svc")?.allowWrite).toBeUndefined();
    expect(recreatedOv.allowWrite?.["live-svc"]).toBeUndefined();
  });

  it("9. R1 B-01 & P2-03: Two-Kernel online single-primary-writer forwarding, competing baseRev race (1 wins, 1 gets 409), mirroring on commit/rollback, and lastNodeStatus retention", async () => {
    const primaryToken = "wave3-b01-primary-token-1111";
    const secondaryToken = "wave3-b01-secondary-token-2222";
    const primaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w3-b01-primary-"));
    const secondaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w3-b01-secondary-"));
    onTestFinished(() => {
      fs.rmSync(secondaryDir, { recursive: true, force: true });
      fs.rmSync(primaryDir, { recursive: true, force: true });
    });

    fs.writeFileSync(
      path.join(primaryDir, "machine.json"),
      JSON.stringify({ machineId: "wsl-primary", displayName: "WSL Primary", hostname: "wsl-host", osKind: "wsl" }),
    );
    fs.writeFileSync(
      path.join(secondaryDir, "machine.json"),
      JSON.stringify({ machineId: "mac-secondary", displayName: "Mac Secondary", hostname: "mac-host", osKind: "mac" }),
    );
    fs.writeFileSync(
      path.join(secondaryDir, "settings.json"),
      JSON.stringify({ machineRole: "secondary" }, null, 2),
    );

    const primaryFx = await fixture({ authToken: primaryToken, dataDir: primaryDir });

    fs.writeFileSync(
      path.join(secondaryDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "local", label: "Mac Secondary", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: secondaryToken },
        { nodeId: "wsl-primary", label: "WSL Primary", baseUrl: primaryFx.url, isLocal: false, token: primaryToken },
      ]),
    );
    const secondaryFx = await fixture({ authToken: secondaryToken, dataDir: secondaryDir });
    // Update local node baseUrl in secondary nodes.json to its actual ephemeral port
    fs.writeFileSync(
      path.join(secondaryDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "local", label: "Mac Secondary", baseUrl: secondaryFx.url, isLocal: true, token: secondaryToken },
        { nodeId: "wsl-primary", label: "WSL Primary", baseUrl: primaryFx.url, isLocal: false, token: primaryToken },
      ]),
    );

    const postJson = async (baseUrl: string, token: string, pathname: string, body: unknown) => {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-syn-caller-role": "main",
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // Concurrent competing baseRev=0 commits from Primary & Secondary -> ONLY ONE succeeds, other gets 409 REVISION_CONFLICT!
    const [racePrimary, raceSecondary] = await Promise.all([
      postJson(primaryFx.url, primaryToken, "/api/settings/unified-config/commit", {
        baseRev: 0,
        domains: {
          "roles-and-preferences": {
            primaryWriterMachineId: "wsl-primary",
            roles: {},
            preferences: { language: "zh-CN" },
          },
        },
        globalRulesMd: "# Rev 1 from Primary\n",
        summary: "Race Primary",
      }),
      postJson(secondaryFx.url, secondaryToken, "/api/settings/unified-config/commit", {
        baseRev: 0,
        domains: {
          "roles-and-preferences": {
            primaryWriterMachineId: "wsl-primary",
            roles: {},
            preferences: { language: "en-US" },
          },
        },
        globalRulesMd: "# Rev 1 from Secondary\n",
        summary: "Race Secondary",
      }),
    ]);

    const raceStatuses = [racePrimary.status, raceSecondary.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 409]);
    const loser = racePrimary.status === 409 ? racePrimary : raceSecondary;
    expect(loser.json.code).toBe("REVISION_CONFLICT");

    // Primary must hold rev 1
    expect(readCommittedUnifiedConfig(primaryDir).current?.currentRev).toBe(1);

    // Online Secondary forwards rev 1 -> rev 2 to Primary AND mirrors rev 2 locally!
    const secCommit2 = await postJson(secondaryFx.url, secondaryToken, "/api/settings/unified-config/commit", {
      baseRev: 1,
      globalRulesMd: "# Rev 2 forwarded by Secondary\n",
      summary: "Forwarded commit 2",
    });
    expect(secCommit2.status).toBe(200);
    expect((secCommit2.json.current as { currentRev: number; primaryWriterMachineId: string }).currentRev).toBe(2);
    expect((secCommit2.json.current as { primaryWriterMachineId: string }).primaryWriterMachineId).toBe("wsl-primary");

    const primaryAfter2 = readCommittedUnifiedConfig(primaryDir);
    const secondaryAfter2 = readCommittedUnifiedConfig(secondaryDir);
    expect(primaryAfter2.current?.currentRev).toBe(2);
    expect(secondaryAfter2.current?.currentRev).toBe(2);
    expect(secondaryAfter2.globalRulesMd).toBe("# Rev 2 forwarded by Secondary\n");
    expect(primaryAfter2.globalRulesMd).toBe("# Rev 2 forwarded by Secondary\n");

    // Online Secondary forwards rollback to rev 1 -> produces monotonic rev 3 on Primary AND mirrors rev 3 on Secondary!
    const secRollback3 = await postJson(secondaryFx.url, secondaryToken, "/api/settings/unified-config/rollback", {
      baseRev: 2,
      targetRev: 1,
      summary: "Forwarded rollback to 1",
    });
    expect(secRollback3.status).toBe(200);
    expect((secRollback3.json.current as { currentRev: number; rollbackFromRev: number }).currentRev).toBe(3);
    expect((secRollback3.json.current as { rollbackFromRev: number }).rollbackFromRev).toBe(1);

    expect(readCommittedUnifiedConfig(primaryDir).current?.currentRev).toBe(3);
    expect(readCommittedUnifiedConfig(secondaryDir).current?.currentRev).toBe(3);
    expect(readCommittedUnifiedConfig(secondaryDir).globalRulesMd).toBe(
      readCommittedUnifiedConfig(primaryDir).globalRulesMd,
    );

    // P2-03: Secondary's lastNodeStatus (persisted in probe-cache.json) retains BOTH local AND remote peer nodes after forwarding!
    const probeCachePath = path.join(secondaryDir, "modules", "machines", "probe-cache.json");
    expect(fs.existsSync(probeCachePath)).toBe(true);
    const cachedNodes = JSON.parse(fs.readFileSync(probeCachePath, "utf8")) as Array<{
      nodeId: string;
      isLocal: boolean;
      online: boolean;
    }>;
    expect(cachedNodes.some((n) => n.isLocal === true && n.online === true)).toBe(true);
    expect(cachedNodes.some((n) => n.nodeId === "wsl-primary" && n.isLocal === false && n.online === true)).toBe(
      true,
    );

    // R2 #1/#6: Secondary online GET pulls newer independent primary rev 4 & mirrors without touching local/<machineId>.json
    const localSeed = await fetch(`${secondaryFx.url}/api/settings/unified-config/local`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${secondaryToken}`, "content-type": "application/json", "x-syn-caller-role": "main" },
      body: JSON.stringify({ notes: { keepLocal: "untouched-mac" } }),
    });
    expect(localSeed.status).toBe(200);

    const primIndep4 = await postJson(primaryFx.url, primaryToken, "/api/settings/unified-config/commit", {
      baseRev: 3,
      globalRulesMd: "# Primary Independent Rev 4\n",
      summary: "Primary independent commit 4",
    });
    expect(primIndep4.status).toBe(200);

    // C18: seed only the primary. The secondary must receive the bytes via its normal GET.
    const writer = { dataDir: primaryDir, machineId: "wsl-primary", primaryWriterMachineId: "wsl-primary" };
    const source = "export default { provider: 'factory' };";
    const active = writeCliAdapter(writer, source);
    expect(active.sha256).toBe(createHash("sha256").update(source).digest("hex"));
    fs.writeFileSync(assertAdapterWriter(writer).file, JSON.stringify({ updatedAt: active.updatedAt,
      primaryWriterMachineId: writer.machineId, providers: { factory: { active } } }));
    const exported = await fetch(primaryFx.url + "/api/settings/unified-config?includeGlobalRules=true", {
      headers: { authorization: "Bearer " + primaryToken },
    });
    expect(await exported.json()).toMatchObject({ cliAdapterBundle: {
      manifest: { providers: { factory: { active } } }, files: { [active.file]: source },
    } });
    expect(cliAdapterStatus(secondaryDir).activeValid).toBeNull();
    const secGet4 = await fetch(`${secondaryFx.url}/api/settings/unified-config`, {
      headers: { authorization: `Bearer ${secondaryToken}` },
    });
    expect(secGet4.status).toBe(200);
    const secGet4Json = (await secGet4.json()) as {
      current: { currentRev: number };
      globalRulesMd: string;
      local: { notes: Record<string, string> };
    };
    expect(secGet4Json.current.currentRev).toBe(4);
    expect(secGet4Json).not.toHaveProperty("cliAdapterBundle");
    expect(cliAdapterStatus(secondaryDir)).toMatchObject({
      activeValid: true, manifest: { providers: { factory: { active } } },
    });
    expect(() => writeCliAdapter({ ...writer, dataDir: secondaryDir, machineId: "mac-secondary" }, source)).toThrow(/主写机/);
    expect(secGet4Json.globalRulesMd).toBe("# Primary Independent Rev 4\n");
    expect(readCommittedUnifiedConfig(secondaryDir).current?.currentRev).toBe(4);
    expect(secGet4Json.local.notes.keepLocal).toBe("untouched-mac");
    expect(readUnifiedConfigLocal(secondaryDir, "mac-secondary")?.notes.keepLocal).toBe("untouched-mac");

    // After 409 REVISION_CONFLICT on secondary commit, secondary refreshes its mirror to primary's latest rev 5!
    const primIndep5 = await postJson(primaryFx.url, primaryToken, "/api/settings/unified-config/commit", {
      baseRev: 4,
      globalRulesMd: "# Primary Independent Rev 5\n",
      summary: "Primary independent commit 5",
    });
    expect(primIndep5.status).toBe(200);

    const secStaleCommit = await postJson(secondaryFx.url, secondaryToken, "/api/settings/unified-config/commit", {
      baseRev: 4,
      summary: "Stale commit from secondary",
    });
    expect(secStaleCommit.status).toBe(409);
    expect(secStaleCommit.json.code).toBe("REVISION_CONFLICT");
    expect(readCommittedUnifiedConfig(secondaryDir).current?.currentRev).toBe(5);
    expect(readCommittedUnifiedConfig(secondaryDir).globalRulesMd).toBe("# Primary Independent Rev 5\n");

    // R2 #6: Default WSL-primary selection when machineRole is unset on a non-WSL secondary paired with a WSL peer
    const autoSecToken = "wave3-b01-autosec-token-3333";
    const autoSecDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w3-b01-autosec-"));
    onTestFinished(() => fs.rmSync(autoSecDir, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(autoSecDir, "machine.json"),
      JSON.stringify({ machineId: "mac-auto-sec", displayName: "Mac Auto", hostname: "mac-auto", osKind: "mac" }),
    );
    fs.writeFileSync(
      path.join(autoSecDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "local", label: "Mac Auto", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: autoSecToken },
        { nodeId: "wsl-primary", label: "WSL Primary", baseUrl: primaryFx.url, isLocal: false, token: primaryToken },
      ]),
    );
    const autoSecFx = await fixture({ authToken: autoSecToken, dataDir: autoSecDir });
    const autoGetRes = await fetch(`${autoSecFx.url}/api/settings/unified-config`, {
      headers: { authorization: `Bearer ${autoSecToken}` },
    });
    expect(autoGetRes.status).toBe(200);
    const autoGetJson = (await autoGetRes.json()) as {
      isPrimaryWriter: boolean;
      primaryWriterMachineId: string;
      current: { currentRev: number } | null;
    };
    expect(autoGetJson.isPrimaryWriter).toBe(false);
    expect(autoGetJson.primaryWriterMachineId).toBe("wsl-primary");
    expect(autoGetJson.current?.currentRev).toBe(5);
  });

  it("10. R1 B-04: atomic commit read order (revision global-rules beats stale top-level), uncommitted future rev invisibility, and strict missing-domain rejection", () => {
    const dataDir = makeTempDir("syn-w3-b04-");
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: {
        baseRev: 0,
        domains: buildRev1Domains(),
        globalRulesMd: "# Rev 1 Authoritative Rules\n",
        summary: "Rev 1",
      },
    });

    // 1. Stale/uncommitted top-level global-rules.md must NOT override revisions/<currentRev>/global-rules.md
    fs.writeFileSync(
      path.join(dataDir, "modules", "config", "global-rules.md"),
      "# STALE TOP-LEVEL UNCOMMITTED RULES\n",
    );
    expect(readCommittedUnifiedConfig(dataDir).globalRulesMd).toBe("# Rev 1 Authoritative Rules\n");

    // 2. Uncommitted revisions/<currentRev + 1>/ dir is invisible to listUnifiedConfigRevisions & rejected by read/rollback
    const uncommittedDir = path.join(dataDir, "modules", "config", "revisions", "2");
    fs.mkdirSync(uncommittedDir, { recursive: true });
    for (const file of [
      "entries-and-connections.json",
      "roles-and-preferences.json",
      "permissions.json",
      "runtime-and-automation.json",
      "global-rules.md",
    ]) {
      fs.copyFileSync(
        path.join(dataDir, "modules", "config", "revisions", "1", file),
        path.join(uncommittedDir, file),
      );
    }
    fs.writeFileSync(
      path.join(uncommittedDir, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        rev: 2,
        parentRev: 1,
        updatedAt: new Date().toISOString(),
        updatedByMachineId: "wsl-a",
        primaryWriterMachineId: "wsl-a",
        changedDomains: [],
        globalRulesUpdated: false,
      }),
    );

    expect(listUnifiedConfigRevisions(dataDir).map((m) => m.rev)).toEqual([1]);
    expect(readUnifiedConfigRevision(dataDir, 2)).toBeNull();
    expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 1, targetRev: 2 },
        }),
      404,
      "ROLLBACK_TARGET_NOT_FOUND",
    );

    // 3. Revision missing permissions.json is rejected (never silently filled with empty defaults!)
    fs.rmSync(uncommittedDir, { recursive: true, force: true });
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 1, summary: "Rev 2" },
    });

    // Remove permissions.json from historical rev 1 -> readUnifiedConfigRevision returns null & rollback rejects
    fs.rmSync(path.join(dataDir, "modules", "config", "revisions", "1", "permissions.json"));
    expect(readUnifiedConfigRevision(dataDir, 1)).toBeNull();
    expectUnifiedConfigError(
      () =>
        rollbackUnifiedConfig(dataDir, {
          machineId: "wsl-a",
          primaryWriterMachineId: "wsl-a",
          primaryWriterOnline: true,
          input: { baseRev: 2, targetRev: 1 },
        }),
      404,
      "ROLLBACK_TARGET_NOT_FOUND",
    );

    // Remove permissions.json from active rev 2 -> readCommittedUnifiedConfig throws instead of returning empty defaults
    fs.rmSync(path.join(dataDir, "modules", "config", "revisions", "2", "permissions.json"));
    expectUnifiedConfigError(() => readCommittedUnifiedConfig(dataDir), 500, "INVALID_CONFIG_INPUT");

    // 4. R2 #8: Once initialized (CURRENT.json exists), deleting revisions/<rev>/global-rules.md fails explicitly (NO silent fallback to top-level global-rules.md)
    const dirMissingRules = makeTempDir("syn-w3-b04-norules-");
    commitUnifiedConfig(dirMissingRules, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, globalRulesMd: "# Committed Rev 1 Rules\n", summary: "Init" },
    });
    // [旧预期：commit 写入顶层 global-rules.md 且删除 revisions/1/global-rules.md 后 readCommittedUnifiedConfig 抛 500 INVALID_CONFIG_INPUT → 新预期：已提交后不再写顶层镜像，且即便手工存在遗留顶层 global-rules.md，删除 revisions/1/global-rules.md 后 readCommittedUnifiedConfig 软降级为 globalRulesMd:"" + globalRulesUnavailable:true（绝不回读顶层遗留文件），同时 readUnifiedConfigRevision 返回 null 且 readGlobalRulesSource 仍抛 GLOBAL_RULES_SNAPSHOT_MISSING → 依据：第 1 批纠偏重构 & Astra R2 P1-06（unifiedConfigStore.ts）]
    const topRulesPath = path.join(dirMissingRules, "modules", "config", "global-rules.md");
    expect(fs.existsSync(topRulesPath)).toBe(false);
    fs.writeFileSync(topRulesPath, "# STALE TOP-LEVEL LEGACY RULES\n", "utf8");
    fs.rmSync(path.join(dirMissingRules, "modules", "config", "revisions", "1", "global-rules.md"));

    const degradedView = readCommittedUnifiedConfig(dirMissingRules);
    expect(degradedView.initialized).toBe(true);
    expect(degradedView.globalRulesMd).toBe("");
    expect(degradedView.globalRulesUnavailable).toBe(true);
    expect(readUnifiedConfigRevision(dirMissingRules, 1)).toBeNull();
    let globalSourceErr: unknown;
    try {
      readGlobalRulesSource(dirMissingRules);
    } catch (err) {
      globalSourceErr = err;
    }
    expect((globalSourceErr as { code?: string })?.code).toBe("GLOBAL_RULES_SNAPSHOT_MISSING");
  });

  it("11. R1 B-06: verify-arch.mjs unified-config-single-writer red-to-green proof in an isolated temp repo", async () => {
    const verifyArchUrl = pathToFileURL(path.resolve(process.cwd(), "scripts/verify-arch.mjs")).href;
    const { runVerifyArch } = (await import(/* @vite-ignore */ verifyArchUrl)) as {
      runVerifyArch: (
        repoRoot?: string,
        argv?: string[],
      ) => { ok: boolean; violations: Array<{ rule: string; file: string; line: number; detail: string }> };
    };
    const fakeRepo = makeTempDir("syn-w3-b06-arch-");
    const badFile = path.join(fakeRepo, "src", "account-gateway", "badConfigBypass.ts");
    fs.mkdirSync(path.dirname(badFile), { recursive: true });

    // RED: 3 distinct bypass violations outside allowed layers
    fs.writeFileSync(
      badFile,
      [
        `import path from "node:path";`,
        `import { createModuleStorage } from "../infra/gateway/moduleStorage";`,
        `import { commitUnifiedConfig } from "../infra/config/unifiedConfigStore";`,
        `export function badBypass(dir: string) {`,
        `  const st = createModuleStorage(dir, "config");`,
        `  const p = path.join(dir, "modules", "config", "CURRENT.json");`,
        `  return [st, p, commitUnifiedConfig];`,
        `}`,
      ].join("\n"),
    );

    const redResult = runVerifyArch(fakeRepo, ["--only=unified-config-single-writer"]);
    expect(redResult.ok).toBe(false);
    const details = redResult.violations.map((v: { detail: string }) => v.detail);
    expect(details.some((d: string) => d.includes('createModuleStorage(..., "config")'))).toBe(true);
    expect(details.some((d: string) => d.includes("construct filesystem paths into modules/config"))).toBe(true);
    expect(details.some((d: string) => d.includes('import or call "commitUnifiedConfig"'))).toBe(true);

    // GREEN: strictly read-only import of unifiedConfigStore passes cleanly
    fs.writeFileSync(
      badFile,
      [
        `import { readCommittedUnifiedConfig } from "../infra/config/unifiedConfigStore";`,
        `export function cleanRead(dir: string) {`,
        `  return readCommittedUnifiedConfig(dir).domains.permissions;`,
        `}`,
      ].join("\n"),
    );

    const greenResult = runVerifyArch(fakeRepo, ["--only=unified-config-single-writer"]);
    expect(greenResult.ok).toBe(true);
    expect(greenResult.violations).toEqual([]);
  });
});
