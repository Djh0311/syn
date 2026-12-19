import fs from "node:fs";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { clearProtectedKeyCacheForTests, describeSecretBackend, loadOrCreateProtectedKey, ProtectedKeyStore } from "./secretStore";
import { McpVault } from "../account-gateway/mcpVault";

vi.mock("node:child_process", async imported => ({ ...await imported<typeof import("node:child_process")>(), spawnSync: vi.fn() }));

vi.mock("node:os", async imported => ({ ...await imported<typeof import("node:os")>(), hostname: vi.fn(() => "old-mac") }));
function mac() {
  vi.stubEnv("SYN_SECRET_STORE", undefined);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  onTestFinished(() => { Object.defineProperty(process, "platform", platform); });
}
function fixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-key-test-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, purpose: "test", scope: "isolation" };
}
afterEach(() => {
  clearProtectedKeyCacheForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(spawnSync).mockReset();
  vi.mocked(hostname).mockReset();
});

it("derives repeatable, isolated keys from a private root without exposing it in diagnostics", () => {
  const o = fixture();
  const a = loadOrCreateProtectedKey(o);
  expect(a.key).toHaveLength(32);
  expect(loadOrCreateProtectedKey(o).key.equals(a.key)).toBe(true);
  expect(loadOrCreateProtectedKey({ ...o, purpose: "other" }).key.equals(a.key)).toBe(false);
  expect(loadOrCreateProtectedKey({ ...o, scope: "other" }).key.equals(a.key)).toBe(false);
  const description = new ProtectedKeyStore(o).describeSecretBackend();
  expect(description).toEqual({ keyPath: a.keyPath, backend: expect.stringMatching(/^(?:macos|wsl|linux)-protected-file$/) });
  expect(fs.statSync(a.keyPath!).mode & 0o777).toBe(0o600);
  expect(fs.statSync(join(o.dataDir, "keystore")).mode & 0o777).toBe(0o700);
  expect(fs.readFileSync(a.keyPath!).equals(a.key)).toBe(false);
});

it.each(["vault.key", "ops-secret.key", "mcp-seal.json"])("wraps a legacy %s without changing its bytes or mode", file => {
  const o = fixture(), path = join(o.dataDir, file), old = randomBytes(32);
  const bytes = file.endsWith(".json") ? Buffer.from(JSON.stringify(old.toString("base64"))) : old;
  fs.writeFileSync(path, bytes, { mode: 0o600 });
  const options = { ...o, legacyPointerPath: path, existingCiphertext: true };
  const nonce = randomBytes(12), plaintext = Buffer.from("synthetic previously sealed data");
  const seal = createCipheriv("aes-256-gcm", old, nonce);
  const ciphertext = Buffer.concat([seal.update(plaintext), seal.final()]);
  expect(loadOrCreateProtectedKey(options).key.equals(old)).toBe(true);
  clearProtectedKeyCacheForTests();
  expect(loadOrCreateProtectedKey(options).key.equals(old)).toBe(true);
  const saved = fs.readFileSync(path);
  expect(saved).toEqual(bytes);
  const rollbackKey = file.endsWith(".json") ? Buffer.from(JSON.parse(saved.toString("utf8")), "base64") : saved;
  const open = createDecipheriv("aes-256-gcm", rollbackKey, nonce);
  open.setAuthTag(seal.getAuthTag());
  expect(Buffer.concat([open.update(ciphertext), open.final()])).toEqual(plaintext);
  expect(fs.statSync(path).mode & 0o777).toBe(0o600);
});

it.each(["symlink", "link", "mode", "missing"])("refuses an unsafe root: %s", kind => {
  const o = fixture(), { keyPath } = loadOrCreateProtectedKey(o);
  if (kind === "mode") fs.chmodSync(keyPath!, 0o644);
  else if (kind === "link") fs.linkSync(keyPath!, join(o.dataDir, "link"));
  else {
    fs.renameSync(keyPath!, join(o.dataDir, "other"));
    if (kind === "symlink") fs.symlinkSync(join(o.dataDir, "other"), keyPath!);
  }
  clearProtectedKeyCacheForTests(); // Model a cold process reopening the store.
  expect(() => loadOrCreateProtectedKey(o)).toThrow("Protected key store unavailable");
});

