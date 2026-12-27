import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publicField } from "./gateway/publicField";
import { assertKbDirectWriteAllowed, RedlineBlockedError } from "./gateway/redlineGate";
import { annotateModelCatalog, isStale } from "./gateway/ssot";
import { quotaSources } from "./gateway/quotas";
import { engineView } from "./gateway/routing";
import { trayThreadsFromSnapshot } from "../shared/contracts/tray";
import {
  GatewayRuntimeSettingsError,
  isGatewayReadOnly,
  loadGatewayRuntimeSettings,
  loadGatewayRuntimeSettingsWithStatus,
} from "./gateway/runtimeSettings";
import { GatewayStorageReadError, read as readGatewayJson } from "./gateway/storage";
import {
  AsyncLockCallbackError,
  BoundedFileLockBusyError,
  createModuleStorage,
  listModuleDirs,
  withBoundedFileLock,
  withModuleFileLock,
} from "./gateway/moduleStorage";
import {
  GavelGate,
  GavelRequiredError,
  HIGH_RISK_SERVICE_RE,
  PROTECTED_ASSET_RE,
  accountCutoverSummary,
  assertNotKillingPoracodeHost,
  digestArgs,
  evaluateOperationalGavel,
  evaluateOpsServiceGavel,
  isKillingPoracodeHost,
  isReadOnlyCommand,
  withGovernanceLock,
} from "./gateway/gavelGate";
import { readSelector, updateSelector } from "./gateway/selector";
import { addTombstone, readTombstones } from "../adapters/legacy-magpie/tombstones";
import type { KernelSnapshot } from "../shared/protocol";

