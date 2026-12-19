import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { setAccountRenewalOwner } from "../shared/renewalOwnership";
import { updateSelector } from "../infra/gateway/selector";
import { AccountVault, TransientRenewalError, StaleAuthWriteError, accountResponseMask, maskAccountSecrets } from "./accountVault";

const id = { provider: "cursor", accountId: "synthetic-account" };
const grant = "fixture-vault-access-alpha";
const refresh = "fixture-vault-refresh-beta";
const auth = (expires = Date.now() + 300_000) => ({ access: grant, refresh_token: refresh, expires, project: "example" });
function fixture(renew?: (provider: string, id: string) => Promise<void>) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-account-vault-")), stateDir = join(dataDir, "gateway");
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const paths = { dataDir, stateDir };
  return { paths, vault: new AccountVault(paths, renew), own: () => setAccountRenewalOwner(dataDir, { ...id, owner: "syn-gateway" }) };
}
afterEach(() => vi.unstubAllEnvs());
it("seals auth on disk, tracks a non-secret roster and detects tampering", () => {
  const f = fixture();
  f.vault.import({ ...id, auth: auth(), alias: "Work" });
  f.vault.setPreferred(id.provider, id.accountId, true);
  const dir = join(f.paths.stateDir, "accounts"), file = join(dir, "vault.json");
  const raw = fs.readFileSync(file, "utf8");
  expect(raw).not.toContain(grant);
  expect(raw).not.toContain(refresh);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const reopened = new AccountVault(f.paths);
  expect(reopened.getAuth(id.provider, id.accountId)).toMatchObject({ access: grant, refresh_token: refresh });
  expect(reopened.list()).toEqual([{ ...id, alias: "Work", preferred: true }]);
  expect(JSON.parse(fs.readFileSync(join(dir, "roster.json"), "utf8"))).toEqual(reopened.list());
  expect(maskAccountSecrets("details " + grant + " and " + refresh)).toBe("details [REDACTED] and [REDACTED]");
  const encode = new TextEncoder(), decode = new TextDecoder(), mask = accountResponseMask();
  const fragments = [mask(encode.encode(grant.slice(0, 11))), mask(encode.encode(grant.slice(11))), mask()];
  expect(fragments.map(bytes => decode.decode(bytes)).join("")).toBe("[REDACTED]");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), tag: "invalid" }));
  expect(() => reopened.list()).toThrow("Account vault unavailable");
});
it("blocks Claude identities and plans on reads, writes, imports and leases", async () => {
  const { vault } = fixture();
  for (const action of [() => vault.getAuth("plugin:claude-team", "a"), () => vault.delete("claude", "a"),
    () => vault.import({ ...id, plan: "Claude Team", auth: auth() }),
    () => vault.import({ ...id, auth: { ...auth(), provider: "anthropic" } }),
    () => vault.beginAuthOp("claude-team", "a")]) expect(action).toThrow(expect.objectContaining({ statusCode: 403 }));
  await expect(vault.issueLease({ provider: "Claude Team", accountId: "a", requester: "fixture", ttlSec: 5 })).rejects.toMatchObject({ statusCode: 403 });
});
it("rejects stale, cancelled and timed-out writes, including delete/reimport ABA", () => {
  const { vault, own } = fixture(), args = [id.provider, id.accountId] as const;
  vault.upsert(id, auth());
  expect(() => vault.beginAuthOp(...args)).toThrow(expect.objectContaining({ statusCode: 409 }));
  own();
  const old = vault.beginAuthOp(...args), next = vault.beginAuthOp(...args);
  vault.commitAuthOp(...args, next.opId, next.authEpoch, { access: "updated-fixture-access" });
  expect(() => vault.commitAuthOp(...args, old.opId, old.authEpoch, auth())).toThrow(StaleAuthWriteError);
  const cancelled = vault.beginAuthOp(...args);
  vault.cancelAuthOp(cancelled.opId);
  expect(() => vault.commitAuthOp(...args, cancelled.opId, cancelled.authEpoch, auth())).toThrow(StaleAuthWriteError);
  const timed = vault.beginAuthOp(...args, { ttlMs: 1 });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10);
  try { expect(() => vault.commitAuthOp(...args, timed.opId, timed.authEpoch, auth())).toThrow(StaleAuthWriteError); }
  finally { clock.mockRestore(); }
  const beforeDelete = vault.beginAuthOp(...args);
  vault.delete(...args);
  vault.upsert(id, auth());
  expect(() => vault.commitAuthOp(...args, beforeDelete.opId, beforeDelete.authEpoch, auth())).toThrow(StaleAuthWriteError);
});
it("issues access-only leases, coalesces an owned refresh and never renews a borrowed account", async () => {
  const renew = vi.fn(async (p: string, a: string) => {
    const op = f.vault.beginAuthOp(p, a);
    f.vault.commitAuthOp(p, a, op.opId, op.authEpoch, auth());
  });
  const f = fixture(renew), request = { ...id, requester: "consumer", ttlSec: 120 };
  f.vault.upsert(id, auth(Date.now() + 30_000));
  const borrowed = await f.vault.issueLease(request);
  expect(renew).not.toHaveBeenCalled();
  expect(borrowed.expiresAt).toBeLessThan(Date.now() + 60_000);
  expect(borrowed).toMatchObject({ renewable: false, access: grant, project: "example" });
  expect(JSON.stringify(borrowed)).not.toContain(refresh);
  expect(JSON.stringify(f.vault.listActiveLeases())).not.toContain(grant);
  expect(f.vault.revokeLease(borrowed.leaseId)).toBe(true);
  f.own();
  const leases = await Promise.all(Array.from({ length: 3 }, () => f.vault.issueLease(request)));
  expect(renew).toHaveBeenCalledTimes(1);
  expect(new Set(leases.map(l => l.leaseId)).size).toBe(1);
  expect(f.vault.listActiveLeases()).toHaveLength(1);
  expect(leases.every(l => l.expiresAt > Date.now() + 60_000)).toBe(true);
  f.vault.setHeld(id.provider, id.accountId, true);
  expect(f.vault.listActiveLeases()).toEqual([]);
  await expect(f.vault.issueLease(request)).rejects.toMatchObject({ statusCode: 409 });
  f.vault.upsert({ ...id, held: false }, { ...auth(), access: refresh });
  await expect(f.vault.issueLease(request)).rejects.toMatchObject({ statusCode: 409 });
});