it("uses only stdin for Keychain commands and reports the protected fallback when locked", () => {
  const o = fixture();
  vi.stubEnv("SYN_SECRET_STORE", undefined);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const mocked = vi.mocked(spawnSync);
  const legacy = join(o.dataDir, "old.key");
  const material = randomBytes(32);
  fs.writeFileSync(legacy, material, { mode: 0o600 });
  let saved = "", locked = false;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    mocked.mockImplementation((bin, argv, options) => {
      expect(bin).toBe("/usr/bin/security");
      expect(argv).toEqual(["-i"]);
      const input = String((options as { input: string }).input);
      expect(input).toContain('-s "syn-v2.test" -a "isolation"');
      if (input.startsWith("add-generic-password")) saved = / -w ([\w-]+)\n$/.exec(input)?.[1] ?? "";
      return { stdout: locked ? "" : saved ? "security> " + saved + "\n" : "", stderr: locked ? "interaction not allowed" : saved ? "" : "could not be found in the keychain", status: 0 } as SpawnSyncReturns<string>;
    });
    const options = { ...o, legacyPaths: [legacy], existingCiphertext: true };
    const chain = loadOrCreateProtectedKey(options);
    expect(chain).toMatchObject({ backend: "macos-keychain", keychainService: "syn-v2.test" });
    expect(chain.key.equals(material)).toBe(true);
    expect(fs.readFileSync(legacy)).toEqual(material);
    locked = true;
    clearProtectedKeyCacheForTests();
    const fallback = loadOrCreateProtectedKey(options);
    expect(fallback.backend).toBe("macos-protected-file");
    expect(fallback.key.equals(material)).toBe(true);
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const count = mocked.mock.calls.length;
    expect(loadOrCreateProtectedKey(options).key.equals(material)).toBe(true);
    expect(mocked.mock.calls).toHaveLength(count);
  } finally {
    mocked.mockReset();
    Object.defineProperty(process, "platform", platform);
  }
});

it("preserves the 0.1.7 MCP key slot and decrypts the unchanged ciphertext with its old reader", () => {
  const o = fixture(), dir = join(o.dataDir, "mcp");
  fs.mkdirSync(dir, { mode: 0o700 });
  const key = randomBytes(32), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("syn-mcp-vault-v1"));
  const data = Buffer.concat([cipher.update(JSON.stringify({ demo: { accessToken: "sample-synthetic-grant" } })), cipher.final()]);
  const box = JSON.stringify({ v: 1, nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
  fs.writeFileSync(join(dir, "vault.key"), key, { mode: 0o600 });
  fs.writeFileSync(join(dir, "vault.json"), box, { mode: 0o600 });
  expect(new McpVault(o.dataDir).hasAuth("demo").authenticated).toBe(true);
  // 0.1.7 McpVault.loadKey accepts the existing slot only as a 32-byte key.
  const legacyKey = fs.readFileSync(join(dir, "vault.key"));
  expect(legacyKey).toHaveLength(32);
  expect(legacyKey).toEqual(key);
  expect(fs.statSync(join(dir, "vault.key")).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(join(dir, "vault.json"), "utf8")).toBe(box);
  const open = createDecipheriv("aes-256-gcm", legacyKey, nonce);
  open.setAAD(Buffer.from("syn-mcp-vault-v1"));
  open.setAuthTag(cipher.getAuthTag());
  expect(JSON.parse(Buffer.concat([open.update(data), open.final()]).toString())).toHaveProperty("demo.accessToken", "sample-synthetic-grant");
});

it.each(["dead pid", "expired pid", "old empty lock"])("recovers a stale keys lock: %s", kind => {
  const o = fixture(), dir = join(o.dataDir, "keystore"), lock = join(dir, ".keys.lock");
  const material = loadOrCreateProtectedKey(o).key;
  clearProtectedKeyCacheForTests();
  const createdAt = kind === "dead pid" ? Date.now() : Date.now() - 31_000;
  if (kind === "dead pid") vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect([pid, signal]).toEqual([12345, 0]);
    throw Object.assign(Error(), { code: "ESRCH" });
  });
  fs.writeFileSync(lock, kind === "old empty lock" ? "" : JSON.stringify({ pid: kind === "dead pid" ? 12345 : process.pid, createdAt }), { mode: 0o600 });
  if (kind === "old empty lock") fs.utimesSync(lock, new Date(createdAt), new Date(createdAt));
  expect(describeSecretBackend(o).backend).toMatch(/-protected-file$/);
  expect(loadOrCreateProtectedKey(o).key).toEqual(material);
  expect(fs.existsSync(lock)).toBe(false);
});

