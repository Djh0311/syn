import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import {
  assertProgramCanRenew, canProgramRenewAccount, defaultRenewalOwnershipPolicy,
  loadRenewalOwnershipPolicy, readRenewalOwnershipStatus, renewalOwnershipPath,
  resolveAccountRenewalOwner, saveRenewalOwnershipPolicy, setAccountRenewalOwner,
  setDefaultRenewalOwner, validateRenewalOwnershipPolicy,
} from "../src/shared/renewalOwnership";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), "syn-renewal-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const work = { provider: "cursor", accountId: "acc-1" };

describe("续期归属", () => {
  it("默认由 Magpie 续期，显式迁移后只有网关能续期", () => {
    const initial = loadRenewalOwnershipPolicy(root);
    expect(initial).toMatchObject({ defaultOwner: "magpie", version: 1, accounts: [] });
    expect(fs.existsSync(renewalOwnershipPath(root))).toBe(false);
    for (const [owner, allowed] of [["magpie", true], ["syn-gateway", false]] as const)
      expect(canProgramRenewAccount(initial, owner, work.provider, work.accountId).allowed).toBe(allowed);
    setAccountRenewalOwner(root, { ...work, owner: "external" });
    const updated = setAccountRenewalOwner(root, { ...work, accountId: "ACC-1", owner: "syn-gateway" });
    expect(updated.accounts).toHaveLength(1);
    expect(canProgramRenewAccount(updated, "syn-gateway", work.provider, work.accountId).allowed).toBe(true);
    expect(() => assertProgramCanRenew(updated, "magpie", work.provider, work.accountId))
      .toThrow(expect.objectContaining({ status: 409, owner: "syn-gateway", program: "magpie", ...work }));
    setDefaultRenewalOwner(root, "external");
    const file = join(root, "modules/account-gateway/renewal-ownership.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).accounts[0]).sort())
      .toEqual(["accountId", "owner", "provider", "updatedAt"]);
  });
  it.each(["codex", "antigravity"])("keeps %s on Magpie until an explicit single-account transfer", provider => {
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(root), provider, "fixture").owner).toBe("magpie");
    const policy = setAccountRenewalOwner(root, {provider, accountId:"fixture", owner:"syn-gateway"});
    expect(canProgramRenewAccount(policy, "syn-gateway", provider, "fixture").allowed).toBe(true);
    expect(canProgramRenewAccount(policy, "magpie", provider, "fixture").allowed).toBe(false);
    expect(canProgramRenewAccount(policy, "syn-gateway", provider, "other").allowed).toBe(false);
  });
  it("D1: rejects claude-cli ownership for non-Claude accounts without changing policy", () => {
    const id = { provider: "codex", accountId: "fixture" };
    setAccountRenewalOwner(root, { ...id, owner: "syn-gateway" });
    const file = renewalOwnershipPath(root), before = fs.readFileSync(file);
    expect(() => setAccountRenewalOwner(root, { ...id, owner: "claude-cli" })).toThrow(expect.objectContaining({ status: 409 }));
    expect(fs.readFileSync(file)).toEqual(before);
  });
  it("rejects unknown providers for Syn renewal", () => {
    expect(() => setAccountRenewalOwner(root, {provider:"unknown-fixture", accountId:"fixture", owner:"syn-gateway"}))
      .toThrow(expect.objectContaining({status:409}));
  });
  it("重复归属禁止任何一方续期，损坏配置不会被覆盖", () => {
    const entry = { ...work, owner: "magpie" as const, updatedAt: "" };
    const bad = { ...defaultRenewalOwnershipPolicy(), accounts: [entry, { ...entry, provider: "CURSOR", accountId: "ACC-1" }] };
    expect(validateRenewalOwnershipPolicy(bad).ok).toBe(false);
    expect(() => saveRenewalOwnershipPolicy(root, bad)).toThrow(/重复/);
    expect(canProgramRenewAccount(bad, "magpie", "another", "user").allowed).toBe(false);
    saveRenewalOwnershipPolicy(root, defaultRenewalOwnershipPolicy());
    const file = renewalOwnershipPath(root);
    for (const raw of [JSON.stringify(bad), "{"]) {
      fs.writeFileSync(file, raw);
      expect(readRenewalOwnershipStatus(root)).toMatchObject({ valid: false, fileExists: true, policy: null });
      expect(() => setDefaultRenewalOwner(root, "external")).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
    }
  });
  it("禁止以默认归属批量授权 Syn，手写策略也不能放行未登记账号", () => {
    const initial = setDefaultRenewalOwner(root, "external");
    const file = renewalOwnershipPath(root);
    const before = fs.readFileSync(file);
    // @ts-expect-error Also exercise runtime callers that bypass the narrowed type.
    expect(() => setDefaultRenewalOwner(root, "syn-gateway")).toThrow(/magpie 或 external.*逐个登记/);
    expect(fs.readFileSync(file)).toEqual(before);

    fs.writeFileSync(file, JSON.stringify({ ...initial, defaultOwner: "syn-gateway" }));
    expect(readRenewalOwnershipStatus(root)).toMatchObject({ fileExists: true, valid: false, policy: null });
    const manual = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(() => assertProgramCanRenew(manual, "syn-gateway", work.provider, work.accountId))
      .toThrow(/逐个登记/);
  });
  it("带 plugin: 前缀的账号与同名供应方共享唯一归属", () => {
    const entry = { provider: "warp", accountId: "work", owner: "syn-gateway" as const };
    const policy = setAccountRenewalOwner(root, entry);
    for (const provider of ["warp", "plugin:warp"]) {
      expect(resolveAccountRenewalOwner(policy, provider, "WORK")).toMatchObject({ owner: "syn-gateway", source: "explicit" });
    }
    const duplicate = { ...policy.accounts[0], provider: "PLUGIN:Warp", owner: "magpie" as const };
    const conflict = { ...policy, accounts: [...policy.accounts, duplicate] };
    expect(validateRenewalOwnershipPolicy(conflict).ok).toBe(false);
    expect(() => saveRenewalOwnershipPolicy(root, conflict)).toThrow(/重复/);
    const moved = setAccountRenewalOwner(root, { provider: "warp", accountId: "work", owner: "external" });
    expect(moved.accounts).toHaveLength(1);
    expect(resolveAccountRenewalOwner(moved, "plugin:warp", "work").owner).toBe("external");
  });
  it.each(["claude", "Claude-Team", "CLAUDE_TEAM", "claude-code", "Anthropic-Team", "official-claude-cli", "PLUGIN:Official-Claude-CLI"])("%s 只归官方命令行", provider => {
    for (const owner of ["syn-gateway", "magpie", "external"] as const) {
      const entry = { provider, accountId: "personal", owner };
      const bad = { ...defaultRenewalOwnershipPolicy(), accounts: [{ ...entry, updatedAt: "" }] };
      expect(resolveAccountRenewalOwner(bad, provider, "personal")).toMatchObject({ owner: "claude-cli", source: "redline" });
      expect(validateRenewalOwnershipPolicy(bad).ok).toBe(false);
      expect(() => setAccountRenewalOwner(root, entry)).toThrow(/官方命令行/);
    }
    const policy = setAccountRenewalOwner(root, { provider, accountId: "personal", owner: "claude-cli" });
    expect(canProgramRenewAccount(policy, "claude-cli", provider, "personal").allowed).toBe(true);
  });
  it.each(["modules", "modules/account-gateway", "modules/account-gateway/renewal-ownership.json"])("拒绝经过符号链接 %s 读写", relative => {
    const link = join(root, relative);
    fs.mkdirSync(dirname(link), { recursive: true });
    fs.symlinkSync(join(root, "missing"), link);
    expect(readRenewalOwnershipStatus(root).valid).toBe(false);
    expect(() => setDefaultRenewalOwner(root, "external")).toThrow();
    expect(fs.existsSync(join(root, "missing"))).toBe(false);
  });
  it("HTTP 归属视图只输出元数据，刷新回调在迁移前被拦截", async () => {
    const provider = "warp", accountId = "work";
    fs.writeFileSync(join(root, "providers.json"), JSON.stringify({ providers: [{ id: provider, accounts: [{ accountId, privateData: "private-marker" }] }] }));
    fs.writeFileSync(join(root, "unified-catalog.json"), JSON.stringify({ models: [{ id: "demo", name: "Demo", sources: [{ provider, id: "m" }] }] }));
    const refresh = vi.fn(async () => ({ expires: Date.now() + 3600000 }));
    let borrowedUntil: number | undefined;
    const gw = await startGateway({ stateDir: join(root, "account-gateway"), configHome: root, lennyHome: root,
      port: 0, mcpPort: 0, plugins: { warp: () => ({ auth: { refresh, loader: async () => ({ fetch: async () => Response.json({ ok: true }) }) } }) },
      getAuth: async () => borrowedUntil === undefined ? { accountId, expires: 0 } : { accountId, access: "fixture", expires: borrowedUntil }, setAuth: async () => {},
    });
    const base = "http://127.0.0.1:" + gw.port;
    const endpoint = base + "/api/renewal-ownership";
    const send = (url: string, method: string, body: unknown) => fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const put = (body: unknown) => send(endpoint, "PUT", body);
    const chat = () => send(base + "/v1/chat/completions", "POST", { model: "demo" });
    try {
      expect(await (await fetch(base + "/status")).json()).toMatchObject({ renewalOwnership: { defaultOwner: "magpie", valid: true, conflictCount: 0 } });
      expect((await chat()).status).toBe(409);
      expect(refresh).not.toHaveBeenCalled();
      borrowedUntil = Date.now() + 30000;
      expect((await chat()).ok).toBe(true);
      borrowedUntil = Date.now() - 1;
      expect((await chat()).status).toBe(409);
      expect(refresh).not.toHaveBeenCalled();
      borrowedUntil = undefined;
      expect((await put({ provider, accountId, owner: "syn-gateway" })).ok).toBe(true);
      expect((await chat()).ok).toBe(true);
      expect(refresh).toHaveBeenCalledOnce();
      expect((await put({ defaultOwner: "external" })).ok).toBe(true);
      const file = renewalOwnershipPath(root);
      const before = fs.readFileSync(file);
      expect((await put({ defaultOwner: "syn-gateway" })).status).toBe(409);
      expect(fs.readFileSync(file)).toEqual(before);
      const rejected = await put({ provider: "claude", accountId, owner: "magpie" });
      expect(rejected.status).toBe(403);
      expect(await rejected.text()).toContain("官方命令行");
      for (const body of [{ defaultOwner: "claude-cli" }, { ...work, owner: "external", token: "private-marker" },
        { ...work, owner: "external", note: "Cookie: private-marker" }]) expect((await put(body)).status).toBe(409);
      const view = await (await fetch(endpoint)).json();
      expect(view).toMatchObject({ policy: { defaultOwner: "external" }, valid: true,
        resolvedAccounts: [{ provider, accountId, owner: "syn-gateway", source: "explicit" }] });
      expect(JSON.stringify(view)).not.toContain("private-marker");
      expect(fs.readFileSync(renewalOwnershipPath(root), "utf8")).not.toContain("private-marker");
      fs.writeFileSync(renewalOwnershipPath(root), "{");
      expect(await (await fetch(base + "/status")).json()).toMatchObject({ renewalOwnership: { valid: false } });
      expect((await chat()).status).toBe(409);
      expect(refresh).toHaveBeenCalledOnce();
    } finally { await gw.close(); }
  });
});