const tempDirs: string[] = [];
function makeTempDir(prefix = "syn-s1-infra-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("S1-0 L2 Infra Fixes", () => {
  it("F-006: publicField preserves https URLs and prose error codes while stripping control chars", () => {
    expect(publicField("https://docs.example.com/auth")).toBe("https://docs.example.com/auth");
    expect(publicField("upstream returned code 404")).toBe("upstream returned code 404");
    expect(publicField("bad\nline")).toBeNull();
    expect(publicField("sk-proj-abcdefghijklmnopqrstuvwxyz012345")).toBe("[REDACTED]");
  });

  it("F-013: redlineGate protects only 体检.md and 想法台账.md, unlocking 我是谁.md", () => {
    expect(() => assertKbDirectWriteAllowed("体检.md")).toThrow(RedlineBlockedError);
    expect(() => assertKbDirectWriteAllowed("01-精华层/想法台账.md")).toThrow(RedlineBlockedError);
    expect(() => assertKbDirectWriteAllowed("我是谁.md")).not.toThrow();
    expect(() => assertKbDirectWriteAllowed("教训.md")).not.toThrow();
    expect(() => assertKbDirectWriteAllowed("总览.md")).not.toThrow();
    expect(() => assertKbDirectWriteAllowed("工作流.md")).not.toThrow();
  });

  it("F-048/F-084: preserves -ultra/-max models, applies 45m/75m budgets, marks stale sources explicitly, and keeps routing state & tray errors", () => {
    const models = annotateModelCatalog([
      { modelId: "qwen-max", name: "Qwen Max" },
      { modelId: "gemini-ultra", name: "Gemini Ultra" },
      { modelId: "claude-opus-4-max", name: "Claude Opus 4 Max" },
    ]);
    expect(models.map((m) => m.familyId)).toEqual(["qwen-max", "gemini-ultra", "claude-opus-4-max"]);
    expect(models.every((m) => m.variantEffort === undefined)).toBe(true);

    // [旧预期：cursor 为 plugin(75m) → 新预期：Batch 3 切原生后 cursor 为 native(45m)，warp 保持 plugin(75m) → 依据：Delivery 4]
    const fiftyMinAgo = new Date(Date.now() - 50 * 60_000).toISOString();
    expect(isStale(fiftyMinAgo, "agy")).toBe(true);
    expect(isStale(fiftyMinAgo, "cursor")).toBe(true);
    expect(isStale(fiftyMinAgo, "warp")).toBe(false);

    // When all measurable accounts in a source are stale, keep values AND explicitly mark stale: true
    const sources = quotaSources(
      [
        {
          agent: "codex",
          user: "stale@example.test",
          plan: "Pro",
          on: true,
          readAt: fiftyMinAgo,
          windows: [{ name: "7 days", remainingPct: 62, resetsAt: "2030-01-01T00:00:00Z" }],
        },
      ],
      [],
    );
    const codex = sources.find((s) => s.id === "codex")!;
    expect(codex.stale).toBe(true);
    expect(codex.readAt).toBe(fiftyMinAgo);
    expect(codex.remainingPct).toBe(62);

    // routing.ts preserves last known state ("ready") alongside stale: true instead of overwriting to "unknown"
    const routed = engineView(
      false,
      { accounts: [{ email: "stale@example.test", readAt: fiftyMinAgo, windows: [{ name: "7 days", remainingPct: 62 }] }] },
      {},
      "",
      [],
      [],
    );
    expect(routed.accounts[0].stale).toBe(true);
    expect(routed.accounts[0].state).toBe("ready");

    // tray.ts retains unresolved error threads older than 24h
    const now = Date.now();
    const snapshot = {
      epoch: "e1",
      seq: 1,
      machine: { machineId: "m1", hostname: "h1", displayName: "M1", osKind: "linux" },
      pendingApprovals: [],
      threads: [
        {
          threadId: "old-err",
          projectId: "p1",
          title: "Old Unresolved Error",
          entryId: "codex",
          status: "error",
          archived: false,
          createdAt: new Date(now - 90_000_000).toISOString(),
          updatedAt: new Date(now - 90_000_000).toISOString(),
          lastActivityAt: new Date(now - 90_000_000).toISOString(),
        },
      ],
    } as unknown as KernelSnapshot;
    expect(trayThreadsFromSnapshot(snapshot, now)).toHaveLength(1);
  });

  it("F-075: runtimeSettings & storage fail closed on corrupt JSON instead of returning {} and disabling readOnlyMode", () => {
    const dir = makeTempDir();
    expect(loadGatewayRuntimeSettings(dir)).toEqual({});
    expect(isGatewayReadOnly(dir)).toBe(false);

    fs.writeFileSync(path.join(dir, "settings.json"), '{"readOnlyMode": true, bad json');
    expect(() => loadGatewayRuntimeSettings(dir)).toThrow(GatewayRuntimeSettingsError);
    try {
      loadGatewayRuntimeSettings(dir);
    } catch (err) {
      expect((err as GatewayRuntimeSettingsError).code).toBe("SETTINGS_CORRUPT_JSON");
      expect((err as GatewayRuntimeSettingsError).failClosedReadOnly).toBe(true);
    }
    expect(isGatewayReadOnly(dir)).toBe(true);

    const dataFile = path.join(dir, "state.json");
    expect(readGatewayJson(path.join(dir, "missing.json"), { ok: true })).toEqual({ ok: true });
    fs.writeFileSync(dataFile, "{broken");
    expect(() => readGatewayJson(dataFile, {})).toThrow(GatewayStorageReadError);
  });

  it("v0.2.8-S1: runtimeSettings normalizes legacy magpie/hybrid gatewayBackend to own and flags invalid values", () => {
    const dir = makeTempDir();
    for (const legacyMode of ["magpie", "hybrid", "own"]) {
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ gatewayBackend: legacyMode }));
      const res = loadGatewayRuntimeSettingsWithStatus(dir);
      expect(res.ok).toBe(true);
      expect(res.invalidFields).toEqual([]);
      expect(res.settings.gatewayBackend).toBe("own");
    }
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ gatewayBackend: "unknown-mode" }));
    const invalidRes = loadGatewayRuntimeSettingsWithStatus(dir);
    expect(invalidRes.ok).toBe(true);
    expect(invalidRes.invalidFields).toEqual(["gatewayBackend"]);
    expect(invalidRes.settings.gatewayBackend).toBeUndefined();
  });

  it("v0.2.8-S1 (F-086): listModuleDirs and unified L2 GavelGate + operational rules work canonically", () => {
    const dir = makeTempDir();
    expect(listModuleDirs(dir)).toEqual([]);
    createModuleStorage(dir, "beta").ensure();
    createModuleStorage(dir, "alpha").ensure();
    fs.mkdirSync(path.join(dir, "modules", "INVALID_UPPER"), { recursive: true });
    expect(listModuleDirs(dir)).toEqual(["alpha", "beta"]);

    const gate = new GavelGate(dir);
    const req = gate.requestTicket({
      capabilityId: "ops_service_action",
      category: "architecture_or_service_switch",
      caller: "agent",
      summary: "restart test",
      args: { target: "syn-kernel", action: "restart" },
    });
    expect(gate.getTicket(req.id)?.status).toBe("pending");
    expect(gate.listTickets({ status: "pending" })).toHaveLength(1);
    const err = new GavelRequiredError(req);
    expect(err.code).toBe("GAVEL_REQUIRED");

    gate.confirmTicket(req.id, "user");
    const consumed = gate.consumeConfirmedTicket(req.id, {
      capabilityId: "ops_service_action",
      argsDigest: digestArgs({ target: "syn-kernel", action: "restart" }),
      caller: "agent",
      category: "architecture_or_service_switch",
    });
    expect(consumed.status).toBe("consumed");

    const rej = gate.requestTicket({
      capabilityId: "kb_write",
      category: "identity_or_rules",
      caller: "agent",
      summary: "reject test",
      args: { relPath: "体检.md" },
    });
    expect(gate.rejectTicket(rej.id, "user", "no").status).toBe("rejected");

    const govStorage = createModuleStorage(dir, "governance");
    expect(withGovernanceLock(govStorage, "gavel.json", () => "locked-ok")).toBe("locked-ok");

    expect(accountCutoverSummary("gateway_accounts_migrate_rollback", "codex", "rollback")).toContain("须先停 Magpie");
    expect(isReadOnlyCommand("git status")).toBe(true);
    expect(isKillingPoracodeHost("taskkill /IM Poracode.exe /F")).toBe(true);
    expect(() => assertNotKillingPoracodeHost("pkill -9 poracode")).toThrow();
    expect(
      evaluateOperationalGavel({
        mutating: true,
        command: "systemctl restart my-core-svc",
        protectedServices: ["my-core-svc"],
      })?.category,
    ).toBe("architecture_or_service_switch");
    expect(
      evaluateOpsServiceGavel({
        host: "wsl",
        source: "ops",
        target: "my-biz-prod",
        action: "restart",
        businessContainerPatterns: ["my-biz-prod"],
      })?.category,
    ).toBe("architecture_or_service_switch");
    expect(PROTECTED_ASSET_RE.test("ordinary-app")).toBe(false);
    expect(HIGH_RISK_SERVICE_RE.test("syn-kernel")).toBe(true);
    expect(HIGH_RISK_SERVICE_RE.test("clash-meta")).toBe(true);
  });

  it("F-023: withModuleFileLock forbids async callbacks (compile-time + runtime), uses bounded wait, and never breaks live-PID locks", () => {
    const dir = makeTempDir();
    const storage = createModuleStorage(dir, "testmod");
    storage.ensure();

    // Compile-time check: async callback MUST be rejected by TypeScript
    if (false as boolean) {
      // @ts-expect-error async callback is forbidden by SyncLockCallback
      withModuleFileLock(storage, "data.json", async () => 123);
    }

    // Runtime check: returning a Promise/thenable throws AsyncLockCallbackError and releases lock
    expect(() =>
      withModuleFileLock(
        storage,
        "data.json",
        (() => Promise.resolve("oops")) as unknown as () => string,
      ),
    ).toThrow(AsyncLockCallbackError);
    expect(fs.existsSync(storage.resolve("data.json.lock"))).toBe(false);

    // Live-PID lock held > 30s must NOT be broken as stale, and bounded wait must fail fast
    const lockPath = storage.resolve("live.json.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "live-holder", createdAt: Date.now() - 60_000 }),
      { mode: 0o600 },
    );
    const t0 = Date.now();
    expect(() =>
      withBoundedFileLock(lockPath, () => "should-not-run", { maxWaitMs: 30 }),
    ).toThrow(BoundedFileLockBusyError);
    expect(Date.now() - t0).toBeLessThan(400);
    expect(fs.existsSync(lockPath)).toBe(true);

    // Dead-PID lock (ESRCH) IS cleanly recovered
    const deadLockPath = storage.resolve("dead.json.lock");
    fs.writeFileSync(
      deadLockPath,
      JSON.stringify({ pid: 999999, token: "dead-holder", createdAt: Date.now() }),
      { mode: 0o600 },
    );
    const result = withBoundedFileLock(
      deadLockPath,
      () => "recovered",
      { maxWaitMs: 30, isPidAlive: () => false },
    );
    expect(result).toBe("recovered");
    expect(fs.existsSync(deadLockPath)).toBe(false);
  });

  it("F-022: GavelGate redeems via bounded lock, tombstones sync recovery backup, and selector bounds backup count", () => {
    const dir = makeTempDir();
    const storage = createModuleStorage(dir, "governance");
    const input = { provider: "codex", accountId: "a@example.com" };
    const target = "http://127.0.0.1:3460";
    const ticketId = "tkt-1";
    storage.writeJson("gavel.json", [
      {
        id: ticketId,
        capabilityId: "gateway_account_delete",
        caller: "desktop",
        category: "destructive_delete",
        argsDigest: digestArgs({ input, bind: { poolRemoved: true, target } }),
        summary: "delete",
        argsPreview: "{}",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        status: "consumed",
      },
    ]);
    const gate = new GavelGate(dir);
    gate.redeemConsumedAccountDelete(ticketId, input, target);
    expect(() => gate.redeemConsumedAccountDelete(ticketId, input, target)).toThrow(/票据/);

    // Tombstone write refreshes latest-selector.json so recovery after primary deletion preserves tombstones
    addTombstone(dir, "devin", "deleted@example.com");
    const primaryFile = path.join(dir, "modules/account-gateway/selector-overrides.json");
    fs.rmSync(primaryFile);
    const recovered = readSelector(dir);
    expect(recovered.tombstones?.devin).toContain("deleted@example.com");
    expect(readTombstones(path.join(dir, "gateway/backups/latest-selector.json"))).toEqual({
      devin: ["deleted@example.com"],
    });

    // Bounded backups: 25 updates leave at most 20 timestamped backup files
    const dir2 = makeTempDir("syn-selector-backups-");
    for (let i = 0; i < 25; i++) {
      updateSelector(dir2, (s) => {
        s.order.codex = [`acct-${i}@example.com`];
      });
    }
    const backups = fs
      .readdirSync(path.join(dir2, "gateway/backups"))
      .filter((n) => /^\d+-.*\.json$/.test(n));
    expect(backups.length).toBeLessThanOrEqual(20);
  });

  it("F-099: verify-arch enforces L4 shells, external-bridges allowlist, scripts boundaries, and redlines", async () => {
    // @ts-expect-error verify-arch.mjs is untyped JS module
    const { runVerifyArch } = await import("../../scripts/verify-arch.mjs");
    const real = runVerifyArch(process.cwd());
    expect(real.ok).toBe(true);
    expect(real.rules).toContain("l4-shells");
    expect(real.rules).toContain("scripts");

    const repo = makeTempDir("syn-arch-fixture-");
    for (const sub of ["src/shared", "src/adapters/external-bridges", "src/kernel", "src/main", "scripts"]) {
      fs.mkdirSync(path.join(repo, sub), { recursive: true });
    }
    fs.writeFileSync(path.join(repo, "src/shared/protocol.ts"), "export const PROTOCOL_VERSION = 1;\n");
    fs.copyFileSync(
      path.resolve(process.cwd(), "src/shared/renewalOwnership.ts"),
      path.join(repo, "src/shared/renewalOwnership.ts"),
    );
    fs.writeFileSync(
      path.join(repo, "src/kernel/db.ts"),
      [
        "export const CURRENT_DB_SCHEMA_VERSION = 1;",
        ...Array.from({ length: 8 }, (_, i) => `CREATE TABLE IF NOT EXISTS t${i}(id TEXT);`),
      ].join("\n"),
    );
    expect(runVerifyArch(repo).ok).toBe(true);

    // 1. L4 shell src/main importing src/kernel must fail l4-shells
    fs.writeFileSync(path.join(repo, "src/main/bad.ts"), 'import { x } from "../kernel/db";\nexport const y = x;\n');
    const mainRes = runVerifyArch(repo, ["--only=l4-shells"]);
    expect(mainRes.ok).toBe(false);
    expect(mainRes.violations[0].rule).toBe("l4-shells");
    fs.rmSync(path.join(repo, "src/main/bad.ts"));

    // 2. external-bridges importing unallowlisted script must fail l1
    fs.writeFileSync(
      path.join(repo, "src/adapters/external-bridges/bad.ts"),
      'import { a } from "../../../scripts/unapproved.mjs";\nexport const b = a;\n',
    );
    const l1Res = runVerifyArch(repo, ["--only=l1"]);
    expect(l1Res.ok).toBe(false);
    expect(l1Res.violations[0].rule).toBe("l1");
    fs.rmSync(path.join(repo, "src/adapters/external-bridges/bad.ts"));

    // 3. non-harness script importing src/kernel must fail scripts
    fs.writeFileSync(
      path.join(repo, "scripts/bad-helper.mjs"),
      'import { z } from "../src/kernel/db.ts";\nconsole.log(z);\n',
    );
    const scriptsRes = runVerifyArch(repo, ["--only=scripts"]);
    expect(scriptsRes.ok).toBe(false);
    expect(scriptsRes.violations[0].rule).toBe("scripts");
    fs.rmSync(path.join(repo, "scripts/bad-helper.mjs"));

    // 4. db.ts table count != 8 must fail redlines
    fs.writeFileSync(
      path.join(repo, "src/kernel/db.ts"),
      "export const CURRENT_DB_SCHEMA_VERSION = 1;\nCREATE TABLE IF NOT EXISTS t0(id TEXT);\n",
    );
    const redlineRes = runVerifyArch(repo, ["--only=redlines"]);
    expect(redlineRes.ok).toBe(false);
    expect(redlineRes.violations[0].detail).toContain("8 tables");

    // 5. no-voice must reject getUserMedia / MediaRecorder in src/** non-test files while allowing scripts/verify-*.mjs
    fs.mkdirSync(path.join(repo, "src/renderer"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/renderer/mic.ts"),
      "export async function startMic() { return navigator.mediaDevices.getUserMedia({ audio: true }); }\n",
    );
    const voiceMediaRes = runVerifyArch(repo, ["--only=no-voice"]);
    expect(voiceMediaRes.ok).toBe(false);
    expect(voiceMediaRes.violations[0].rule).toBe("no-voice");
    fs.rmSync(path.join(repo, "src/renderer/mic.ts"));

    fs.writeFileSync(
      path.join(repo, "src/renderer/rec.ts"),
      "export function mkRec(stream: MediaStream) { return new MediaRecorder(stream); }\n",
    );
    const recorderRes = runVerifyArch(repo, ["--only=no-voice"]);
    expect(recorderRes.ok).toBe(false);
    expect(recorderRes.violations[0].rule).toBe("no-voice");
    fs.rmSync(path.join(repo, "src/renderer/rec.ts"));

    fs.writeFileSync(
      path.join(repo, "scripts/verify-fixture.mjs"),
      "const mock = { getUserMedia: async () => null, MediaRecorder: class {} };\nexport default mock;\n",
    );
    expect(runVerifyArch(repo, ["--only=no-voice"]).ok).toBe(true);
    fs.rmSync(path.join(repo, "scripts/verify-fixture.mjs"));
  });
});
