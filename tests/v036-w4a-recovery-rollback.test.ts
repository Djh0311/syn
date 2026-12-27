import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { IndexDb } from "../src/kernel/db";
import { getBackupStatus, restoreBackup, runIncrementalBackup } from "../src/kernel/backup";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { migrateLegacyDistillFiles } from "../src/kernel/memory/legacyDistillMigration";
import {
  applyApiKeyProvidersSyncBundle,
  applyMcpVaultSyncBundle,
  readApiKeyProviderStoreSnapshot,
  readMcpVaultStoreSnapshot,
} from "../src/infra/gateway/credentialBundleOwner";
import {
  adoptDesktopBaseline,
  applyDesktopPair,
  buildDesktopPairManifest,
  desktopBackupsRoot,
  desktopInstallRecoveryDir,
  desktopStatePath,
  readDesktopUpgradeState,
  rollbackDesktopPair,
  verifyAsarIntegrity,
} from "../src/shared/desktopUpgrade";
import { createDesktopUpgradeTracker } from "../src/shared/desktopUpgradeStateMachine";
import { evaluateDesktopBoot, executeSafeModeRollback } from "../src/main/safeMode";
import {
  candidatePiFile,
  detectPiGatewayMigration,
  finishPiGatewayMigration,
  patchPiAdapter,
  patchPiLauncher,
  preparePiGatewayMigration,
} from "../scripts/switch-lenny-entries.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const V036_KERNEL_CJS = path.resolve(
  process.env.SYN_V036_KERNEL_CJS || path.join(REPO_ROOT, "dist/main/kernel.cjs"),
);
const V035_KERNEL_CANDIDATES = [
  path.join(REPO_ROOT, "../v035-s2/dist/main/kernel.cjs"),
  path.join(REPO_ROOT, "../syn-v2-wt/v035-s3/dist/main/kernel.cjs"),
];
const V035_KERNEL_CJS = path.resolve(
  process.env.SYN_V035_KERNEL_CJS ||
    V035_KERNEL_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ||
    V035_KERNEL_CANDIDATES[0]!,
);
const DEFAULT_RESULTS_PATH = "";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const sha256File = (file: string) => sha256(fs.readFileSync(file));

interface DrillRecord {
  drill: string;
  passed: boolean;
  durationMs: number;
  assertions: Record<string, unknown>;
}

const drillResults: DrillRecord[] = [];
const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getUnusedPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function getGuaranteedDeadPid(): Promise<number> {
  const candidate = 999999;
  try {
    process.kill(candidate, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return candidate;
  }
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

function buildSyntheticAsar(entries: Record<string, string | Buffer>): Buffer {
  const payloadParts: Buffer[] = [];
  let offset = 0;
  const rootFiles: Record<string, unknown> = {};
  for (const [relPath, raw] of Object.entries(entries)) {
    const content = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const segments = relPath.split("/").filter(Boolean);
    let cursor = rootFiles;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!cursor[seg]) cursor[seg] = { files: {} };
      cursor = (cursor[seg] as { files: Record<string, unknown> }).files;
    }
    const leaf = segments[segments.length - 1];
    const hash = sha256(content);
    cursor[leaf] = {
      size: content.length,
      offset: String(offset),
      integrity: { algorithm: "SHA256", hash, blockSize: 4194304, blocks: [hash] },
    };
    payloadParts.push(content);
    offset += content.length;
  }
  const headerJson = Buffer.from(JSON.stringify({ files: rootFiles }), "utf8");
  const headerPicklePayloadSize = 4 + headerJson.length;
  const paddedPayloadSize = Math.ceil(headerPicklePayloadSize / 4) * 4;
  const headerSize = 4 + paddedPayloadSize;
  const headerBuf = Buffer.alloc(8 + headerSize);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerSize, 4);
  headerBuf.writeUInt32LE(headerPicklePayloadSize, 8);
  headerBuf.writeUInt32LE(headerJson.length, 12);
  headerJson.copy(headerBuf, 16);
  return Buffer.concat([headerBuf, ...payloadParts]);
}

function writeDesktopBundle(dir: string, version: string, opts: { writeManifest?: boolean } = {}) {
  const exeName = "syn-v2.exe";
  fs.mkdirSync(path.join(dir, "resources", "app.asar.unpacked", "native"), { recursive: true });
  fs.writeFileSync(path.join(dir, exeName), Buffer.from(`MZ-SYN-EXE-${version}-${"X".repeat(64)}`), { mode: 0o755 });
  const asar = buildSyntheticAsar({
    "package.json": JSON.stringify({ name: "syn-v2", version }),
    "dist/main/main.cjs": `// syn main ${version}`,
    "dist/renderer/index.html": `<!doctype html><title>Syn ${version}</title>`,
  });
  fs.writeFileSync(path.join(dir, "resources", "app.asar"), asar);
  fs.writeFileSync(path.join(dir, "resources", "app.asar.unpacked", "native", "addon.txt"), `unpacked-${version}`);
  if (opts.writeManifest) {
    const manifest = buildDesktopPairManifest(dir, { version, exeRelPath: exeName });
    fs.writeFileSync(path.join(dir, "desktop-pair-manifest.json"), JSON.stringify(manifest, null, 2));
  }
}

async function spawnKernelProcess(opts: {
  kernelCjsPath: string;
  dataDir: string;
  kbDir: string;
  isolatedHome: string;
  unusedGatewayPort: number;
  unusedMcpPort: number;
}): Promise<{
  child: ChildProcess;
  baseUrl: string;
  token: string;
  stdout: string[];
  stderr: string[];
  stop: () => Promise<void>;
}> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.isolatedHome,
    USERPROFILE: opts.isolatedHome,
    LENNY_HOME: path.join(opts.isolatedHome, ".local", "share", "lenny"),
    MAGPIE_CONFIG_DIR: path.join(opts.isolatedHome, ".config", "magpie"),
    SYN_V2_DATA_DIR: opts.dataDir,
    SYN_V2_KB_DIR: opts.kbDir,
    SYN_SECRET_STORE: "file",
    SYN_OWN_GATEWAY_URL: `http://127.0.0.1:${opts.unusedGatewayPort}`,
    SYN_OWN_MCP_URL: `http://127.0.0.1:${opts.unusedMcpPort}`,
    NODE_ENV: "test",
  };
  delete env.VITEST;

  const child = spawn(
    process.execPath,
    [opts.kernelCjsPath, "--host", "127.0.0.1", "--port", "0", "--data-dir", opts.dataDir],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  activeChildren.add(child);

  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
  child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));

  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Kernel boot timeout (${opts.kernelCjsPath}):\nSTDOUT:\n${stdout.join("")}\nSTDERR:\n${stderr.join("")}`));
    }, 20_000);
    const check = () => {
      const joined = stdout.join("");
      const match = /syn-v2 kernel (http:\/\/[^\s]+)/.exec(joined);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout!.on("data", check);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Kernel exited prematurely (code=${code}, signal=${signal}):\nSTDOUT:\n${stdout.join("")}\nSTDERR:\n${stderr.join("")}`,
        ),
      );
    });
  });

  const token = readLocalCallerToken(opts.dataDir, "cli");
  if (!token) {
    throw new Error(`Missing local cli token in ${opts.dataDir}/auth.json`);
  }

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      activeChildren.delete(child);
      return;
    }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 5000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        activeChildren.delete(child);
        resolve();
      });
      child.kill("SIGTERM");
    });
  };

  return { child, baseUrl, token, stdout, stderr, stop };
}

