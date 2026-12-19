import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ProtectedKeyStore } from "../infra/secretStore";
import { AccountVault } from "./accountVault";
import { verifyMagpieColdBackup } from "./magpieCutover";
import { McpVault } from "./mcpVault";

function rawSealV1(key: Buffer, plaintext: Buffer | string, aad: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  return JSON.stringify({
    v: 1,
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  });
}

afterEach(() => vi.unstubAllEnvs());

it("decrypts legacy raw createCipheriv ciphertexts in AccountVault and roundtrips sealCutoverBackup", () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-gw-compat-av-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const stateDir = join(dataDir, "gateway");
  const accountsDir = join(stateDir, "accounts");
  fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });

  const key = new ProtectedKeyStore({
    dataDir,
    purpose: "account-vault",
    scope: resolve(stateDir),
    existingCiphertext: false,
  }).loadOrCreateProtectedKey();

  const payload = {
    sequence: 1,
    entries: [
      {
        provider: "cursor",
        accountId: "legacy-user",
        alias: "Legacy",
        generation: 1,
        auth: { access: "legacy-access-token-1234", refresh_token: "legacy-refresh-token-5678" },
      },
    ],
  };

  fs.writeFileSync(
    join(accountsDir, "vault.json"),
    rawSealV1(key, JSON.stringify(payload), Buffer.from("syn-account-vault-v1")),
    { mode: 0o600 },
  );

  const vault = new AccountVault({ dataDir, stateDir });
  expect(vault.list()).toEqual([{ provider: "cursor", accountId: "legacy-user", alias: "Legacy" }]);
  expect(vault.getAuth("cursor", "legacy-user")).toMatchObject({
    access: "legacy-access-token-1234",
    refresh_token: "legacy-refresh-token-5678",
  });

  // Verify sealCutoverBackup produces legacy-compatible { v: 1, nonce, tag, data } readable by raw createDecipheriv
  const cutoverSealed = JSON.parse(
    vault.sealCutoverBackup("cursor", "legacy-user", { access: "legacy-access-token-1234" }),
  );
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(cutoverSealed.nonce, "base64"));
  decipher.setAAD(Buffer.from("syn-account-cutover-v1\0cursor/legacy-user"));
  decipher.setAuthTag(Buffer.from(cutoverSealed.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(cutoverSealed.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
  expect(JSON.parse(plain)).toEqual({ access: "legacy-access-token-1234" });
});

it("decrypts legacy raw createCipheriv ciphertexts in McpVault losslessly", () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-gw-compat-mcp-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const stateDir = join(dataDir, "account-gateway");
  const mcpDir = join(stateDir, "mcp");
  fs.mkdirSync(mcpDir, { recursive: true, mode: 0o700 });

  const key = new ProtectedKeyStore({
    dataDir,
    purpose: "mcp-vault",
    scope: stateDir,
    legacyPointerPath: join(mcpDir, "vault.key"),
    legacyPaths: [join(mcpDir, "mcp-seal.json")],
    existingCiphertext: false,
  }).loadOrCreateProtectedKey();

  const entries = {
    "svc-alpha": {
      accessToken: "mcp-legacy-access-9999",
      refreshToken: "mcp-legacy-refresh-8888",
      env: { API_SECRET: "secret-val-7777" },
    },
  };

  fs.writeFileSync(
    join(mcpDir, "vault.json"),
    rawSealV1(key, JSON.stringify(entries), Buffer.from("syn-mcp-vault-v1")),
    { mode: 0o600 },
  );

  const vault = new McpVault(stateDir);
  expect(vault.get("svc-alpha")).toEqual(entries["svc-alpha"]);
});

it("decrypts legacy raw createCipheriv cold backup archives in magpieCutover losslessly", () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const backupRoot = fs.mkdtempSync(join(tmpdir(), "syn-gw-compat-cutover-"));
  const snapshotDir = join(backupRoot, "2026-12-07-legacy");
  onTestFinished(() => {
    if (fs.existsSync(snapshotDir)) fs.chmodSync(snapshotDir, 0o700);
    fs.rmSync(backupRoot, { recursive: true, force: true });
  });
  fs.chmodSync(backupRoot, 0o700);

  const key = new ProtectedKeyStore({
    dataDir: backupRoot,
    purpose: "magpie-cold-backup",
    scope: resolve(backupRoot),
    existingCiphertext: false,
  }).loadOrCreateProtectedKey();

  fs.mkdirSync(snapshotDir, { mode: 0o700 });

  const rawLogins = JSON.stringify({ cursor: [{ accountId: "u1", on: true, auth: { access: "tok" } }] });
  const sealed = rawSealV1(key, rawLogins, Buffer.from("syn-magpie-cold-backup-v1:logins.json"));
  const sealedName = "logins.json.sealed";
  fs.writeFileSync(join(snapshotDir, sealedName), sealed, { mode: 0o400 });

  const createdAt = "2026-12-07T00:00:00.000Z";
  const retentionDays = 30;
  const expiresAfter = new Date(Date.parse(createdAt) + retentionDays * 86400000).toISOString();
  const body = {
    createdAt,
    retentionDays,
    expiresAfter,
    files: [
      {
        file: sealedName,
        size: Buffer.byteLength(sealed),
        sha256: createHash("sha256").update(sealed).digest("hex"),
        mode: 0o400,
      },
    ],
  };

  const stable = (value: unknown): string =>
    Array.isArray(value)
      ? `[${value.map(stable).join(",")}]`
      : value && typeof value === "object"
        ? `{${Object.keys(value as Record<string, unknown>)
            .sort()
            .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
            .join(",")}}`
        : JSON.stringify(value);

  const manifestHmac = createHmac("sha256", key)
    .update("syn-magpie-cold-backup-manifest-v1\0")
    .update(stable(body))
    .digest("hex");

  fs.writeFileSync(
    join(snapshotDir, "manifest.json"),
    JSON.stringify({ ...body, manifestHmac }),
    { mode: 0o400 },
  );
  fs.chmodSync(snapshotDir, 0o500);

  const verified = verifyMagpieColdBackup({ backupDir: snapshotDir });
  expect(verified).toMatchObject({ ok: true, fileCount: 1, verifiedCount: 1, readOnly: true, errors: [] });
});