it("F11: rechecks selector exclusion after an in-flight lease renewal", async () => {
  let started!: () => void, release!: () => void;
  const seen = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async (provider, accountId) => {
    const op = f.vault.beginAuthOp(provider, accountId);
    started();
    await gate;
    f.vault.commitAuthOp(provider, accountId, op.opId, op.authEpoch, auth());
  });
  f.vault.upsert(id, auth(Date.now() - 1000));
  f.own();
  const pending = f.vault.issueLease({ ...id, requester: "fixture", ttlSec: 60 });
  const result = expect(pending).rejects.toMatchObject({ statusCode: 409 });
  await seen;
  updateSelector(f.paths.dataDir, s => { s.excluded[id.provider] = [id.accountId]; });
  release();
  await result;
  expect(f.vault.listActiveLeases()).toEqual([]);
});

it("borrows normalized native auth with allowlisted fields and no refresh at any depth", async () => {
  const { vault } = fixture();
  const codex = { provider: "codex", accountId: "fixture-vault-codex" };
  const agy = { provider: "antigravity", accountId: "fixture-vault-agy" };
  const expires = Math.floor(Date.now() / 1000 + 7200) * 1000;
  vault.upsert(codex, { tokens: { access_token: "fixture-vault-codex-access", id_token: "fixture-vault-codex-id",
    account_id: "fixture-codex-workspace", refresh_token: "fixture-vault-codex-refresh" }, expires,
    last_refresh: "2025-07-01T00:00:00Z", extra: { refresh_token: "fixture-vault-extra-refresh" } });
  vault.upsert(agy, { access_token: "fixture-vault-agy-access", refresh_token: "fixture-vault-agy-refresh", expiry_date: expires, project: "demo-agy-project" });
  for (const [identity, expected] of [[codex, { idToken: "fixture-vault-codex-id", chatgptAccountId: "fixture-codex-workspace",
    lastRefresh: "2025-07-01T00:00:00.000Z" }], [agy, { project: "demo-agy-project", expiryTimestamp: expires / 1000 }]] as const) {
    const reply = await vault.issueLease({ ...identity, requester: "synthetic-client", ttlSec: 900 });
    expect(reply).toMatchObject({ ...expected, renewable: false });
    expect(reply.expiresAt).toBe(expires);
    expect(await vault.issueLease({ ...identity, requester: "default-ttl-client" })).toMatchObject({ ttlSec: 900, expiresAt: expires });
    expect(JSON.stringify(reply)).not.toMatch(/"refresh(?:_token)?"|fixture-vault-.*-refresh|extra/);
  }
  expect(JSON.stringify(vault.listActiveLeases())).not.toContain("fixture-vault-codex-id");
  expect(maskAccountSecrets("fixture-vault-codex-id")).toBe("[REDACTED]");
});

