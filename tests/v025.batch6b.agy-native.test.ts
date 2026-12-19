import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  deactivateAgyNativeRefreshAccount,
  prepareManagedAgyHome,
  readAgyNativeRefreshState,
  readDiskAgyNativeAccess,
  safeAgyHomeSegment,
} from "../src/account-gateway/agyNativeRefresh";

const accountId = "batch6b-agy@example.test";
const refresh = "batch6b-refresh-grant";
const access = "batch6b-access-token";

function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b6b-agy-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockDarwin() {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  onTestFinished(() => platform.mockRestore());
}

function fixture() {
  const root = tmpdir();
  const dataDir = path.join(root, "data");
  const homes = path.join(root, "agy-homes");
  fs.mkdirSync(homes, { recursive: true, mode: 0o700 });
  const homeDir = path.join(homes, safeAgyHomeSegment(accountId));
  const cliDir = path.join(homeDir, "antigravity-cli");
  const acpDir = path.join(homeDir, "antigravity-acp");
  const cliFile = path.join(cliDir, "antigravity-oauth-token");
  const acpFile = path.join(acpDir, "acp_token.json");
  const input = {
    dataDir,
    accountId,
    allowedRoots: [homes],
    verifyLiveAccount: () => ({
      accountId,
      authEpoch: 7,
      access,
      refresh,
      expiresMs: Date.now() + 3600_000,
      project: "batch6b-project",
    }),
  };
  return { root, dataDir, homes, homeDir, cliDir, acpDir, cliFile, acpFile, input };
}

test("X-1 darwin fallback prepares, reads, and deactivates AGY native token files with real filesystem", () => {
  mockDarwin();
  const f = fixture();
  const prepared = prepareManagedAgyHome(f.input);
  expect(prepared.homeDir).toBe(f.homeDir);
  for (const dir of [f.homeDir, f.cliDir, f.acpDir]) expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  for (const file of [f.cliFile, f.acpFile]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);

  const cli = JSON.parse(fs.readFileSync(f.cliFile, "utf8"));
  expect(cli).toMatchObject({ auth_method: "consumer", id_token_email: accountId });
  expect(cli.token).toMatchObject({ access_token: access, refresh_token: refresh, token_type: "Bearer" });
  const acp = JSON.parse(fs.readFileSync(f.acpFile, "utf8"));
  expect(acp).toMatchObject({ token: access, refresh_token: refresh, project_id: "batch6b-project" });

  expect(
    readDiskAgyNativeAccess({
      dataDir: f.dataDir,
      accountId,
      currentAuthEpoch: 7,
      expectedRefresh: refresh,
      allowedRoots: [f.homes],
    }),
  ).toMatchObject({ access, authEpoch: 7 });

  const removed = deactivateAgyNativeRefreshAccount({
    dataDir: f.dataDir,
    accountId,
    newAuthEpoch: 8,
    reason: "batch6b test cleanup",
    allowedRoots: [f.homes],
  });
  expect(removed.removedFiles).toBe(2);
  expect(fs.existsSync(f.cliFile)).toBe(false);
  expect(fs.existsSync(f.acpFile)).toBe(false);
});

