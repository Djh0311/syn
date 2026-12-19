import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearLiveFeedCaches,
  liveFeed,
} from "../src/adapters/legacy-magpie/liveFeed";
import {
  clearRouterProjectionCaches,
  readRouterMetadata,
  readRouterMetadataWithStatus,
} from "../src/adapters/legacy-magpie/routerStateProjection";
import { FileProjectionCache } from "../src/infra/fileProjectionCache";
import { createUxSensorStore } from "../src/infra/uxSensorStore";
import { createBlackboxLogger } from "../src/shared/blackbox";
import { MemoryState } from "../src/shared/protocol";
import { sanitizeSentryEvent } from "../src/shared/sentrySanitize";
import { parseUxSensorEvent } from "../src/shared/uxSensorSchema";
// @ts-expect-error untyped mjs script
import { acquireMigrationLockDir, isProcessAlive, patchNativePython } from "../scripts/switch-lenny-native-patches.mjs";
// @ts-expect-error untyped mjs script
import { dryRunSelector } from "../scripts/patch-account-strategy.mjs";
import { syntheticLenny } from "./fixtures/m57b-synthetic-lenny";

const tempDirs: string[] = [];
function makeTempDir(prefix = "syn-v028-s1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearLiveFeedCaches();
  clearRouterProjectionCaches();
  vi.restoreAllMocks();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.2.8-S1 Infra, Scripts & Adapters Hardening", () => {
  it("F-037: unified PID-liveness lock never steals live locks (>30s), recovers dead PID locks, and supports --dry-run", async () => {
    const dir = makeTempDir();

    // 1) Shared acquireMigrationLockDir never steals a live PID lock even if startedAt is 1 hour old
    const lockDir = path.join(dir, ".syn-test.lock");
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: process.pid, token: "live-tok", startedAt: Date.now() - 3_600_000 }),
      { mode: 0o600 },
    );
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(() => acquireMigrationLockDir({ lockDir, lockLabel: "测试锁" })).toThrow(/活动进程/);
    expect(fs.existsSync(lockDir)).toBe(true);

    // Dead PID lock IS recovered cleanly
    const child = spawn(process.execPath, ["-e", ""]);
    const deadPid = child.pid!;
    await once(child, "close");
    fs.writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: deadPid, token: "dead-tok", startedAt: Date.now() - 3_600_000 }),
      { mode: 0o600 },
    );
    const release = acquireMigrationLockDir({ lockDir, lockLabel: "测试锁" });
    expect(JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")).pid).toBe(process.pid);
    release();
    expect(fs.existsSync(lockDir)).toBe(false);

    // 2) switch-lenny-entries.mjs NEVER unlinks a live lock after 30s
    const lennyRoot = path.join(dir, "lenny");
    const cfg = path.join(dir, "config");
    const binStub = path.join(dir, "bin-stub");
    fs.mkdirSync(binStub, { recursive: true });
    fs.writeFileSync(path.join(binStub, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    for (const d of ["official-codex", "plugins"]) fs.mkdirSync(path.join(cfg, d), { recursive: true });
    fs.writeFileSync(path.join(cfg, "providers.json"), "{}");
    const piFile = path.join(lennyRoot, "bin/lenny-pi-acp");
    fs.mkdirSync(path.dirname(piFile), { recursive: true });
    fs.writeFileSync(piFile, "#!/bin/sh\nexec node \"$@\"\n", { mode: 0o750 });
    const entryLock = path.join(lennyRoot, ".syn-entry-switch.lock");
    fs.writeFileSync(entryLock, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 120_000 }), { mode: 0o600 });
    expect(() =>
      execFileSync(
        process.execPath,
        [
          "scripts/switch-lenny-entries.mjs",
          "--mode",
          "syn",
          "--entries",
          "pi",
          "--lenny-home",
          lennyRoot,
          "--config-home",
          cfg,
        ],
        {
          stdio: "pipe",
          env: { ...process.env, PATH: binStub + path.delimiter + (process.env.PATH ?? "") },
        },
      ),
    ).toThrow(/already locked/);
    expect(fs.existsSync(entryLock)).toBe(true);

    // 3) patch-account-strategy.mjs --dry-run performs read-only check without writing backups/receipts
    const stratDir = path.join(dir, "strategy");
    const backupsDir = path.join(dir, "strat-backups");
    fs.mkdirSync(stratDir, { recursive: true });
    const stratFile = path.join(stratDir, "account_strategy.py");
    fs.copyFileSync(path.resolve("tests/fixtures/v025/account_strategy_7a58.py"), stratFile);
    const beforeBytes = fs.readFileSync(stratFile);

    const dryJson = JSON.parse(
      execFileSync(process.execPath, ["scripts/patch-account-strategy.mjs", stratFile, backupsDir, "--dry-run"], {
        encoding: "utf8",
      }),
    );
    expect(dryJson).toMatchObject({ dryRun: true, mode: "apply", state: "pending" });
    expect(fs.readFileSync(stratFile)).toEqual(beforeBytes);
    expect(fs.existsSync(backupsDir)).toBe(false);
    expect(dryRunSelector(stratFile, backupsDir)).toMatchObject({ dryRun: true, state: "pending" });
  });

  it("F-037: Python shim stderr explicitly logs RuntimeError messages when _syn_kept or _syn_agy_sync_access fails", () => {
    const patchedPy = patchNativePython("adapters/agy/magpie_accounts.py", syntheticLenny["adapters/agy/magpie_accounts.py"]);
    const script = [
      "import io, sys",
      "buf = io.StringIO()",
      "sys.stderr = buf",
      "ns = {}",
      `exec(${JSON.stringify(patchedPy)}, ns)`,
      "def fail_json(*a, **kw): raise RuntimeError('upstream-err-503')",
      "ns['_syn_json'] = fail_json",
      "assert ns['_syn_kept']() == []",
      "assert ns['_syn_agy_sync_access']('a@b.c', 1, 'fp', 'tok', 9999999999) is False",
      "err = buf.getvalue()",
      "assert '_syn_kept failed: upstream-err-503' in err, err",
      "assert '_syn_agy_sync_access failed: upstream-err-503' in err, err",
    ].join("\n");
    execFileSync("python3", ["-c", script], { stdio: "pipe" });
  });

  it("F-061: fileProjectionCache exposes mtimeMs as observedAt, liveFeed counts corruptLines, and routerStateProjection returns structured drift codes", () => {
    const dir = makeTempDir();
    const configHome = path.join(dir, "magpie");
    const stateDir = path.join(dir, "account-gateway");
    fs.mkdirSync(path.join(configHome, "official-agy"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // 1) FileProjectionCache observedAt === stat.mtimeMs
    const projFile = path.join(dir, "sample.json");
    fs.writeFileSync(projFile, JSON.stringify({ ok: 1 }));
    const mtimeMs = fs.statSync(projFile).mtimeMs;
    const cache = new FileProjectionCache<{ ok: number }>();
    const metaEntry = cache.getOrProjectWithMeta(projFile, (b) => JSON.parse(b.toString("utf8")));
    expect(metaEntry?.value).toEqual({ ok: 1 });
    expect(metaEntry?.observedAt).toBe(mtimeMs);
    expect(cache.getObservedAt(projFile)).toBe(mtimeMs);

    // 2) liveFeed counts corrupt JSONL rows instead of silently dropping them
    const eventsFile = path.join(configHome, "official-agy", "router_events.jsonl");
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      eventsFile,
      [
        JSON.stringify({ at: nowIso, model: "gemini", to_email: "good@example.test" }),
        "{broken-json-line",
        "12345",
        JSON.stringify({ at: nowIso, model: "claude", to_email: "good2@example.test" }),
      ].join("\n") + "\n",
    );
    const feed = liveFeed(configHome, stateDir);
    expect(feed.events).toHaveLength(2);
    expect(feed.corruptLines).toBe(2);
    // Snapshot cache preserves corruptLines too
    expect(liveFeed(configHome, stateDir).corruptLines).toBe(2);

    // 3) routerStateProjection structured error codes on structural drift / corrupt JSON / missing
    expect(readRouterMetadataWithStatus(configHome)).toMatchObject({
      ok: true,
      degraded: false,
      code: "ROUTER_STATE_MISSING",
      metadata: undefined,
    });

    const routerFile = path.join(configHome, "official-agy", "router_state.json");
    fs.writeFileSync(routerFile, "[]");
    const arrayDrift = readRouterMetadataWithStatus(configHome);
    expect(arrayDrift.ok).toBe(false);
    expect(arrayDrift.degraded).toBe(true);
    expect(arrayDrift.code).toBe("ROUTER_STATE_STRUCTURAL_DRIFT");
    expect(typeof arrayDrift.observedAt).toBe("number");
    expect(readRouterMetadata(configHome)).toBeUndefined();

    fs.writeFileSync(routerFile, JSON.stringify({ session_accounts: ["bad-array"] }));
    clearRouterProjectionCaches();
    expect(readRouterMetadataWithStatus(configHome)).toMatchObject({
      ok: false,
      degraded: true,
      code: "ROUTER_STATE_STRUCTURAL_DRIFT",
    });

    fs.writeFileSync(routerFile, "{corrupt-json");
    clearRouterProjectionCaches();
    expect(readRouterMetadataWithStatus(configHome)).toMatchObject({
      ok: false,
      degraded: true,
      code: "ROUTER_STATE_CORRUPT_JSON",
    });

    fs.writeFileSync(routerFile, JSON.stringify({ session_accounts: { s1: "u@example.test" } }));
    clearRouterProjectionCaches();
    const validRouter = readRouterMetadataWithStatus(configHome);
    expect(validRouter.ok).toBe(true);
    expect(validRouter.degraded).toBe(false);
    expect(validRouter.observedAt).toBe(fs.statSync(routerFile).mtimeMs);
    expect(validRouter.metadata?.session_accounts?.s1).toBe("u@example.test");
  });

  it("F-080: recordAcpReplay aligns with UxSensorEventSchema, sentrySanitize preserves ts_iso crash events, and log rotation tolerates ENOENT races", () => {
    const dir = makeTempDir();

    // 1) recordAcpReplay produces valid UxSensorEventSchema rows
    const store = createUxSensorStore({ dataDir: dir });
    const replayRes = store.recordAcpReplay();
    expect(replayRes).toEqual({ written: 1, rejected: 0 });
    const rawLine = fs.readFileSync(path.join(dir, "logs/ux-friction.jsonl"), "utf8").trim();
    const parsedReplay = parseUxSensorEvent(JSON.parse(rawLine));
    expect(parsedReplay.kind).toBe("acp_history_replay");

    // 2) sentrySanitize preserves crash events containing generic `ts_iso` or unrelated `kind: "sync"`
    const crashWithTs = sanitizeSentryEvent({
      message: "worker crashed",
      extra: {
        ts_iso: "2026-12-07T12:00:00.000Z",
        kind: "sync",
        detail: JSON.stringify({ ts_iso: "2026-12-07T12:00:00.000Z", status: "failed" }),
      },
    });
    expect(crashWithTs).not.toBeNull();
    expect(crashWithTs?.message).toBe("worker crashed");

    // Exact ux-sensor envelope IS still dropped
    expect(
      sanitizeSentryEvent({
        message: JSON.stringify({
          ts_iso: "2026-12-07T12:00:00.000Z",
          kind: "sync",
          viewport: { w: 1280, h: 720, dpr: 1 },
        }),
      }),
    ).toBeNull();
    expect(
      sanitizeSentryEvent({
        message: JSON.stringify({ ts_iso: "2026-12-07T12:00:00.000Z", kind: "acp_history_replay" }),
      }),
    ).toBeNull();

    // 3) Concurrent renameSync ENOENT race during rotation does not throw or drop log writes
    const rotDir = makeTempDir("syn-rot-race-");
    const rotStore = createUxSensorStore({ dataDir: rotDir, maxBytes: 80, maxFiles: 3 });
    rotStore.recordAcpReplay();
    const bb = createBlackboxLogger({ name: "crashes", dataDir: rotDir, maxBytes: 80, maxFiles: 3 });
    bb.write("error", "initial crash entry padding to exceed 80 bytes threshold easily");

    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("ENOENT: concurrent rotator moved file"), { code: "ENOENT" });
    });
    try {
      expect(() => rotStore.recordAcpReplay()).not.toThrow();
      expect(() => bb.write("error", "surviving-crash-entry")).not.toThrow();
    } finally {
      renameSpy.mockImplementation(origRename);
    }
    expect(fs.readFileSync(path.join(rotDir, "logs/crashes.log"), "utf8")).toContain("surviving-crash-entry");
  });

  it("Protocol MemoryState accepts omitted proposals with default([])", () => {
    const parsed = MemoryState.parse({
      startupContext: {
        docPath: "我是谁.md",
        label: "我是谁（精简版）",
        charCount: 0,
        content: "",
        fullContent: "",
        verificationHint: "verify",
        promptBlock: "block",
        includesProjectCards: false,
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      history: [],
      dailyState: null,
    });
    expect(parsed.proposals).toEqual([]);
  });
});