it("reuses matching plugin TTLs without shortening an existing lease", async () => {
  const {vault} = fixture(), request = {...id,requester:"fixture-plugin",ttlSec:900};
  vault.upsert(id,auth(Date.now()+3600_000));
  const first = await vault.issueLease(request);
  const short = await vault.issueLease({...request,ttlSec:5});
  expect(short.leaseId).not.toBe(first.leaseId);
  expect(short.ttlSec).toBe(5);
  expect((await vault.issueLease(request)).leaseId).toBe(first.leaseId);
  expect(vault.listActiveLeases().find(l=>l.leaseId===first.leaseId)?.expiresAt).toBe(first.expiresAt);
});

it("revalidates membership and expiry before using an existing grant after a transient renewal failure",async()=>{
  let error:Error = new TransientRenewalError("fixture");
  const f = fixture(async()=>{throw error;});
  const request = {...id,requester:"fixture",ttlSec:500};
  f.vault.upsert(id,auth(Date.now()+180_000));
  f.own();
  expect(await f.vault.issueLease(request)).toMatchObject({access:grant,renewable:false});
  for (error of [Error("invalid_grant"),Object.assign(Error("unauthorized"),{status:401})])
    await expect(f.vault.issueLease(request)).rejects.toBe(error);
  error = new TransientRenewalError("fixture");
  f.vault.upsert(id,auth(Date.now()+119_000));
  await expect(f.vault.issueLease(request)).rejects.toBe(error);
  f.vault.upsert(id,auth(Date.now()+180_000));
  updateSelector(f.paths.dataDir,s=>{s.excluded.cursor=[id.accountId];});
  await expect(f.vault.issueLease(request)).rejects.toMatchObject({statusCode:409});
});

it("isolates an authenticated malformed account without losing it on an unrelated metadata write",()=>{
  const {vault}=fixture();
  vault.upsert(id,auth());
  const storage = vault as unknown as {read():{entries:unknown[];sequence:number;unreadable?:unknown[]};file:string;seal(data:unknown,aad:Buffer):string};
  const data=storage.read();
  const invalid={provider:"warp",accountId:"damaged",generation:0,auth:{access:"fixture-unreadable"},futureField:"preserve"};
  fs.writeFileSync(storage.file,storage.seal({sequence:data.sequence,entries:[...data.entries,invalid]},Buffer.from("syn-account-vault-v1")));
  expect(vault.list().map(a=>a.accountId)).toEqual([id.accountId]);
  expect(()=>vault.setAlias("warp","damaged","replacement")).toThrow();
  vault.setAlias(id.provider,id.accountId,"healthy");
  expect(storage.read().unreadable).toEqual([invalid]);
});