test("X-1 darwin fallback rejects symlinked token directories and files without touching their targets", () => {
  mockDarwin();
  const dirCase = fixture();
  prepareManagedAgyHome(dirCase.input);
  const outsideDir = path.join(dirCase.root, "outside-cli");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSentinel = path.join(outsideDir, "antigravity-oauth-token");
  fs.writeFileSync(outsideSentinel, "outside must survive\n");
  fs.rmSync(dirCase.cliDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, dirCase.cliDir, "dir");
  expect(() => prepareManagedAgyHome(dirCase.input)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(fs.readFileSync(outsideSentinel, "utf8")).toBe("outside must survive\n");

  const fileCase = fixture();
  prepareManagedAgyHome(fileCase.input);
  const outsideFile = path.join(fileCase.root, "outside-token.json");
  fs.writeFileSync(outsideFile, "outside token must survive\n");
  fs.rmSync(fileCase.cliFile);
  fs.symlinkSync(outsideFile, fileCase.cliFile, "file");
  expect(() => prepareManagedAgyHome(fileCase.input)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside token must survive\n");
});

test("EA-058 managedHome is registered before token writes so a later failure can still be cleaned", () => {
  mockDarwin();
  const f = fixture();
  const originalWriteFileSync = fs.writeFileSync;
  const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation(((file: unknown, data: unknown, ...rest: unknown[]) => {
    if (typeof file === "number" && typeof data === "string" && data.includes('"project_id"')) {
      throw new Error("injected ACP token write failure");
    }
    return (originalWriteFileSync as (...args: unknown[]) => unknown)(file, data, ...rest);
  }) as typeof fs.writeFileSync);
  expect(() => prepareManagedAgyHome(f.input)).toThrow("injected ACP token write failure");
  writeSpy.mockRestore();

  const registered = readAgyNativeRefreshState(f.dataDir).state.accounts.find((row) => row.accountId === accountId);
  expect(registered?.managedHome).toBe(f.homeDir);
  expect(fs.existsSync(f.cliFile)).toBe(true);

  const removed = deactivateAgyNativeRefreshAccount({
    dataDir: f.dataDir,
    accountId,
    newAuthEpoch: 8,
    reason: "cleanup after partial prepare",
    allowedRoots: [f.homes],
  });
  expect(removed.removedFiles).toBeGreaterThanOrEqual(1);
  expect(fs.existsSync(f.cliFile)).toBe(false);
});

test("EA-059 missing ACP directory does not hide CLI cleanup; non-ENOENT cleanup failures stay visible", () => {
  mockDarwin();
  const missing = fixture();
  prepareManagedAgyHome(missing.input);
  fs.rmSync(missing.acpDir, { recursive: true, force: true });
  const removed = deactivateAgyNativeRefreshAccount({
    dataDir: missing.dataDir,
    accountId,
    newAuthEpoch: 8,
    reason: "cleanup with missing acp dir",
    allowedRoots: [missing.homes],
  });
  expect(removed.removedFiles).toBe(1);
  expect(fs.existsSync(missing.cliFile)).toBe(false);

  const symlinked = fixture();
  prepareManagedAgyHome(symlinked.input);
  const outsideDir = path.join(symlinked.root, "outside-cli");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "antigravity-oauth-token");
  fs.writeFileSync(outsideFile, "must not be deleted\n");
  fs.rmSync(symlinked.cliDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, symlinked.cliDir, "dir");
  expect(() =>
    deactivateAgyNativeRefreshAccount({
      dataDir: symlinked.dataDir,
      accountId,
      newAuthEpoch: 8,
      reason: "cleanup with symlinked cli dir",
      allowedRoots: [symlinked.homes],
    }),
  ).toThrowError(expect.objectContaining({ status: 403 }));
  expect(fs.readFileSync(outsideFile, "utf8")).toBe("must not be deleted\n");

  const fileSymlink = fixture();
  prepareManagedAgyHome(fileSymlink.input);
  const outsideToken = path.join(fileSymlink.root, "outside-token.json");
  fs.writeFileSync(outsideToken, "must not be deleted\n");
  fs.rmSync(fileSymlink.cliFile);
  fs.symlinkSync(outsideToken, fileSymlink.cliFile, "file");
  expect(() =>
    deactivateAgyNativeRefreshAccount({
      dataDir: fileSymlink.dataDir,
      accountId,
      newAuthEpoch: 8,
      reason: "cleanup with symlinked cli token",
      allowedRoots: [fileSymlink.homes],
    }),
  ).toThrowError(expect.objectContaining({ status: 403 }));
  expect(fs.readFileSync(outsideToken, "utf8")).toBe("must not be deleted\n");

  const tempSymlink = fixture();
  prepareManagedAgyHome(tempSymlink.input);
  const outsideTemp = path.join(tempSymlink.root, "outside-temp.json");
  fs.writeFileSync(outsideTemp, "temp target must survive\n");
  const tempLink = path.join(tempSymlink.cliDir, ".syn-agy-tok-00000000-0000-4000-8000-000000000000.tmp");
  fs.symlinkSync(outsideTemp, tempLink, "file");
  deactivateAgyNativeRefreshAccount({
    dataDir: tempSymlink.dataDir,
    accountId,
    newAuthEpoch: 8,
    reason: "cleanup with symlinked legacy temp file",
    allowedRoots: [tempSymlink.homes],
  });
  expect(fs.existsSync(tempLink)).toBe(false);
  expect(fs.readFileSync(outsideTemp, "utf8")).toBe("temp target must survive\n");
});