it("looks up one scope in Keychain only once across 20 key and diagnostic reads", () => {
  const o = { ...fixture(), purpose: "mcp-vault" };
  mac();
  const material = randomBytes(32);
  vi.mocked(spawnSync).mockReturnValue({ stdout: material.toString("base64url") + "\n", stderr: "", status: 0 } as SpawnSyncReturns<string>);
  for (let i = 0; i < 20; i++) {
    const result = loadOrCreateProtectedKey(o);
    expect(result.key).toEqual(material);
    result.key.fill(0); // Callers must not mutate the cached key.
    expect(describeSecretBackend(o)).toEqual({ backend: "macos-keychain", keychainService: "syn-v2.mcp-vault" });
  }
  expect(spawnSync).toHaveBeenCalledTimes(1);
});

it("rewraps a hostname-derived Mac fallback from Keychain, then reuses a persistent machine salt", () => {
  const o = { ...fixture(), existingCiphertext: true };
  mac();
  const originalRead = fs.readFileSync.bind(fs);
  vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    if (file === "/etc/machine-id" || file === "/var/lib/dbus/machine-id") throw Object.assign(Error(), { code: "ENOENT" });
    return originalRead(file, options);
  });
  const dir = join(o.dataDir, "keystore");
  fs.mkdirSync(dir, { mode: 0o700 });
  const root = randomBytes(32), key = randomBytes(32), nonce = randomBytes(12);
  const slot = JSON.stringify([o.purpose, o.scope]);
  const file = join(dir, createHash("sha256").update(slot).digest("hex") + ".json");
  vi.mocked(hostname).mockReturnValue("old-mac");
  const oldDerived = Buffer.from(hkdfSync("sha256", root, hostname(), "syn-v2:" + slot, 32));
  const box = createCipheriv("aes-256-gcm", oldDerived, nonce);
  box.setAAD(Buffer.from(slot));
  const data = Buffer.concat([box.update(key), box.final()]);
  const old = JSON.stringify({ kind: "wrapped", nonce: nonce.toString("base64"), tag: box.getAuthTag().toString("base64"), data: data.toString("base64") });
  fs.writeFileSync(join(dir, "root.key"), root, { mode: 0o600 });
  fs.writeFileSync(file, old, { mode: 0o600 });
  vi.mocked(hostname).mockReturnValue("new-mac");
  vi.mocked(spawnSync).mockReturnValue({ stdout: key.toString("base64url") + "\n", stderr: "", status: 0 } as SpawnSyncReturns<string>);

  expect(loadOrCreateProtectedKey(o).key).toEqual(key);
  const wrapped = fs.readFileSync(file, "utf8");
  expect(wrapped).not.toBe(old);
  expect(JSON.parse(wrapped).kind).toBe("wrapped");
  const salt = join(dir, "machine-salt");
  const bytes = fs.readFileSync(salt);
  expect(bytes).toHaveLength(32);
  expect(fs.statSync(salt).mode & 0o777).toBe(0o600);
  vi.mocked(hostname).mockReturnValue("another-mac");
  vi.stubEnv("SYN_SECRET_STORE", "file");
  clearProtectedKeyCacheForTests();
  expect(loadOrCreateProtectedKey(o)).toMatchObject({ key, backend: "macos-protected-file" });
  expect(fs.readFileSync(salt)).toEqual(bytes);
  expect(fs.readFileSync(file, "utf8")).toBe(wrapped);
});
