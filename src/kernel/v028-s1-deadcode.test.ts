import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateProtectedKey } from "../infra/secretStore";
import { AuthStore, acceptsReadOnlyToken, readLocalCallerToken, verifyReadOnlyToken } from "./authStore";
import { getBackupStatus, previewRestoreBackup, restoreBackup, runIncrementalBackup } from "./backup";
import { FeishuEvents, readSealedFeishuWebhook } from "./feishuEvents";
import { McpRegistry } from "./mcpRegistry";
import { readOpsCredentials, updateOpsConfigWithSnapshot } from "./modules/settingsMcp";
import { SettingsManager } from "./settingsManager";

const tempDirs: string[] = [];
let prevSecretStore: string | undefined;

function makeTempDir(prefix = "syn-v028-s1-w3-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function legacyEncrypt(
  key: Buffer,
  plaintext: string,
  aad?: string | Buffer,
): { nonce: string; tag: string; data: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined) {
    cipher.setAAD(typeof aad === "string" ? Buffer.from(aad) : aad);
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    nonce: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  };
}

function legacyDecrypt(
  key: Buffer,
  box: { nonce: string; tag: string; data: string },
  aad?: string | Buffer,
): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.nonce, "base64"));
  if (aad !== undefined) {
    decipher.setAAD(typeof aad === "string" ? Buffer.from(aad) : aad);
  }
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
}