async function apiJson<T = unknown>(
  baseUrl: string,
  token: string,
  pathname: string,
  init: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (init.auth !== false) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text for error diagnosis
  }
  return { status: res.status, data: parsed as T };
}

afterEach(async () => {
  for (const child of [...activeChildren]) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    activeChildren.delete(child);
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  const reportPath = process.env.SYN_W4A_REPORT_PATH || DEFAULT_RESULTS_PATH;
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(
      reportPath,
      JSON.stringify(
        {
          suite: "tests/v036-w4a-recovery-rollback.test.ts",
          executedAt: new Date().toISOString(),
          allPassed: drillResults.length > 0 && drillResults.every((d) => d.passed),
          drills: drillResults,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }
});

describe("Wave 4A-2 · Recovery, Crash Self-Healing & 0.3.5 Old-Binary Compatibility Drills", () => {
  it("keeps a first-boot Mac recovery copy outside the signed app bundle", () => {
    const root = makeTempDir("syn-v037-mac-backup-");
    const dataDir = path.join(root, "data");
    const installDir = path.join(root, "Syn.app");
    const executable = "Contents/MacOS/syn-v2";
    const archive = "Contents/Resources/app.asar";
    fs.mkdirSync(dataDir);
    fs.mkdirSync(path.dirname(path.join(installDir, executable)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(installDir, archive)), { recursive: true });
    fs.writeFileSync(path.join(installDir, executable), "Syn", { mode: 0o755 });
    fs.writeFileSync(path.join(installDir, archive), buildSyntheticAsar({ "main.js": "startup" }));
    const adopted = adoptDesktopBaseline({ dataDir, installDir, version: "0.3.7" });
    expect(adopted.adopted).toBe(true);
    const state = readDesktopUpgradeState(dataDir, { installDir });
    expect(state.source).toBe("data_dir");
    expect(state.lastGoodBackupId).toBe(adopted.backupId);
    expect(state.backups[0]?.rollbackEligible).toBe(true);
    expect(fs.existsSync(state.recoveryLauncherPath)).toBe(true);
    for (const rel of [executable, archive]) {
      expect(sha256File(path.join(state.backups[0]!.backupDir, rel))).toBe(sha256File(path.join(installDir, rel)));
    }
    expect(fs.readdirSync(installDir)).toEqual(["Contents"]);
  });

  it("Drill 1: Cold Backup -> Catastrophic Data Corruption -> Dry-Run & Restore -> Tampered Backup Rejection", () => {
    const t0 = performance.now();
    const root = makeTempDir("syn-w4a-drill1-");
    const dataDir = path.join(root, "data");
    const projectCwd = path.join(root, "proj-workspace");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(projectCwd, { recursive: true });

    // 1. Populate realistic v0.3.6 dataDir
    const machineId = randomUUID();
    fs.writeFileSync(
      path.join(dataDir, "machine.json"),
      JSON.stringify({ machineId, hostname: "w4a-host", osKind: "linux", displayName: "W4A Host" }),
    );
    const settingsPayload = JSON.stringify({
      theme: "dark",
      locale: "zh-CN",
      defaultPermissionMode: "ask",
      audioChimes: false,
    });
    fs.writeFileSync(path.join(dataDir, "settings.json"), settingsPayload);

    const remoteSecretToken = "syn_remote_super_secret_token_xyz_123456";
    const nodesPayload = [
      {
        nodeId: "local",
        label: "Local Node",
        baseUrl: "http://127.0.0.1:18940",
        isLocal: true,
        token: "",
      },
      {
        nodeId: "remote-mac-01",
        label: "Remote Mac",
        baseUrl: "http://100.64.0.10:18940",
        isLocal: false,
        token: remoteSecretToken,
      },
    ];
    fs.writeFileSync(path.join(dataDir, "nodes.json"), JSON.stringify(nodesPayload));

    // Local-only sensitive files that MUST NEVER be backed up
    fs.mkdirSync(path.join(dataDir, "account-gateway", "accounts"), { recursive: true });
    const vaultRaw = JSON.stringify({ accounts: [{ email: "local@example.com", refresh: "vault_secret_only_local" }] });
    fs.writeFileSync(path.join(dataDir, "account-gateway", "accounts", "vault.json"), vaultRaw);
    const authRaw = JSON.stringify({ version: 2, tokens: [], localSealed: {} });
    fs.writeFileSync(path.join(dataDir, "auth.json"), authRaw);
    fs.writeFileSync(path.join(dataDir, "auth.seal"), randomBytes(32), { mode: 0o600 });

    // Allowlisted account-gateway files
    const gatewayStateRaw = JSON.stringify({ revision: 3, affinityConfigured: true });
    const gatewayGroupsRaw = JSON.stringify([{ id: "g1", name: "Default" }]);
    const gatewayRosterRaw = JSON.stringify({ accounts: [{ id: "acct-1", provider: "codex" }] });
    fs.writeFileSync(path.join(dataDir, "account-gateway", "state.json"), gatewayStateRaw);
    fs.writeFileSync(path.join(dataDir, "account-gateway", "groups.json"), gatewayGroupsRaw);
    fs.writeFileSync(path.join(dataDir, "account-gateway", "accounts", "roster.json"), gatewayRosterRaw);

    // SQLite DB with projects, threads, bots, touched_files, idempotency_requests
    const db = new IndexDb(dataDir);
    const proj = db.createProject(machineId, "Drill1 Project", projectCwd);
    const thread = db.createThread(proj.projectId, "claude", "Drill1 Thread", "claude-sonnet-4-6");
    const bot = db.createBot({
      name: "Drill1 Bot",
      mode: "persistent",
      entryId: "claude",
      recipeFile: path.join(dataDir, "bots", "recipes", "drill1.md"),
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.35,
      postCompactRolloverRatio: 0.35,
      fallbackRolloverRatio: 0.35,
      status: "idle",
    });
    db.sql
      .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
      .run(thread.threadId, "src/index.ts", "modify", new Date().toISOString());
    db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
      .run(thread.threadId, "req-1", "run-1", '{"ok":true}', new Date().toISOString());
    db.sql.close();

    // Thread transcript
    const transcriptStore = new TranscriptStore(dataDir);
    transcriptStore.append({
      type: "user",
      threadId: thread.threadId,
      itemId: "item-u1",
      createdAt: new Date().toISOString(),
      text: "Hello backup drill 1",
    });
    const transcriptRel = `threads/${thread.threadId}.jsonl`;
    const originalTranscript = fs.readFileSync(path.join(dataDir, transcriptRel), "utf8");

    // Rooms + Alerts
    const roomStore = new RoomStore(dataDir);
    const room = roomStore.create({
      title: "Drill1 Room",
      mode: "blind",
      members: [
        { label: "Claude", entryId: "claude" },
        { label: "OpenCode", entryId: "opencode" },
      ],
    });
    const roomRel = `modules/rooms/room-${room.roomId}.json`;
    const originalRoom = fs.readFileSync(path.join(dataDir, roomRel), "utf8");

    fs.mkdirSync(path.join(dataDir, "modules", "alerts"), { recursive: true });
    const alertsRel = "modules/alerts/state.json";
    const originalAlerts = JSON.stringify({
      version: 1,
      records: {
        "alert-1": {
          id: "alert-1",
          nodeId: "local",
          source: "ops",
          severity: "warn",
          title: "Drill Alert",
          summary: "Preserved across restore",
          status: "active",
          firstSeenAt: "2026-12-10T00:00:00.000Z",
          lastSeenAt: "2026-12-10T00:00:00.000Z",
          count: 1,
        },
      },
    });
    fs.writeFileSync(path.join(dataDir, alertsRel), originalAlerts);

    // 2. Run cold backup
    const backupRes = runIncrementalBackup({ dataDir });
    const backupDir = backupRes.backupDir;
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.dbSchemaVersion).toBe(1);
    for (const [rel, entry] of Object.entries(manifest.files) as Array<[string, { size: number; sha256: string }]>) {
      const backedFile = path.join(backupDir, rel);
      expect(fs.existsSync(backedFile)).toBe(true);
      expect(fs.statSync(backedFile).size).toBe(entry.size);
      expect(sha256File(backedFile)).toBe(entry.sha256);
    }
    expect(getBackupStatus({ dataDir, verify: true })).toMatchObject({
      exists: true,
      dbSchemaVersion: 1,
      integrityOk: true,
    });

    // Assert zero secret leakage into backup
    expect(fs.existsSync(path.join(backupDir, "account-gateway", "accounts", "vault.json"))).toBe(false);
    expect(fs.existsSync(path.join(backupDir, "auth.json"))).toBe(false);
    expect(fs.existsSync(path.join(backupDir, "auth.seal"))).toBe(false);
    expect(manifest.files).not.toHaveProperty(["account-gateway/accounts/vault.json"]);
    expect(manifest.files).not.toHaveProperty(["auth.json"]);
    const backedNodesText = fs.readFileSync(path.join(backupDir, "nodes.json"), "utf8");
    expect(backedNodesText).not.toContain(remoteSecretToken);
    const backedNodes = JSON.parse(backedNodesText) as Array<{ nodeId: string; token: string }>;
    expect(backedNodes.find((n) => n.nodeId === "remote-mac-01")?.token).toBe("");

    // 3. Simulate catastrophic corruption on live dataDir (including corrupt -wal sidecar)
    fs.writeFileSync(path.join(dataDir, "kernel.sqlite"), Buffer.from("CORRUPTED_TRUNCATED_SQLITE_GARBAGE"));
    fs.writeFileSync(path.join(dataDir, "kernel.sqlite-wal"), Buffer.from("CORRUPTED_WAL_BYTES"));
    fs.writeFileSync(path.join(dataDir, "settings.json"), "{corrupted-json-!!!", "utf8");
    fs.unlinkSync(path.join(dataDir, transcriptRel));
    fs.writeFileSync(path.join(dataDir, roomRel), '{"corrupted":true}', "utf8");

    // 4. Dry-run preview
    const preview = restoreBackup({ dataDir, dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.diff.updated).toEqual(
      expect.arrayContaining(["kernel.sqlite", "settings.json", roomRel]),
    );
    expect(preview.diff.added).toContain(transcriptRel);
    // Live still corrupted after dryRun
    expect(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).toBe("{corrupted-json-!!!");
    expect(fs.existsSync(path.join(dataDir, transcriptRel))).toBe(false);

    // 5. Real restore
    const restoreRes = restoreBackup({ dataDir, allowWhileRunning: true });
    expect(restoreRes.restoredCount).toBe(Object.keys(manifest.files).length);
    expect(fs.existsSync(path.join(dataDir, "kernel.sqlite-wal"))).toBe(false);
    expect(fs.existsSync(path.join(restoreRes.preRestoreDir, "kernel.sqlite"))).toBe(true);
    expect(fs.readFileSync(path.join(restoreRes.preRestoreDir, "settings.json"), "utf8")).toBe("{corrupted-json-!!!");

    // Verify restored SQLite integrity & records
    const checkSql = new DatabaseSync(path.join(dataDir, "kernel.sqlite"), { readOnly: true });
    try {
      expect(checkSql.prepare("PRAGMA quick_check(1)").get()?.quick_check).toBe("ok");
      expect(Number(checkSql.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);
      expect(checkSql.prepare("SELECT COUNT(*) AS c FROM projects").get()?.c).toBe(1);
      expect(checkSql.prepare("SELECT COUNT(*) AS c FROM threads").get()?.c).toBe(1);
      expect(checkSql.prepare("SELECT COUNT(*) AS c FROM bots").get()?.c).toBe(1);
      expect(checkSql.prepare("SELECT COUNT(*) AS c FROM touched_files").get()?.c).toBe(1);
      expect(checkSql.prepare("SELECT COUNT(*) AS c FROM idempotency_requests").get()?.c).toBe(1);
    } finally {
      checkSql.close();
    }

    // Verify transcripts, rooms, alerts, settings, gateway state, and remote node token
    expect(fs.readFileSync(path.join(dataDir, transcriptRel), "utf8")).toBe(originalTranscript);
    expect(fs.readFileSync(path.join(dataDir, roomRel), "utf8")).toBe(originalRoom);
    expect(fs.readFileSync(path.join(dataDir, alertsRel), "utf8")).toBe(originalAlerts);
    expect(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).toBe(settingsPayload);
    expect(fs.readFileSync(path.join(dataDir, "account-gateway", "state.json"), "utf8")).toBe(gatewayStateRaw);
    expect(fs.readFileSync(path.join(dataDir, "account-gateway", "groups.json"), "utf8")).toBe(gatewayGroupsRaw);
    expect(fs.readFileSync(path.join(dataDir, "account-gateway", "accounts", "roster.json"), "utf8")).toBe(gatewayRosterRaw);
    expect(fs.readFileSync(path.join(dataDir, "account-gateway", "accounts", "vault.json"), "utf8")).toBe(vaultRaw);
    expect(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8")).toBe(authRaw);
    const restoredNodes = JSON.parse(fs.readFileSync(path.join(dataDir, "nodes.json"), "utf8")) as Array<{
      nodeId: string;
      token: string;
    }>;
    expect(restoredNodes.find((n) => n.nodeId === "remote-mac-01")?.token).toBe(remoteSecretToken);

    // 6. Tampered backup rejection (1-byte flip in backup kernel.sqlite)
    const liveDbShaBeforeTamper = sha256File(path.join(dataDir, "kernel.sqlite"));
    const liveSettingsShaBeforeTamper = sha256File(path.join(dataDir, "settings.json"));
    const backupDbPath = path.join(backupDir, "kernel.sqlite");
    const dbBytes = Buffer.from(fs.readFileSync(backupDbPath));
    dbBytes[dbBytes.length - 1] ^= 0x01;
    fs.writeFileSync(backupDbPath, dbBytes, { mode: 0o600 });

    expect(() => restoreBackup({ dataDir, allowWhileRunning: true })).toThrow(/备份完整性校验失败/);
    expect(sha256File(path.join(dataDir, "kernel.sqlite"))).toBe(liveDbShaBeforeTamper);
    expect(sha256File(path.join(dataDir, "settings.json"))).toBe(liveSettingsShaBeforeTamper);

    drillResults.push({
      drill: "drill_1_cold_backup_corruption_restore",
      passed: true,
      durationMs: Math.round(performance.now() - t0),
      assertions: {
        manifestFileCount: Object.keys(manifest.files).length,
        secretsExcluded: ["vault.json", "auth.json", "auth.seal", "nodes.json:remote_token_stripped"],
        dryRunDetectedUpdates: preview.diff.updated,
        dryRunDetectedAdded: preview.diff.added,
        remoteNodeTokenPreserved: true,
        tamperedBackupRejectedAtomically: true,
      },
    });
  });

  it("Drill 2: Power-Loss / Mid-Flight Backup, Desktop Upgrade, Pi V3->V4 Migration & Credential/Distill Crash Self-Healing", async () => {
    const t0 = performance.now();
    const deadPid = await getGuaranteedDeadPid();

    // --- 2(a) Interrupted backup/restore stage recovery ---
    const root2a = makeTempDir("syn-w4a-drill2a-");
    const data2a = path.join(root2a, "data");
    fs.mkdirSync(data2a, { recursive: true });
    fs.writeFileSync(path.join(data2a, "settings.json"), '{"theme":"light"}');
    const db2a = new IndexDb(data2a);
    db2a.createProject("local", "D2A", root2a);
    db2a.sql.close();

    runIncrementalBackup({ dataDir: data2a });
    const backupStage = path.join(data2a, "backup", "latest", ".syn-backup-stage");
    fs.mkdirSync(backupStage, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(backupStage, "lock.json"),
      JSON.stringify({ pid: deadPid, bootedAt: 0, kind: "backup" }),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(data2a, "settings.json"), '{"theme":"dark"}');
    const healedBackup = runIncrementalBackup({ dataDir: data2a });
    expect(healedBackup.copiedCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(backupStage)).toBe(false);

    // Restore stage stale dead-PID lock recovery + rollback-incomplete protection
    const restoreStage = path.join(data2a, ".syn-backup-stage");
    fs.mkdirSync(restoreStage, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(restoreStage, "lock.json"),
      JSON.stringify({ pid: deadPid, bootedAt: 0, kind: "restore" }),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(restoreStage, "rollback-incomplete"), new Date().toISOString(), { mode: 0o600 });
    expect(() => restoreBackup({ dataDir: data2a })).toThrow(/回滚未完成/);
    // Once operator clears rollback-incomplete marker, dead-PID stage self-heals on next restore
    fs.unlinkSync(path.join(restoreStage, "rollback-incomplete"));
    fs.writeFileSync(path.join(data2a, "settings.json"), '{"theme":"corrupt"}');
    const healedRestore = restoreBackup({ dataDir: data2a });
    expect(healedRestore.restoredCount).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(restoreStage)).toBe(false);
    expect(fs.readFileSync(path.join(data2a, "settings.json"), "utf8")).toBe('{"theme":"dark"}');

    // --- 2(b) Desktop upgrade mid-commit / power-loss recovery ---
    const root2b = makeTempDir("syn-w4a-drill2b-");
    const data2b = path.join(root2b, "data");
    const install2b = path.join(root2b, "install");
    const pkgV36 = path.join(root2b, "pkg-v036");
    fs.mkdirSync(data2b, { recursive: true });
    writeDesktopBundle(install2b, "0.3.5");
    writeDesktopBundle(pkgV36, "0.3.6", { writeManifest: true });

    const baselineExeSha = sha256File(path.join(install2b, "syn-v2.exe"));
    const baselineAsarSha = sha256File(path.join(install2b, "resources", "app.asar"));
    const adopted = adoptDesktopBaseline({ dataDir: data2b, installDir: install2b, version: "0.3.5" });
    expect(adopted.adopted).toBe(true);
    const lastGoodBackupId = adopted.backupId!;
    expect(lastGoodBackupId).toBeTruthy();

    // First verify mid-swap injected failure rolls back atomically & preserves lastGoodBackupId
    expect(() =>
      applyDesktopPair({
        dataDir: data2b,
        installDir: install2b,
        packageDir: pkgV36,
        version: "0.3.6",
        injectFailureAt: "after_asar",
      }),
    ).toThrow(/INJECTED_SWAP_FAILURE|模拟故障/);
    expect(sha256File(path.join(install2b, "syn-v2.exe"))).toBe(baselineExeSha);
    expect(sha256File(path.join(install2b, "resources", "app.asar"))).toBe(baselineAsarSha);
    expect(readDesktopUpgradeState(data2b, { installDir: install2b }).lastGoodBackupId).toBe(lastGoodBackupId);

    // Simulate power loss during APPLYING: state machine in `swapping`, stale dead-PID lock, corrupted active payload
    const tracker = createDesktopUpgradeTracker();
    tracker.step({ type: "BEGIN_CHECK_LOCKS", operation: "apply", version: "0.3.6" });
    tracker.step({ type: "BEGIN_BACKUP", version: "0.3.6" });
    tracker.step({ type: "BEGIN_SWAP", backupId: lastGoodBackupId });
    expect(tracker.state().phase).toBe("swapping");

    // [旧预期: <dataDir>/upgrade/desktop-upgrade.lock 仅含 pid → 新预期: <installDir>/.syn-recovery/desktop-upgrade.lock 且同平台带 ownerPlatform 才按 PID 判死，缺省/异平台 fail-closed → 依据: V-B06 统一锁路径与跨 OS PID 命名空间安全]
    const upgradeLockPath = path.join(install2b, ".syn-recovery", "desktop-upgrade.lock");
    fs.mkdirSync(path.dirname(upgradeLockPath), { recursive: true });
    fs.writeFileSync(
      upgradeLockPath,
      JSON.stringify({ pid: deadPid, ownerPlatform: process.platform, lockToken: "crashed-apply", acquiredAt: new Date(Date.now() - 10_000).toISOString() }),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(install2b, "resources", "app.asar"), Buffer.from("TRUNCATED_MID_FLASH"));
    fs.writeFileSync(path.join(install2b, "syn-v2.exe"), Buffer.from("PARTIAL_EXE"));

    const bootReport = evaluateDesktopBoot({
      dataDir: data2b,
      asarPath: path.join(install2b, "resources", "app.asar"),
      installDir: install2b,
    });
    expect(bootReport.safeMode).toBe(true);
    expect(bootReport.reason).toBe("corrupt_asar");
    expect(bootReport.canOneClickRollback).toBe(true);
    expect(bootReport.rollbackBackupId).toBe(lastGoodBackupId);

    const safeRollback = executeSafeModeRollback({ dataDir: data2b, installDir: install2b });
    expect(safeRollback.ok).toBe(true);
    if (safeRollback.ok) {
      expect(safeRollback.restoredVersion).toBe("0.3.5");
      expect(safeRollback.backupId).toBe(lastGoodBackupId);
      expect(safeRollback.exeSha256).toBe(baselineExeSha);
      expect(safeRollback.asarSha256).toBe(baselineAsarSha);
    }
    expect(fs.existsSync(upgradeLockPath)).toBe(false);
    expect(verifyAsarIntegrity(path.join(install2b, "resources", "app.asar")).ok).toBe(true);
    const postRollbackState = readDesktopUpgradeState(data2b, { installDir: install2b });
    expect(postRollbackState.lastGoodBackupId).toBe(lastGoodBackupId);
    expect(fs.existsSync(path.join(desktopBackupsRoot(data2b), lastGoodBackupId))).toBe(true);
    expect(fs.existsSync(path.join(desktopInstallRecoveryDir(install2b), "backups", lastGoodBackupId))).toBe(true);

    let terminalPhase: string | undefined;
    const rbTracker = createDesktopUpgradeTracker();
    rbTracker.step({ type: "BEGIN_CHECK_LOCKS", operation: "rollback", version: "0.3.5", backupId: lastGoodBackupId });
    rbTracker.step({ type: "BEGIN_SWAP", backupId: lastGoodBackupId });
    rbTracker.step({ type: "BEGIN_VERIFY" });
    rbTracker.settleOnce({ type: "ROLLBACK_COMPLETE" }, (terminal) => {
      terminalPhase = terminal.phase;
    });
    expect(terminalPhase).toBe("rolled_back");
    expect(rollbackDesktopPair({ dataDir: data2b, installDir: install2b }).restoredVersion).toBe("0.3.5");

    // Also test standalone offline desktop-recovery.mjs launcher with stale same-platform lock + corrupted payload
    fs.writeFileSync(
      upgradeLockPath,
      JSON.stringify({ pid: deadPid, ownerPlatform: process.platform, lockToken: "crashed-offline", acquiredAt: new Date(Date.now() - 10_000).toISOString() }),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(install2b, "resources", "app.asar"), Buffer.from("BROKEN_FOR_OFFLINE_LAUNCHER"));
    const offlineLauncher = readDesktopUpgradeState(data2b, { installDir: install2b }).recoveryLauncherPath;
    const offlineExit = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [offlineLauncher, "--install-dir", install2b], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out: string[] = [];
      const err: string[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => err.push(d.toString("utf8")));
      child.once("exit", (code) => resolve({ code, stdout: out.join(""), stderr: err.join("") }));
    });
    expect(offlineExit.code).toBe(0);
    expect(sha256File(path.join(install2b, "resources", "app.asar"))).toBe(baselineAsarSha);
    expect(readDesktopUpgradeState(data2b, { installDir: install2b }).lastGoodBackupId).toBe(lastGoodBackupId);

    // --- 2(c) Pi gateway V3->V4 migration mid-crash & rollback ---
    const root2c = makeTempDir("syn-w4a-drill2c-");
    const lennyRoot = path.join(root2c, "lenny-pi");
    const piBackupRoot = path.join(root2c, "pi-backups");
    const piDataDir = path.join(root2c, "data");
    fs.mkdirSync(path.join(lennyRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(lennyRoot, "adapters", "pi"), { recursive: true });
    fs.mkdirSync(piDataDir, { recursive: true });

    const upstreamLauncher = '#!/bin/sh\nexec node index.mjs "$@"\n';
    const upstreamAdapter = fs.readFileSync(path.resolve("tests/fixtures/v025/lenny-magpie.fixture.mjs"), "utf8");
    const v3Launcher = patchPiLauncher(upstreamLauncher).text;
    const v3Adapter = candidatePiFile("adapters/pi/lenny-magpie.mjs", upstreamAdapter, undefined, "V3").text;
    const launcherPath = path.join(lennyRoot, "bin", "lenny-pi-acp");
    const adapterPath = path.join(lennyRoot, "adapters", "pi", "lenny-magpie.mjs");
    fs.writeFileSync(launcherPath, v3Launcher, { mode: 0o755 });
    fs.writeFileSync(adapterPath, v3Adapter, { mode: 0o644 });

    const receipts = preparePiGatewayMigration(lennyRoot, piBackupRoot, piDataDir);
    expect(receipts).toHaveLength(2);

    // Simulate crash during finish via beforeReplace hook
    expect(() =>
      finishPiGatewayMigration(lennyRoot, piBackupRoot, receipts, false, piDataDir, {
        beforeReplace: () => {
          throw new Error("SIMULATED_PI_POWER_LOSS");
        },
      }),
    ).toThrow("SIMULATED_PI_POWER_LOSS");
    expect(fs.readFileSync(adapterPath, "utf8")).toBe(v3Adapter);

    // Also plant a provenance-valid dead-PID lock dir left by a SIGKILL mid-migration
    const piLockDir = path.join(lennyRoot, ".syn-pi-migration.lock");
    fs.mkdirSync(piLockDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(piLockDir, "owner.json"),
      JSON.stringify({
        pid: deadPid,
        token: randomUUID(),
        startedAt: Date.now() - 10_000,
        lennyRoot,
        targets: receipts.map((r) => ({ target: r.target, beforeSha256: r.beforeSha256, afterSha256: r.afterSha256 })),
      }),
      { mode: 0o600 },
    );

    // Re-run idempotently -> reclaims dead lock and upgrades V3 -> V4
    const appliedPi = finishPiGatewayMigration(lennyRoot, piBackupRoot, receipts, false, piDataDir);
    expect(appliedPi.every((r) => r.status === "applied")).toBe(true);
    expect(patchPiAdapter(fs.readFileSync(adapterPath, "utf8")).version).toBe("v0.3.6-pi-adapter-v4");
    expect(detectPiGatewayMigration(lennyRoot, piDataDir).state).toBe("matched");

    // Rollback (restore: true) -> exact original V3 bytes
    const restoredPi = finishPiGatewayMigration(lennyRoot, piBackupRoot, receipts, true, piDataDir);
    expect(restoredPi.every((r) => r.status === "restored")).toBe(true);
    expect(fs.readFileSync(launcherPath, "utf8")).toBe(v3Launcher);
    expect(fs.readFileSync(adapterPath, "utf8")).toBe(v3Adapter);

    // --- 2(d) legacyDistillMigration & credentialBundleOwner interrupted lock recovery ---
    const root2d = makeTempDir("syn-w4a-drill2d-");
    const data2d = path.join(root2d, "data");
    const kb2d = path.join(root2d, "kb");
    const distillBackup2d = path.join(root2d, "distill-bak");
    fs.mkdirSync(path.join(kb2d, "沉淀"), { recursive: true });
    fs.mkdirSync(path.join(data2d, "account-gateway", "mcp"), { recursive: true, mode: 0o700 });

    const prevSecretStore = process.env.SYN_SECRET_STORE;
    process.env.SYN_SECRET_STORE = "file";
    try {
      // Seed existing API key provider & MCP vault entries
      applyApiKeyProvidersSyncBundle(data2d, {
        version: 1,
        items: [
          {
            providerId: "prov-existing",
            displayName: "Existing Provider",
            baseUrl: "https://api.example.com/v1",
            enabled: true,
            apiKey: "sk-existing-secret-1234",
            models: [{ id: "m1", displayName: "Model 1" }],
            updatedAt: "2026-12-10T01:00:00.000Z",
          },
        ],
      });
      applyMcpVaultSyncBundle(data2d, {
        version: 1,
        items: [
          {
            serviceId: "svc-existing",
            updatedAt: "2026-12-10T01:00:00.000Z",
            secretPayload: { headers: { Authorization: "Bearer mcp_existing_secret_1234" } },
          },
        ],
      });

      // Plant stale dead-PID lock on api-key-providers.json.lock AND aged corrupt lock on mcp/vault.lock
      const apiLock = path.join(data2d, "account-gateway", "api-key-providers.json.lock");
      const mcpLock = path.join(data2d, "account-gateway", "mcp", "vault.lock");
      fs.writeFileSync(apiLock, JSON.stringify({ pid: deadPid, token: "dead-api", createdAt: Date.now() - 10_000 }), {
        mode: 0o600,
      });
      fs.writeFileSync(mcpLock, "{corrupt-half-written-lock", { mode: 0o600 });
      const past = new Date(Date.now() - 10_000);
      fs.utimesSync(mcpLock, past, past);

      const apiRes2 = applyApiKeyProvidersSyncBundle(data2d, {
        version: 1,
        items: [
          {
            providerId: "prov-recovered",
            displayName: "Recovered Provider",
            baseUrl: "https://api.example.org/v1",
            enabled: true,
            apiKey: "sk-recovered-secret-5678",
            models: [{ id: "m2", displayName: "Model 2" }],
            updatedAt: "2026-12-10T02:00:00.000Z",
          },
        ],
      });
      expect(apiRes2.applied).toBe(1);
      expect(fs.existsSync(apiLock)).toBe(false);

      const mcpRes2 = applyMcpVaultSyncBundle(data2d, {
        version: 1,
        items: [
          {
            serviceId: "svc-recovered",
            updatedAt: "2026-12-10T02:00:00.000Z",
            secretPayload: { headers: { Authorization: "Bearer mcp_recovered_secret_5678" } },
          },
        ],
      });
      expect(mcpRes2.applied).toBe(1);
      expect(fs.existsSync(mcpLock)).toBe(false);

      const apiSnap = readApiKeyProviderStoreSnapshot(data2d);
      expect(apiSnap.providers.map((p) => p.providerId).sort()).toEqual(["prov-existing", "prov-recovered"]);
      expect(apiSnap.secrets["prov-existing"]).toBe("sk-existing-secret-1234");
      expect(apiSnap.secrets["prov-recovered"]).toBe("sk-recovered-secret-5678");

      const mcpSnap = readMcpVaultStoreSnapshot(data2d);
      expect([...mcpSnap.entries.keys()].sort()).toEqual(["svc-existing", "svc-recovered"]);
    } finally {
      if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
      else process.env.SYN_SECRET_STORE = prevSecretStore;
    }

    // Partial legacyDistillMigration idempotent crash recovery
    const distillDocA = Buffer.from("# 对话沉淀\n\nSession A summary\n", "utf8");
    const distillDocB = Buffer.from("# 对话沉淀\n\nSession B summary\n", "utf8");
    const regularNote = Buffer.from("# 普通笔记\n\nKeep untouched\n", "utf8");
    const srcA = path.join(kb2d, "沉淀", "a.md");
    const srcB = path.join(kb2d, "沉淀", "b.md");
    const srcNote = path.join(kb2d, "沉淀", "note.md");
    fs.writeFileSync(srcA, distillDocA);
    fs.writeFileSync(srcB, distillDocB);
    fs.writeFileSync(srcNote, regularNote);

    // Simulate crash right after writing backup + target for a.md before unlinking srcA
    const hashA = sha256(distillDocA).slice(0, 12);
    const distillStoreDir = path.join(data2d, "modules", "memory", "distill");
    fs.mkdirSync(distillBackup2d, { recursive: true, mode: 0o700 });
    fs.mkdirSync(distillStoreDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(distillBackup2d, `a.md.${hashA}.bak`), distillDocA, { mode: 0o600 });
    fs.writeFileSync(path.join(distillStoreDir, "a.md"), distillDocA, { mode: 0o600 });

    const migRes1 = migrateLegacyDistillFiles({ kbDir: kb2d, dataDir: data2d, backupDir: distillBackup2d });
    expect(migRes1.migrated.map((m) => path.basename(m.target)).sort()).toEqual(["a.md", "b.md"]);
    expect(migRes1.skipped).toHaveLength(1);
    expect(fs.existsSync(srcA)).toBe(false);
    expect(fs.existsSync(srcB)).toBe(false);
    expect(fs.existsSync(srcNote)).toBe(true);
    expect(fs.readFileSync(path.join(distillStoreDir, "a.md"))).toEqual(distillDocA);
    expect(fs.readFileSync(path.join(distillStoreDir, "b.md"))).toEqual(distillDocB);

    // Second run is strictly idempotent with zero duplicates
    const migRes2 = migrateLegacyDistillFiles({ kbDir: kb2d, dataDir: data2d, backupDir: distillBackup2d });
    expect(migRes2.migrated).toHaveLength(0);
    expect(migRes2.scanned).toBe(1);

    drillResults.push({
      drill: "drill_2_power_loss_crash_self_healing",
      passed: true,
      durationMs: Math.round(performance.now() - t0),
      assertions: {
        backupStageDeadPidHealed: true,
        restoreRollbackIncompleteGuarded: true,
        desktopMidCommitPowerLossRestoredVersion: "0.3.5",
        desktopLastGoodBackupPreserved: lastGoodBackupId,
        piV3ToV4CrashRecoveredAndRolledBack: true,
        credentialBundleStaleLocksHealed: true,
        legacyDistillPartialMigrationIdempotent: true,
      },
    });
  });

  it(
    "Drill 3: New 0.3.6 Data Read & Written by Old 0.3.5 Built Kernel Binary (Real Subprocess Compatibility)",
    async () => {
      const t0 = performance.now();
      expect(fs.existsSync(V036_KERNEL_CJS)).toBe(true);
      expect(fs.existsSync(V035_KERNEL_CJS)).toBe(true);

      const root = makeTempDir("syn-w4a-drill3-");
      const dataDir = path.join(root, "data");
      const kbDir = path.join(root, "kb");
      const isolatedHome = path.join(root, "home");
      const projectCwd = path.join(root, "project-repo");
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(kbDir, { recursive: true });
      fs.mkdirSync(isolatedHome, { recursive: true });
      fs.mkdirSync(projectCwd, { recursive: true });

      const unusedGatewayPort = await getUnusedPort();
      const unusedMcpPort = await getUnusedPort();

      // Step A & B: Spawn real v0.3.6 kernel and populate v0.3.6 state via HTTP APIs
      const k36 = await spawnKernelProcess({
        kernelCjsPath: V036_KERNEL_CJS,
        dataDir,
        kbDir,
        isolatedHome,
        unusedGatewayPort,
        unusedMcpPort,
      });

      let projectId = "";
      let threadId36 = "";
      let botId = "";
      let roomId = "";
      try {
        const health36 = await apiJson<{ ok: boolean; version: string }>(k36.baseUrl, k36.token, "/api/health", {
          auth: false,
        });
        expect(health36.status).toBe(200);
        expect(health36.data.ok).toBe(true);

        const projRes = await apiJson<{ projectId: string; name: string }>(k36.baseUrl, k36.token, "/api/projects", {
          method: "POST",
          body: { name: "W4A Compat Project", cwd: projectCwd },
        });
        expect(projRes.status).toBe(200);
        projectId = projRes.data.projectId;

        const threadRes = await apiJson<{ threadId: string; title: string }>(k36.baseUrl, k36.token, "/api/threads", {
          method: "POST",
          body: { projectId, entryId: "claude", title: "v036-created-thread" },
        });
        expect(threadRes.status).toBe(200);
        threadId36 = threadRes.data.threadId;

        const settingsRes = await apiJson<{ theme?: string; locale?: string; audioChimes?: boolean }>(
          k36.baseUrl,
          k36.token,
          "/api/settings",
          {
            method: "PATCH",
            body: { theme: "dark", locale: "zh-CN", audioChimes: false },
          },
        );
        expect(settingsRes.status).toBe(200);
        expect(settingsRes.data.theme).toBe("dark");

        const botRes = await apiJson<{ botId: string; name: string }>(k36.baseUrl, k36.token, "/api/bots", {
          method: "POST",
          body: { name: "w4a-compat-bot", mode: "persistent", entryId: "claude", projectId },
        });
        expect(botRes.status).toBe(200);
        botId = botRes.data.botId;

        const roomRes = await apiJson<{ roomId: string; title: string }>(k36.baseUrl, k36.token, "/api/rooms", {
          method: "POST",
          body: {
            title: "W4A Compat Room",
            mode: "blind",
            members: [
              { label: "Claude", entryId: "claude" },
              { label: "OpenCode", entryId: "opencode" },
            ],
          },
        });
        expect(roomRes.status).toBe(200);
        roomId = roomRes.data.roomId;

        const inbox36 = await apiJson(k36.baseUrl, k36.token, "/api/inbox");
        expect(inbox36.status).toBe(200);

        const snap36 = await apiJson(k36.baseUrl, k36.token, "/api/snapshot");
        expect(snap36.status).toBe(200);

        const doctor36 = await apiJson(k36.baseUrl, k36.token, "/api/doctor?fast=1");
        expect(doctor36.status).toBe(200);
      } finally {
        // Step C: Gracefully stop v0.3.6 kernel
        await k36.stop();
      }

      // Step D: Verify SQLite schema directly before starting 0.3.5
      const sqliteCheck = new DatabaseSync(path.join(dataDir, "kernel.sqlite"), { readOnly: true });
      let tableNames: string[] = [];
      try {
        expect(Number(sqliteCheck.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);
        expect(sqliteCheck.prepare("PRAGMA quick_check(1)").get()?.quick_check).toBe("ok");
        const rows = sqliteCheck
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
          .all() as Array<{ name: string }>;
        tableNames = rows.map((r) => r.name);
        expect(tableNames).toHaveLength(8);
      } finally {
        sqliteCheck.close();
      }

      // Step E: Spawn REAL built 0.3.5 kernel pointing to the EXACT SAME dataDir + kbDir
      const k35 = await spawnKernelProcess({
        kernelCjsPath: V035_KERNEL_CJS,
        dataDir,
        kbDir,
        isolatedHome,
        unusedGatewayPort,
        unusedMcpPort,
      });
      try {
        // Step F: Verify 0.3.5 reads all v0.3.6 data and accepts new writes cleanly
        const health35 = await apiJson<{ ok: boolean; version: string }>(k35.baseUrl, k35.token, "/api/health", {
          auth: false,
        });
        expect(health35.status).toBe(200);
        expect(health35.data.ok).toBe(true);
        expect(health35.data.version).toBe("0.3.5");

        const snap35 = await apiJson<{
          projects: Array<{ projectId: string }>;
          threads: Array<{ threadId: string }>;
          bots: Array<{ botId: string }>;
        }>(k35.baseUrl, k35.token, "/api/snapshot");
        expect(snap35.status).toBe(200);
        expect(snap35.data.projects.some((p) => p.projectId === projectId)).toBe(true);
        expect(snap35.data.threads.some((t) => t.threadId === threadId36)).toBe(true);
        expect(snap35.data.bots.some((b) => b.botId === botId)).toBe(true);

        const rooms35 = await apiJson<{ rooms: Array<{ roomId: string; title: string }> }>(
          k35.baseUrl,
          k35.token,
          "/api/rooms",
        );
        expect(rooms35.status).toBe(200);
        expect(rooms35.data.rooms.some((r) => r.roomId === roomId && r.title === "W4A Compat Room")).toBe(true);

        const roomDetail35 = await apiJson<{ roomId: string; title: string }>(
          k35.baseUrl,
          k35.token,
          `/api/rooms/${roomId}`,
        );
        expect(roomDetail35.status).toBe(200);
        expect(roomDetail35.data.roomId).toBe(roomId);

        const threadDetail35 = await apiJson<{ thread: { threadId: string; title: string } }>(
          k35.baseUrl,
          k35.token,
          `/api/threads/${threadId36}`,
        );
        expect(threadDetail35.status).toBe(200);
        expect(threadDetail35.data.thread.title).toBe("v036-created-thread");

        const inbox35 = await apiJson(k35.baseUrl, k35.token, "/api/inbox");
        expect(inbox35.status).toBe(200);

        // [旧预期：v0.3.5 老二进制从旧 settings.json 读到新版写入的 theme/locale/audioChimes → 新预期：W4-C 单写者 0 新旧双写，新版 /api/settings 写入 modules/config/local/<machineId>.json 不双写旧 settings.json，老二进制 /api/settings 返回 200 无崩溃，同时核对 modules/config/local/*.json 已持久化 theme/locale/audioChimes → 依据：W4-C 老板拍板]
        const settings35 = await apiJson<{ theme?: string; locale?: string; audioChimes?: boolean }>(
          k35.baseUrl,
          k35.token,
          "/api/settings",
        );
        expect(settings35.status).toBe(200);
        const localConfigDir = path.join(dataDir, "modules", "config", "local");
        expect(fs.existsSync(localConfigDir)).toBe(true);
        const localFiles = fs.readdirSync(localConfigDir).filter((f) => f.endsWith(".json"));
        expect(localFiles.length).toBeGreaterThan(0);
        const localConfig = JSON.parse(
          fs.readFileSync(path.join(localConfigDir, localFiles[0]!), "utf8"),
        ) as { theme?: string; locale?: string; audioChimes?: boolean };
        expect(localConfig.theme).toBe("dark");
        expect(localConfig.locale).toBe("zh-CN");
        expect(localConfig.audioChimes).toBe(false);

        const doctor35 = await apiJson(k35.baseUrl, k35.token, "/api/doctor?fast=1");
        expect(doctor35.status).toBe(200);

        const newThread35 = await apiJson<{ threadId: string; title: string }>(k35.baseUrl, k35.token, "/api/threads", {
          method: "POST",
          body: { projectId, entryId: "claude", title: "v035-rollback-thread" },
        });
        expect([200, 201]).toContain(newThread35.status);
        expect(newThread35.data.title).toBe("v035-rollback-thread");

        const stderrText35 = k35.stderr.join("");
        expect(stderrText35).not.toMatch(/Uncaught|UnhandledRejection|DatabaseDowngradeError|Fatal/i);
      } finally {
        // Step G: Stop 0.3.5 kernel cleanly
        await k35.stop();
      }

      drillResults.push({
        drill: "drill_3_v036_data_read_by_v035_binary",
        passed: true,
        durationMs: Math.round(performance.now() - t0),
        assertions: {
          sqliteUserVersion: 1,
          sqliteTableCount: tableNames.length,
          sqliteTables: tableNames,
          v035HealthVersion: "0.3.5",
          v036EntitiesReadableInV035: { projectId, threadId36, botId, roomId },
          v035WriteThreadStatus: 200,
          v035StderrClean: true,
        },
      });
    },
    60_000,
  );
});