beforeEach(() => {
  prevSecretStore = process.env.SYN_SECRET_STORE;
  process.env.SYN_SECRET_STORE = "file";
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
  else process.env.SYN_SECRET_STORE = prevSecretStore;
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.2.8-S1 W3: 4 kernel AES-256-GCM boxes migrated to secretBox", () => {
  it("authStore losslessly decrypts legacy createCipheriv box and preserves { alg, iv, tag, ciphertext } format", () => {
    const dir = makeTempDir();
    const machineId = "machine-legacy-auth";
    fs.writeFileSync(path.join(dir, "machine.json"), JSON.stringify({ machineId }));
    const store = new AuthStore(dir, machineId);
    const desktopRaw = readLocalCallerToken(dir, "desktop")!;
    expect(desktopRaw).toBeTruthy();

    // Overwrite localSealed.desktop using raw createCipheriv with exact legacy envelope & AAD="desktop"
    const sealBytes = fs.readFileSync(path.join(dir, "auth.seal"));
    const key = createHmac("sha256", sealBytes).update(machineId).digest();
    const rawJson = JSON.parse(fs.readFileSync(store.authFile, "utf8"));
    const legacy = legacyEncrypt(key, desktopRaw, "desktop");
    rawJson.localSealed.desktop = {
      alg: "aes-256-gcm",
      iv: legacy.nonce,
      tag: legacy.tag,
      ciphertext: legacy.data,
    };
    fs.writeFileSync(store.authFile, JSON.stringify(rawJson));

    expect(readLocalCallerToken(dir, "desktop")).toBe(desktopRaw);

    // Rotate writes via sealGcm in exact legacy envelope format decryptable by raw createDecipheriv
    const rotated = store.rotateLocalCallerToken("desktop");
    const updatedJson = JSON.parse(fs.readFileSync(store.authFile, "utf8"));
    const box = updatedJson.localSealed.desktop;
    expect(Object.keys(box).sort()).toEqual(["alg", "ciphertext", "iv", "tag"]);
    expect(legacyDecrypt(key, { nonce: box.iv, tag: box.tag, data: box.ciphertext }, "desktop")).toBe(rotated.token);
  });

  it("mcpRegistry losslessly decrypts legacy createCipheriv box and preserves { id, iv, tag, ciphertext } format", () => {
    const dir = makeTempDir();
    const mcpDir = path.join(dir, "modules", "mcp");
    fs.mkdirSync(mcpDir, { recursive: true });
    const { key } = loadOrCreateProtectedKey({
      dataDir: dir,
      purpose: "kernel-mcp-seal",
      scope: path.resolve(dir),
      legacyPointerPath: path.join(mcpDir, "mcp-seal.json"),
    });
    const id = randomUUID();
    const payload = {
      id,
      name: "legacy-mcp",
      enabled: true,
      timeoutMs: 15000,
      transport: { type: "stdio" as const, command: "node", env: { API_TOKEN: "secret-mcp-val" } },
      createdAt: 1000,
      updatedAt: 1000,
    };
    const sealed = legacyEncrypt(key, JSON.stringify(payload), id);
    fs.writeFileSync(
      path.join(mcpDir, "connections.json"),
      JSON.stringify([{ id, iv: sealed.nonce, tag: sealed.tag, ciphertext: sealed.data }]),
    );

    const reg = new McpRegistry(dir);
    expect(reg.listEnabledForSession()).toHaveLength(1);
    expect(reg.listEnabledForSession()[0]).toMatchObject({
      id,
      name: "legacy-mcp",
      transport: { type: "stdio", env: { API_TOKEN: "secret-mcp-val" } },
    });

    const created = reg.create({
      name: "new-mcp",
      transport: { type: "stdio", command: "echo", env: { TOKEN: "new-val" } },
    });
    const rows = JSON.parse(fs.readFileSync(path.join(mcpDir, "connections.json"), "utf8"));
    const newRow = rows.find((r: { id: string }) => r.id === created.id);
    expect(Object.keys(newRow).sort()).toEqual(["ciphertext", "id", "iv", "tag"]);
    expect(JSON.parse(legacyDecrypt(key, { nonce: newRow.iv, tag: newRow.tag, data: newRow.ciphertext }, created.id))).toMatchObject({
      name: "new-mcp",
    });
  });

  it("feishuEvents losslessly decrypts legacy createCipheriv box and preserves { nonce, tag, data } format", () => {
    const dir = makeTempDir();
    const notifDir = path.join(dir, "modules", "notifications");
    fs.mkdirSync(notifDir, { recursive: true });
    const { key } = loadOrCreateProtectedKey({
      dataDir: dir,
      purpose: "feishu-events",
      scope: "notifications",
    });
    const secretPayload = { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/legacy-1", signingSecret: "sec-1" };
    const sealed = legacyEncrypt(key, JSON.stringify(secretPayload), "syn-feishu-events-v1");
    fs.writeFileSync(path.join(notifDir, "feishu-secret.json"), JSON.stringify(sealed));
    fs.writeFileSync(
      path.join(notifDir, "feishu-config.json"),
      JSON.stringify({
        enabled: true,
        events: { complete: true, error: true, scheduleComplete: false, scheduleError: true, approval: true, gavel: true, jobDead: true },
        quietHours: { enabled: false, start: "23:00", end: "08:00" },
        cooldownSec: 60,
      }),
    );

    expect(readSealedFeishuWebhook(dir)).toEqual(secretPayload);

    const feishu = new FeishuEvents(dir);
    feishu.update({ webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/updated-2" });
    const written = JSON.parse(fs.readFileSync(path.join(notifDir, "feishu-secret.json"), "utf8"));
    expect(Object.keys(written).sort()).toEqual(["data", "nonce", "tag"]);
    expect(JSON.parse(legacyDecrypt(key, written, "syn-feishu-events-v1"))).toMatchObject({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/updated-2",
    });
  });

  it("settingsMcp ops credentials losslessly decrypts legacy createCipheriv box (no AAD) and preserves { iv, tag, ciphertext }", () => {
    const dir = makeTempDir();
    const opsDir = path.join(dir, "modules", "ops");
    fs.mkdirSync(opsDir, { recursive: true });
    const { key } = loadOrCreateProtectedKey({
      dataDir: dir,
      purpose: "kernel-ops-seal",
      scope: path.resolve(dir),
      legacyPointerPath: path.join(opsDir, "ops-secret.key"),
    });
    const creds = { sentryToken: "legacy-sentry-token", feishuSigningSecret: "legacy-sign" };
    const sealed = legacyEncrypt(key, JSON.stringify(creds));
    fs.writeFileSync(
      path.join(opsDir, "credentials.json"),
      JSON.stringify({ iv: sealed.nonce, tag: sealed.tag, ciphertext: sealed.data }),
    );

    expect(readOpsCredentials(dir)).toEqual({ credentials: creds, credentialsUnavailable: false });

    const sm = new SettingsManager(dir);
    updateOpsConfigWithSnapshot(dir, { sentryToken: "updated-sentry-token" }, sm);
    const written = JSON.parse(fs.readFileSync(path.join(opsDir, "credentials.json"), "utf8"));
    expect(Object.keys(written).sort()).toEqual(["ciphertext", "iv", "tag"]);
    expect(JSON.parse(legacyDecrypt(key, { nonce: written.iv, tag: written.tag, data: written.ciphertext }))).toEqual({
      sentryToken: "updated-sentry-token",
      feishuSigningSecret: "legacy-sign",
    });
  });
});

describe("F-066: AuthStore.dispose() & stat-cached acceptsReadOnlyToken", () => {
  it("flushes pending lastUsedAt on dispose() within the 60s save throttle", () => {
    const dir = makeTempDir();
    const store = new AuthStore(dir, "m-f066");
    const issued = store.issueToken({ caller: "cli", label: "f066" });
    expect(issued.record.lastUsedAt).toBeUndefined();

    // Authenticate right after issueToken (lastSaved was just updated, so save() is throttled)
    const auth = store.authenticate(issued.token);
    expect(auth).not.toBeNull();
    const beforeDispose = JSON.parse(fs.readFileSync(store.authFile, "utf8"));
    const rowBefore = beforeDispose.tokens.find((t: { id: string }) => t.id === issued.record.id);
    expect(rowBefore.lastUsedAt).toBeUndefined();

    store.dispose();
    const afterDispose = JSON.parse(fs.readFileSync(store.authFile, "utf8"));
    const rowAfter = afterDispose.tokens.find((t: { id: string }) => t.id === issued.record.id);
    expect(typeof rowAfter.lastUsedAt).toBe("string");
  });

  it("caches auth.json parsing across identical stat stamps and invalidates on file change", () => {
    const dir = makeTempDir();
    const store = new AuthStore(dir, "m-cache");
    const issued = store.issueToken({ caller: "cli", label: "cached" });

    const readSpy = vi.spyOn(fs, "readFileSync");
    expect(acceptsReadOnlyToken(dir, issued.token)).toBe(true);
    expect(verifyReadOnlyToken(dir, issued.token)).toBe(true);
    expect(acceptsReadOnlyToken(dir, "invalid-token")).toBe(false);
    // Only 1 readFileSync for auth.json across the 3 calls with identical ino:size:mtimeMs
    const authReads = readSpy.mock.calls.filter((c) => String(c[0]).endsWith("auth.json"));
    expect(authReads).toHaveLength(1);

    // Revoking mutates auth.json (new inode + size), invalidating cache immediately
    store.revokeToken(issued.record.id);
    expect(acceptsReadOnlyToken(dir, issued.token)).toBe(false);
  });
});

describe("F-079: backup.ts corrupt details, stale stage lock recovery, and restore dry-run", () => {
  function setupBackupFixture() {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "settings.json"), '{"v":1}');
    fs.writeFileSync(path.join(dataDir, "nodes.json"), "[]");
    const db = new DatabaseSync(path.join(dataDir, "kernel.sqlite"));
    try {
      db.exec("PRAGMA user_version=1; CREATE TABLE project(name); INSERT INTO project VALUES ('p1')");
    } finally {
      db.close();
    }
    return { root, dataDir };
  }

  it("surfaces corrupt filenames and SQLite error details in getBackupStatus({ verify: true })", () => {
    const { dataDir } = setupBackupFixture();
    runIncrementalBackup({ dataDir });
    const backupDir = path.join(dataDir, "backup", "latest");

    // 1. Corrupt settings.json
    fs.writeFileSync(path.join(backupDir, "settings.json"), "[]");
    const fileCorrupt = getBackupStatus({ dataDir, verify: true });
    expect(fileCorrupt.integrityOk).toBe(false);
    expect(fileCorrupt.corruptFiles).toContain("settings.json");
    expect(fileCorrupt.integrityError).toContain("settings.json");

    // 2. Restore settings.json in backup via fresh backup, then corrupt kernel.sqlite with matching manifest hash
    fs.writeFileSync(path.join(backupDir, "settings.json"), '{"v":1}');
    const brokenSql = Buffer.from("not a sqlite database");
    fs.writeFileSync(path.join(backupDir, "kernel.sqlite"), brokenSql);
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    manifest.files["kernel.sqlite"] = {
      size: brokenSql.length,
      mtimeMs: fs.statSync(path.join(backupDir, "kernel.sqlite")).mtimeMs,
      sha256: createHash("sha256").update(brokenSql).digest("hex"),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const dbCorrupt = getBackupStatus({ dataDir, verify: true });
    expect(dbCorrupt.integrityOk).toBe(false);
    expect(dbCorrupt.corruptFiles).toContain("kernel.sqlite");
    expect(dbCorrupt.integrityError).toContain("kernel.sqlite");
  });

  it("recovers stale .syn-backup-stage lock left by a dead PID while blocking live PID", () => {
    const { dataDir } = setupBackupFixture();
    runIncrementalBackup({ dataDir });
    const stage = path.join(dataDir, "backup", "latest", ".syn-backup-stage");

    // Live PID must still block
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.writeFileSync(
      path.join(stage, "lock.json"),
      JSON.stringify({ pid: process.pid, bootedAt: Math.round(Date.now() / 1000 - os.uptime()), kind: "backup" }),
    );
    fs.writeFileSync(path.join(dataDir, "settings.json"), '{"v":2}');
    expect(() => runIncrementalBackup({ dataDir })).toThrow(String(process.pid));

    // Dead PID (e.g. SIGKILL crash) must auto-recover
    fs.writeFileSync(
      path.join(stage, "lock.json"),
      JSON.stringify({ pid: 99999999, bootedAt: Math.round(Date.now() / 1000 - os.uptime()), kind: "backup" }),
    );
    const res = runIncrementalBackup({ dataDir });
    expect(res.copiedCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(stage)).toBe(false);
  });

  it("supports restoreBackup({ dryRun: true }) / previewRestoreBackup without mutating disk", () => {
    const { dataDir } = setupBackupFixture();
    fs.mkdirSync(path.join(dataDir, "threads"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "threads", "keep.jsonl"), "keep\n");
    fs.writeFileSync(path.join(dataDir, "threads", "deleted-after.jsonl"), "will-add\n");
    runIncrementalBackup({ dataDir });

    // Mutate live dataDir after backup
    fs.rmSync(path.join(dataDir, "threads", "deleted-after.jsonl"));
    fs.writeFileSync(path.join(dataDir, "settings.json"), '{"v":99}');
    fs.writeFileSync(path.join(dataDir, "threads", "extra.jsonl"), "will-remove\n");

    const preview = restoreBackup({ dataDir, dryRun: true });
    const directPreview = previewRestoreBackup({ dataDir });
    expect(preview).toEqual(directPreview);
    expect(preview).toMatchObject({
      dryRun: true,
      diff: {
        added: ["threads/deleted-after.jsonl"],
        removed: ["threads/extra.jsonl"],
      },
    });
    expect(preview.diff.updated).toContain("settings.json");
    expect(preview.diff.unchanged).toContain("threads/keep.jsonl");
    // No disk changes happened
    expect(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).toBe('{"v":99}');
    expect(fs.existsSync(path.join(dataDir, "threads", "extra.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "threads", "deleted-after.jsonl"))).toBe(false);
  });
});
