import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, type execFile } from "node:child_process";
import { expect, test, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { GatewayService, localClaudeQuota } from "../src/kernel/gateway/gatewayService";
import type { GatewayBackend } from "../src/kernel/gateway/backend";
import { readSelector, selectorPath, updateSelector } from "../src/infra/gateway/selector";
import { guardAccount } from "../src/infra/gateway/redlineGate";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { liveFeed, resolveSessionAccount } from "../src/adapters/legacy-magpie/liveFeed";
import { probeClaudeAuth, probeClaudeUsageQuota } from "../src/kernel/claudeAdapter";
import { recordTurn, ledgerReport } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { agyMetering } from "../src/kernel/usage/agyMetering";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { DEFAULT_LENNY_AUTO_RESUME, resolveLennyAutoResume, QuotaAccount } from "../src/shared/protocol";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { startGateway } from "../src/account-gateway/server";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";

function temp() {
  const dir = fs.mkdtempSync(join(tmpdir(), "syn-m54-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(file: string, data: unknown) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}
const machine = { machineId: "local", hostname: "local", displayName: "local", osKind: "linux" as const };
function service(dir: string) {
  const rows = ["one", "two"].map((user, i) => ({
    user,
    agent: "codex",
    plan: "ChatGPT Team",
    subscriptionType: "Team",
    first: i === 0,
    alias: "旧" + user,
    poolRemoved: false,
  }));
  fs.mkdirSync(join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(join(dir, "scripts/account_strategy.py"), "# Syn selector overrides v1\n");
  const calls: string[][] = [];
  write(join(dir, "providers.json"), { providers: [{ id: "codex" }] });
  const routingPayload = () => {
    const sel = readSelector(dir);
    const ordered = (sel.order.codex ?? ["one", "two"]).filter((u) => !(sel.excluded.codex ?? []).includes(u));
    const list = rows
      .filter((r) => !(sel.excluded.codex ?? []).includes(r.user) && !r.poolRemoved)
      .map((r, i) => ({
        name: r.user,
        user: r.user,
        first: r.first,
        pos: ordered.indexOf(r.user) >= 0 ? ordered.indexOf(r.user) : i,
        state: "ready",
        left: null,
        bound: 0,
        today: 0,
        week: 0,
      }));
    return {
      at: new Date().toISOString(),
      machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "独立",
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "order", accounts: list },
      lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    };
  };
  const backend: GatewayBackend = {
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({ at: new Date().toISOString(), machine, sources: [] }),
    getRouting: async () => routingPayload(),
    setRoutingStrategy: async () => routingPayload(),
    setAccountOrder: async (req) => {
      if (req.engine === "codex") {
        const users = req.users ?? (req.user ? [req.user, ...rows.map((r) => r.user).filter((u) => u !== req.user)] : []);
        updateSelector(dir, (s) => {
          s.order.codex = users;
        });
      }
      return routingPayload();
    },
    updateModels: async () => routingPayload(),
    listMcpConnections: async () => [],
    accountAdmin: {
      listAccounts: async () => ({
        error: null,
        accounts: [
          ...rows.map((r) => ({
            agent: r.agent,
            email: r.user,
            alias: r.alias || null,
            canManage: true,
            poolRemoved: r.poolRemoved,
            preferred: r.first,
            locked: false,
            renewalOwner: "magpie" as const,
            storage: "magpie" as const,
          })),
          { agent: "claude", email: "official-claude", alias: null, canManage: false, poolRemoved: false, preferred: false, locked: false, renewalOwner: "claude-cli" as const },
        ],
      }),
      accountAction: async (op, input, _ticketId, audit) => {
        const inp = input as Record<string, unknown>;
        const agentRaw = String(inp.agent ?? inp.provider ?? "");
        const email = typeof inp.email === "string" ? inp.email : typeof inp.account === "string" ? inp.account : "";
        guardAccount(agentRaw, email);
        if (op === "alias") {
          const row = rows.find((r) => r.user === email)!;
          const prev = row.alias;
          if (audit?.expected && audit.expected.value !== prev) {
            throw Object.assign(new Error("账号配置已变化，无法撤销"), { status: 409, statusCode: 409 });
          }
          row.alias = inp.clear ? "" : String(inp.alias ?? "");
          audit?.capture?.({
            kind: "custom",
            section: "gateway-account",
            op: "alias",
            input: { agent: agentRaw, email, ...(prev ? { alias: prev } : { clear: true }) },
            expected: { value: row.alias },
          });
          calls.push(["accounts", "alias", "codex", email, inp.clear ? "--clear" : row.alias]);
          return { ok: true };
        }
        if (op === "preferred") {
          const prevPreferred = rows.find((r) => r.first)?.user ?? "";
          for (const r of rows) r.first = r.user === email;
          if (prevPreferred && prevPreferred !== email) {
            audit?.capture?.({
              kind: "custom",
              section: "gateway-account",
              op: "preferred",
              input: { agent: agentRaw, email: prevPreferred },
              expected: { value: email },
            });
          }
          calls.push(["accounts", "switch", "codex", email]);
          return { ok: true };
        }
        if (op === "pool") {
          const row = rows.find((r) => r.user === email)!;
          const prev = row.poolRemoved;
          if (audit?.expected && audit.expected.value !== prev) {
            throw Object.assign(new Error("账号配置已变化，无法撤销"), { status: 409, statusCode: 409 });
          }
          row.poolRemoved = Boolean(inp.poolRemoved);
          updateSelector(dir, (s) => {
            const set = new Set(s.excluded.codex ?? []);
            if (row.poolRemoved) set.add(email);
            else set.delete(email);
            s.excluded.codex = [...set];
          });
          audit?.capture?.({
            kind: "custom",
            section: "gateway-account",
            op: "pool",
            input: { agent: agentRaw, email, poolRemoved: prev },
            expected: { value: row.poolRemoved },
          });
          return { ok: true };
        }
        if (op === "import") {
          const files = (inp.files as string[]) ?? [];
          calls.push(["accounts", "import", "codex", files[0] ?? "", "--yes", ...(inp.accessOnly ? ["--access-only"] : [])]);
          return { ok: true };
        }
        if (op === "login") {
          calls.push(["accounts", "add", "antigravity"], ["quota", "refresh", "antigravity"]);
          return {
            sessionId: "00000000-0000-4000-8000-000000000001",
            agent: agentRaw,
            state: "completed",
            ok: true,
            logs: [],
          };
        }
        if (op === "delete") {
          calls.push(["accounts", "forget", "codex", email]);
          const idx = rows.findIndex((r) => r.user === email);
          if (idx >= 0) rows.splice(idx, 1);
          updateSelector(dir, (s) => {
            s.order.codex = (s.order.codex ?? []).filter((u) => u !== email);
          });
          return { ok: true };
        }
        return { ok: true };
      },
      loginStatus: (id) => {
        if (id !== "00000000-0000-4000-8000-000000000001") {
          throw Object.assign(Error("Not found"), { status: 404, statusCode: 404 });
        }
        return {
          sessionId: id,
          agent: "agy",
          state: "completed",
          ok: true,
          logs: [],
        };
      },
      getLiveFeed: () => liveFeed(dir, join(dir, "account-gateway")),
    },
  };
  const gateway = new GatewayService({
    backend,
    dataDir: dir,
    lennyDir: dir,
    magpieConfigDir: dir,
    machine,
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
  return { calls, gateway };
}

test("account lifecycle through HTTP, audited inverses and caller-bound deletion", async () => {
  const dir = temp(),
    { calls, gateway } = service(dir),
    f = await fixture({ gatewayService: gateway });
  const { client } = f,
    ident = { agent: "codex", email: "two" };
  expect((await client.gatewayAccounts()).accounts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        email: "two",
        alias: "旧two",
        poolRemoved: false,
        renewalOwner: "magpie",
        canManage: true,
      }),
      expect.objectContaining({ agent: "claude", canManage: false }),
    ]),
  );
  for (const [op, input, check] of [
    ["gateway_account_alias", { ...ident, alias: "工作" }, { alias: "工作" }],
    ["gateway_account_set_preferred", ident, { preferred: true }],
    ["gateway_account_pool_toggle", { ...ident, poolRemoved: true }, { poolRemoved: true }],
  ] as const) {
    const change = await client.invokeCapability(op, input);
    expect((await client.gatewayAccounts()).accounts.find((a) => a.email === "two")).toMatchObject(check);
    expect(change.receipt?.undoable).toBe(true);
    await client.undoAudit(change.receipt!.auditId);
    expect((await client.gatewayAccounts()).accounts.find((a) => a.email === "two")).toMatchObject({
      preferred: false,
      alias: "旧two",
      poolRemoved: false,
    });
  }
  await client.gatewayAccountPool({ ...ident, poolRemoved: true });
  expect((await client.gatewayRouting()).codex.accounts.map((a) => a.user)).not.toContain("two");
  await client.gatewayAccountPool({ ...ident, poolRemoved: false });
  await client.setAccountFirst({ engine: "codex", user: "two" });
  expect(readSelector(dir).order.codex[0]).toBe("two");
  expect(fs.statSync(selectorPath(dir)).mode & 0o777).toBe(0o600);
  const file = join(dir, "import.json");
  fs.writeFileSync(file, "fixture-secret");
  const spy = vi.spyOn(fs, "readFileSync");
  try {
    expect(
      JSON.stringify(await client.gatewayAccountImport({ agent: "codex", files: [file], accessOnly: true })),
    ).not.toContain("fixture-secret");
    expect(spy.mock.calls.every(([p]) => p !== file)).toBe(true);
  } finally {
    spy.mockRestore();
  }
  expect(calls).toContainEqual(["accounts", "import", "codex", file, "--yes", "--access-only"]);
  const session = await client.gatewayAccountLogin({ agent: "agy" });
  await expect.poll(async () => (await client.gatewayLoginStatus(session.sessionId)).state).toBe("completed");
  expect(
    calls.slice(
      calls.findIndex((a) => a[1] === "add"),
      calls.findIndex((a) => a[1] === "add") + 2,
    ),
  ).toEqual([
    ["accounts", "add", "antigravity"],
    ["quota", "refresh", "antigravity"],
  ]);
  const mcp = new RemoteKernelClient(f.url, { token: readLocalCallerToken(f.dataDir, "mcp")! });
  await expect(client.gatewayLoginStatus(crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
  expect(readSelector(dir).excluded.codex ?? []).not.toContain("two");
  const blocked = await mcp.gatewayAccountDelete(ident).catch((e) => e);
  expect(blocked).toMatchObject({ status: 428 });
  expect(blocked.ticket.summary).toContain("将同时移出号池");
  expect(calls.some((a) => a[1] === "forget")).toBe(false);
  await expect(mcp.confirmGavelTicket(blocked.ticket.id)).rejects.toMatchObject({ status: 403 });
  const bot = new RemoteKernelClient(f.url, {
    token: (await client.issueToken({ caller: "bot", label: "fixture" })).token,
  });
  await expect(bot.confirmGavelTicket(blocked.ticket.id)).rejects.toMatchObject({ status: 403 });
  // v0.3.13 explicit two-step mode for caller-bound withGavelTicket retry & replay-409 guard
  await client.confirmGavelTicket(blocked.ticket.id, { autoExecute: false });
  await mcp.withGavelTicket(blocked.ticket.id).gatewayAccountDelete(ident);
  await expect(mcp.withGavelTicket(blocked.ticket.id).gatewayAccountDelete(ident)).rejects.toMatchObject({
    status: 409,
  });
  expect(calls.filter((a) => a[1] === "forget")).toEqual([["accounts", "forget", "codex", "two"]]);
  expect(readSelector(dir).order.codex).not.toContain("two");
});
test("Claude Team blocked before every Magpie account mutation", async () => {
  const { gateway, calls } = service(temp());
  for (const agent of ["claude", "anthropic", "official-claude-cli", "plugin:claude"])
    for (const action of ["pool", "delete", "alias", "preferred", "import", "login", "refresh"] as const) {
      await expect(
        gateway.accountAdmin.accountAction(action, {
          provider: agent,
          agent,
          email: "me",
          poolRemoved: true,
          files: ["/fixture"],
          alias: "work",
        }),
      ).rejects.toMatchObject({ ruleId: "claude_team" });
    }
  expect(calls).toEqual([]);
});
test("selector patch reads fixture overrides, keeps backup and excludes even with empty order", () => {
  const dir = temp(),
    file = join(dir, "account_strategy.py"),
    original =
      'from pathlib import Path\nimport json\ndef provider_setting(config_dir, provider_id):\n    return "pace", ["c"]\ndef ordered(items, order, user, first):\n    indexed = list(enumerate(items))\n    return sorted([item for _,item in indexed],key=lambda a: order.index(a) if a in order else 99)\n';
  fs.writeFileSync(file, original);
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, ["scripts/patch-account-strategy.mjs", file]);
  const backups = () => fs.readdirSync(dir).filter((name) => name.startsWith("account_strategy.py.bak."));
  expect(backups()).toHaveLength(1);
  expect(fs.readFileSync(file,"utf8").split("\n").filter(line=>line === "# Syn selector strategy v1")).toHaveLength(1);
  expect(fs.readFileSync(join(dir, backups()[0]), "utf8")).toBe(original);
  fs.writeFileSync(file, original + "# upstream update\n");
  execFileSync(process.execPath, ["scripts/patch-account-strategy.mjs", file]);
  expect(backups()).toHaveLength(2);
  const overrides = join(dir, "selector.json");
  for (const order of [["b"], []]) {
    write(overrides, { order: { antigravity: order }, excluded: { antigravity: ["c"] } });
    expect(
      execFileSync(
        "python3",
        [
          "-Bc",
          'from account_strategy import *; r,o=provider_setting(".","antigravity");print(r,ordered(["a","b","c"],o,str,bool))',
        ],
        { cwd: dir, env: { ...process.env, SYN_SELECTOR_OVERRIDES: overrides }, encoding: "utf8" },
      ).trim(),
    ).toBe(order.length ? "pace ['b', 'a']" : "pace ['a', 'b']");
  }
  const run = (provider:string,env:NodeJS.ProcessEnv) => execFileSync("python3",["-Bc",
    "from account_strategy import *; print(provider_setting('.',"+JSON.stringify(provider)+"))"],{cwd:dir,env,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  const env={...process.env,SYN_SELECTOR_OVERRIDES:overrides};
  write(overrides,{order:{},excluded:{},strategy:{codex:"rotate"}});
  expect(run("codex",{...env,SYN_GATEWAY_BACKEND:"own"})).toContain("rotate");
  expect(run("codex",{...env,SYN_GATEWAY_BACKEND:"hybrid"})).toContain("pace");
  fs.writeFileSync(overrides,"[invalid json");
  expect(()=>run("codex",env)).toThrow(/暂停借号/);
});
test("live feed projects metadata and ledger preserves unknown cost and price snapshots", async () => {
  const dir = temp(),
    { gateway } = service(dir),
    f = await fixture({ gatewayService: gateway });
  write(join(dir, "official-agy/router_events.jsonl"), {
    ts: Date.now() / 1000,
    to_email: "one",
    model: "gemini-4-argon",
    action: "pick",
    why: "cookie=fixture-secret",
    prompt: "private prompt",
  });
  const feed = await f.client.gatewayLiveFeed();
  expect(feed.events[0]).toMatchObject({ account: "one", why: "cookie=[REDACTED]" });
  expect(JSON.stringify(feed)).not.toMatch(/private prompt|fixture-secret/);
  const ctx = {
    id: "turn",
    threadId: "thread",
    projectId: "project",
    entryId: "codex",
    model: "gpt-5",
    effort: null,
    durationMs: 99,
    status: "ok",
    retryCount: 0,
  };
  const rec = recordTurn(
    f.dataDir,
    ctx,
    undefined,
    { inputTokens: 100, outputTokens: 50 },
    join(dir, "prices"),
  );
  expect(rec.unitPrice?.inputPerM).toBe(1.25);
  expect(rec.estimatedUsd).toBeCloseTo(0.000625);
  const unknown = recordTurn(
    f.dataDir,
    { ...ctx, id: "unknown" },
    { source: "codex", account: "dev", alias: "Codex", why: "实测" },
    {},
    join(dir, "prices"),
  );
  expect(unknown).toMatchObject({ usageStatus: "unknown", estimatedUsd: null, totalTokens: null });
  const ledgerFile = join(f.dataDir, "modules/usage/turns-" + rec.recordedAt.slice(0, 7) + ".jsonl");
  expect(fs.statSync(ledgerFile).mode & 0o777).toBe(0o600);
  await f.client.createRenewal({
    category: "AI订阅额度",
    name: "Codex",
    purpose: "开发",
    cycle: "月付",
    costRaw: "USD 20",
    nextDueDate: "待补",
    method: "手动续费",
    risk: "P1",
    notes: "",
  });
  const before = await f.client.getRenewals();
  expect(await f.client.usageLedger()).toMatchObject({
    ledger: { totalTurns: 2, unknownTurns: 1 },
    renewalComparison: { items: [{ name: "Codex", monthlyCostUsd: 20, unknownTurns: 1 }] },
  });
  const { kbSync: renewalSync, ...renewalStable } = before;
  const renewed = await f.client.getRenewals();
  expect(renewed).toMatchObject(renewalStable);
  expect(renewed.kbSync?.paths ?? renewalSync?.paths).toContain("续费与成本台账.md");
  // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
  expect(ledgerReport(readRequestLedger(f.dataDir).rows).ledger.measuredTurns).toBe(1);
});
test("AGY metering uses per-event dated rates, reports unknown or weighted extrapolation", () => {
  const dir = temp(),
    now = Date.UTC(2026, 10, 18),
    event = { model: "gemini-4-argon", ts: now - 100, value: 100, account: "u", measurementKey: "fixture" };
  const report = {
    device: "local",
    generatedAt: new Date(now).toISOString(),
    accounts: { u: { tier: "Ultra" } },
    tokenEvents: [event],
    coverage: {
      firstEventAt: new Date(now - 14 * 86400000).toISOString(),
      lastEventAt: new Date(now).toISOString(),
    },
  };
  const file = join(dir, "agy-usage-reports/local.json");
  write(file, report);
  expect(agyMetering(dir, [], now).rolling7d).toMatchObject({
    method: "composition-unknown",
    estimate: null,
  });
  const sample = { usedTokens: 100, breakdown: { input: 70, output: 30 } };
  write(file, { ...report, recentTokenMix: { samples: [sample] } });
  expect(agyMetering(dir, [], now).rolling7d).toMatchObject({
    method: "recent-mix-extrapolation",
    estimate: expect.closeTo(0.00044, 10),
  });
  write(file, {
    ...report,
    tokenEvents: [{ ...event, tokenParts: { inputTokens: 70, outputTokens: 30, totalTokens: 100 } }],
  });
  expect(agyMetering(dir, [], now).byAccount.u).toMatchObject({ method: "direct-meter", estimate: 0.00044 });
  // Carbon 4x metering alongside Argon, with byModel breakdown.
  const carbon = { ...event, model: "gemini-4-carbon", measurementKey: "carbon-fixture",
    tokenParts: { inputTokens: 70, outputTokens: 30, totalTokens: 100 } };
  write(file, {
    ...report,
    tokenEvents: [
      { ...event, measurementKey: "argon-fixture", tokenParts: { inputTokens: 70, outputTokens: 30, totalTokens: 100 } },
      carbon,
    ],
  });
  const mixed = agyMetering(dir, [], now);
  expect(mixed.byModel?.argon).toMatchObject({ method: "direct-meter", estimate: 0.00044 });
  expect(mixed.byModel?.carbon).toMatchObject({ method: "direct-meter", estimate: expect.closeTo(0.00176, 10) });
  expect(mixed.rolling7d).toMatchObject({ estimate: expect.closeTo(0.0022, 10) });
  // Unknown AGY models produce an unmetered-models warning and stay out of the estimate.
  write(file, { ...report, tokenEvents: [{ ...event, model: "gemini-9-mystery", measurementKey: "mystery" }] });
  const unmetered = agyMetering(dir, [], now);
  expect(unmetered.unmeteredModels).toEqual([expect.objectContaining({ model: "gemini-9-mystery", events: 1 })]);
  expect(unmetered.warnings?.some((w) => w.includes("未计量模型") && w.includes("gemini-9-mystery"))).toBe(true);
});
test("timer refresh exposes only guarded renewal handles", async () => {
  const dir = temp(),
    setAuth = vi.fn(),
    results: number[] = [];
  setAccountRenewalOwner(dir, { provider: "warp", accountId: "owned", owner: "syn-gateway" });
  const server = await startGateway({
    stateDir: join(dir, "account-gateway"),
    dataDir: dir,
    configHome: dir,
    lennyHome: dir,
    port: 0,
    mcpPort: 0,
    setAuth,
    getAuth: async () => ({ accountId: "owned", rotating: true }),
    refreshMs: 20,
    async refresh(access) {
      if (results.length) return;
      await access.getAuth("warp"); // Binds this renewal to the observed account and generation.
      for (const [source, accountId] of [
        ["warp", "external"],
        ["warp", ""],
        ["invalid", "owned"],
        ["anthropic", "owned"],
        ["warp", "owned"],
      ]) {
        try {
          await access.setAuth(source as "warp", { accountId });
          results.push(200);
        } catch (e) {
          results.push((e as { statusCode: number }).statusCode);
        }
      }
    },
  });
  try {
    await expect.poll(() => results).toEqual([409, 409, 409, 403, 200]);
    expect(setAuth).toHaveBeenCalledTimes(1);
  } finally {
    await server.close();
  }
});
test("Lenny switches within the provider, observes retry cap and restores cancellable timers", async () => {
  const dir = temp(),
    later = () => new Date(Date.now() + 200).toISOString();
  const account = (id: string, state: "ready" | "exhausted") =>
    QuotaAccount.parse({
      id,
      label: id,
      state,
      available: state === "ready",
      windows: [],
      nextResetAt: later(),
    });
  const accounts = vi.fn(async () => [account("one", "exhausted"), account("two", "ready")]);
  const ops = {
    settings: () => ({ enabled: true, allowWaitForReset: true, maxSwitchesPerTurn: 3 }),
    accounts,
    select: vi.fn(async () => {}),
    resume: vi.fn(),
    notify: vi.fn(),
    valid: () => true,
  };
  const input = { entryId: "lenny", threadId: "thread", account: "one", provider: "warp", retryCount: 0 };
  const runner = new LennyAutoResume(dir, ops);
  await runner.exhausted(input);
  expect(ops.select).toHaveBeenCalledWith("warp", "two");
  expect(ops.resume).toHaveBeenCalledWith(
    expect.objectContaining({ exhaustedAccount: "one", retryCount: 1 }),
    "two",
  );
  await runner.exhausted({ ...input, account:"two", retryCount: 3 });
  expect(ops.notify).toHaveBeenCalledWith("thread","本轮换号续跑已达上限（3 次），已停止自动重试，请检查账号额度或手动继续");
  const persisted = JSON.parse(fs.readFileSync(join(dir,"modules/account-gateway/lenny-auto-resume.json"),"utf8"));
  expect(persisted.cooldowns[JSON.stringify(["warp","two"])]).toBeGreaterThan(Date.now());
  expect(ops.select).toHaveBeenCalledTimes(1);
  await expect(runner.exhausted({ ...input, provider: "claude" })).rejects.toMatchObject({
    ruleId: "claude_team",
  });
  accounts.mockImplementation(async () => [account("one", "exhausted")]);
  await runner.exhausted(input);
  expect(runner.plan("thread").state).toBe("waiting_reset");
  runner.cancel("thread");
  expect(runner.plan("thread")).toBeUndefined();
  await runner.exhausted(input);
  runner.dispose();
  accounts.mockImplementation(async () => [account("one", "ready")]);
  const restored = new LennyAutoResume(dir, ops);
  try {
    await expect.poll(() => ops.resume.mock.calls.length).toBe(2);
  } finally {
    restored.dispose();
  }
});
test("database schema stays at v1 with 8 tables and only additive ADD COLUMN migrations", () => {
  // [旧预期：git diff 4dcb800 -- src/kernel/db.ts 禁止任何 CREATE|ALTER|DROP TABLE 行 → 新预期：保持 CURRENT_DB_SCHEMA_VERSION = 1 与 8 张表，仅豁免幂等增量 ALTER TABLE ... ADD COLUMN，继续严格拦截 CREATE/DROP TABLE 及 DROP/RENAME COLUMN 等破坏性 DDL → 依据：W1-A/W1-D 增量列迁移 & Astra R1 复核收紧]
  const src = fs.readFileSync("src/kernel/db.ts", "utf8");
  expect(src).toContain("CURRENT_DB_SCHEMA_VERSION = 1");
  expect(src.match(/CREATE TABLE IF NOT EXISTS /g)).toHaveLength(8);
  const diff = execFileSync("git", ["diff", "4dcb800", "--", "src/kernel/db.ts"], { encoding: "utf8" });
  const disallowedDdl = diff
    .split("\n")
    .filter((l) => /^[+-]/.test(l) && !/^[+-]{3}/.test(l))
    .filter((l) => {
      if (/(?:CREATE|DROP)\s+TABLE/i.test(l)) return true;
      if (/ALTER\s+TABLE/i.test(l)) {
        return !/ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b/i.test(l);
      }
      return false;
    });
  expect(disallowedDdl).toEqual([]);
});
test.each([true, false])(
  "ACP preserves queued work and final settlement through recovery (new route event %s)",
  async (hasRoute) => {
    const dir = temp(),
      script = join(dir, "lenny.cjs"),
      selected = join(dir, "selected");

    fs.writeFileSync(
      script,
      `
const fs=require("fs"),path=require("path"),root=__dirname;
const send=obj=>console.log(JSON.stringify({jsonrpc:"2.0",...obj}));
const sid="fixture-session", reply=(id,result)=>send({id,result});
const update=update=>send({method:"session/update",params:{sessionId:sid,update}});
require("readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params}=JSON.parse(line);
  if(method==="initialize")return reply(id,{agentCapabilities:{loadSession:true}});
  if(method==="session/new" || method==="session/load")return reply(id,{sessionId:sid,models:{currentModelId:"gpt-5"}});
  if(method!=="session/prompt")return reply(id,{});
  const second=fs.existsSync(path.join(root,"selected"));
  const t=new Date().toISOString(),folder=path.join(root,"routing");fs.mkdirSync(folder,{recursive:true});
  if(!second || ${hasRoute} || params.prompt[0].text.endsWith("queued followup")) fs.appendFileSync(path.join(folder,t.slice(0,10)+".jsonl"),JSON.stringify({t,model:"gpt-5",provider:"warp",account:second?"two":"one",sessionId:sid,status:second?200:429,reason:"选号顺序",requestObserved:true,prompt:"private-prompt",cookie:"private-cookie"})+"\\n");
  if(!second)return setTimeout(()=>send({id,error:{code:-32000,message:"insufficient_quota"}}),160);
  update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:params.prompt[0].text.endsWith("queued followup") ? "queued done" : "finished"}});
  reply(id,{stopReason:"end_turn",usage:{inputTokens:100,outputTokens:50,totalTokens:150}});
  setTimeout(()=>update({sessionUpdate:"usage_update",used:321,size:900}),60);
});
`,
    );
    const accounts = ["one", "two"].map((user, idx) => ({
      user,
      agent: "warp",
      remainingPct: 90,
      active: idx === 0,
    }));
    const warpBackend: GatewayBackend = {
      kind: "own",
      probeStatus: async () => ({ running: true, port: 0 }),
      ensureRunning: async () => ({ running: true, port: 0 }),
      dispose: async () => {},
      getEnabledLennyModels: async () => null,
      getQuotas: async () => ({
        at: new Date().toISOString(),
        machine,
        sources: [
          {
            id: "warp",
            name: "Warp",
            kind: "agent" as const,
            health: "ok",
            remainingPct: 90,
            accounts: accounts.map((a) => ({
              id: a.user,
              label: a.user,
              state: "ready",
              available: true,
              active: a.active,
              remainingPct: a.remainingPct,
              windows: [{ id: "credits", label: "Warp subscription credits", remainingPct: a.remainingPct }],
            })),
            pools: [],
          },
        ],
      }),
      getRouting: async () => ({
        at: new Date().toISOString(),
        machine,
        canChange: true,
        canArrangeAccounts: true,
        claudeNote: "独立",
        agy: { strategy: "", accounts: [] },
        codex: { strategy: "", accounts: [] },
        lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
        models: [],
        mcpConnections: [],
      }),
      setRoutingStrategy: async () => { throw Error("unused"); },
      setAccountOrder: async () => { throw Error("unused"); },
      updateModels: async () => { throw Error("unused"); },
      listMcpConnections: async () => [],
      accountAdmin: {
        listAccounts: async () => ({ error: null, accounts: [] }),
        accountAction: async (op, input) => {
          if (op === "preferred" && String((input as { email?: string }).email) === "two") {
            fs.writeFileSync(selected, "two");
          }
          return { ok: true };
        },
        loginStatus: () => { throw Error("unused"); },
        getLiveFeed: () => liveFeed(dir, join(dir, "account-gateway")),
      },
    };
    const gateway = new GatewayService({
      backend: warpBackend,
      machine,
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    const f = await fixture({
      gatewayService: gateway,
      entries: [
        {
          id: "lenny",
          label: "fixture",
          command: process.execPath,
          args: [script],
          installed: true,
          capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false },
          models: [],
        },
      ],
    });
    const thread = await f.thread("lenny");
    const settlements: string[] = [];
    f.kernel.moduleHost.eventBus.on("thread.settled", "fixture", (payload) => {
      settlements.push((payload as { outcome: string }).outcome);
    });
    await f.message(thread.threadId, "continue me");
    expect(
      (
        await f.client.queueMessage(thread.threadId, {
          text: "queued followup",
          requestId: crypto.randomUUID(),
        })
      ).queued,
    ).toBe(true);
    const detail = () => f.client.getThreadDetail(thread.threadId);
    await expect.poll(async () => (await detail()).thread.usageUsed, { timeout: 5000 }).toBe(321);
    await expect.poll(async () => (await detail()).items.some((i) => i.type === "assistant" && i.text === "queued done"), { timeout: 5000 }).toBe(true);
    const reply = await detail();
    expect(reply.thread).toMatchObject({
      usageSize: 900,
      status: "idle",
      lastRouteAttribution: { account: "two" },
    });
    expect(reply.items.find((i) => i.type === "assistant" && i.text === "finished")).toMatchObject({
      routeAttribution: hasRoute
        ? { source: "warp", account: "two" }
        : { account: null, why: "未能确认实际账号" },
      turnUsage: { account: hasRoute ? "two" : null, retryCount: 1, failoverFrom: "one", totalTokens: 150 },
    });
    expect(JSON.stringify(reply)).not.toMatch(/private-prompt|private-cookie/);
    // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
    expect(readRequestLedger(f.dataDir).rows).toHaveLength(3);
    expect(settlements).toEqual(["ok", "ok"]);
    expect(reply.items.some((i) => i.type === "assistant" && i.text === "queued done")).toBe(true);
  },
);

test("Claude Team turn uses its official identity and never borrows another model's denominator", async () => {
  const root = temp(),
    bin = join(root, "claude-fixture");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const out=m=>console.log(JSON.stringify(m));
const args=process.argv.slice(2);
if(args[0]==="auth") { out({loggedIn:true,email:"team@example.test",orgName:"Fixture Org",subscriptionType:"Team"}); process.exit(0); }
if(args[0]==="--version") { console.log("1.0.0"); process.exit(0); }
if(args[0]==="--help") process.exit(0);
if(args.includes("--input-format") && !args.includes("--model")) {
  require("node:readline").createInterface({input:process.stdin}).once("line", () => out({type:"control_response",response:{response:{models:[{value:"sonnet"}]}}}));
} else {
out({type:"system",subtype:"init",session_id:"fixture-official",model:"claude-sonnet"});
out({type:"rate_limit_event",rate_limit_info:{unifiedWindows:{five_hour:{utilization:0.25}},refresh_token:"fixture-only"}});
out({type:"usage_report",usage_report:{rate_limits:{limits:[{kind:"session",percent:30}]}}});
out({type:"rate_limit_event",rate_limit_info:{status:"allowed"}});
out({type:"stream_event",event:{type:"message_start",message:{model:"claude-sonnet",usage:{input_tokens:20}}}});
out({type:"result",result:"done",usage:{input_tokens:20,output_tokens:4},modelUsage:{other:{contextWindow:99999}}});
}
`,
    { mode: 0o700 },
  );
  const f = await fixture({
    entries: [
      {
        id: "claude",
        label: "fixture",
        command: bin,
        installed: true,
        transport: "claude-cli",
        models: [],
        capabilities: { mcp: false, nativeCompact: false, cancel: true, loadSession: true },
      },
    ],
  });
  const thread = await f.thread("claude");
  const attribution = async () => (await f.client.getThreadDetail(thread.threadId)).thread.lastRouteAttribution;
  expect(await attribution()).toMatchObject({ account: "Claude Team", alias: "官方直连" });
  await f.client.probeEntry("claude");
  expect(await attribution()).toMatchObject({ account: "team@example.test · Fixture Org" });
  await f.message(thread.threadId, "test");
  const detail = await f.done(thread.threadId);
  expect(detail.thread).toMatchObject({
    usageUsed: 20,
    usageSize: null,
    lastRouteAttribution: { source: "claude-cli", account: "team@example.test · Fixture Org", alias: "官方直连" },
  });
  expect(detail.items.find((i) => i.type === "assistant")).toMatchObject({
    turnUsage: { inputTokens: 20, outputTokens: 4 },
    routeAttribution: { account: "team@example.test · Fixture Org", why: "用你自己的 Claude 官方登录，不经过账号网关" },
  });
  const snapshot = fs.readFileSync(join(f.dataDir, "gateway/claude-rate-limit.json"), "utf8");
  expect(JSON.parse(snapshot)).toMatchObject({
    readAt: expect.any(String), status: "allowed", rate_limits: { limits: [{ kind: "session", percent: 30 }] },
  });
  expect(snapshot).not.toContain("fixture-only");
});

test("router state backfills AGY and Codex with session accounts before pool defaults", () => {
  const dir = temp(), stateDir = join(dir, "account-gateway"), now = Date.now();
  const id = "31fc0edf517089cd";
  write(join(dir, "logins.json"), {
    codex: [{ id, user: "codex@example.test", auth: { refresh: "fixture-only" } }],
    accounts: [{ id: "default", provider: "codex", email: "default@example.test" }],
    logins: [{ id, agent: "cursor", user: "other@example.test" }],
  });
  write(join(dir, "providers.json"), { providers: [
    { id: "codex", accountNames: { "codex@example.test": "工作" } },
    { id: "antigravity", accountNames: { "bound@example.test": "AGY 会话" } },
  ] });
  write(join(dir, "official-agy/router_state.json"), {
    session_accounts: { session: "bound@example.test" },
    pool_current: { claude: "claude@example.test", gemini: "gemini@example.test" },
    last_selected_email: "last@example.test",
  });
  write(join(dir, "official-codex/routes.json"), { threads: { session: id, unmapped: "unknown-id" }, current: "default" });
  expect(resolveSessionAccount(dir, stateDir, "agy", "session", "gemini-4-neon")).toEqual({
    source: "antigravity", account: "bound@example.test", alias: "AGY 会话", why: "会话绑定账号",
  });
  for (const model of ["gemini-4-neon", "claude-fable", "gpt-6"]) {
    expect(resolveSessionAccount(dir, stateDir, "agy", null, model)).toBeNull();
    expect(resolveSessionAccount(dir, stateDir, "agy", "unbound-session", model)).toBeNull();
  }
  expect(resolveSessionAccount(dir, stateDir, "codex", "session")).toEqual({
    source: "codex", account: "codex@example.test", alias: "工作", why: "会话绑定账号",
  });
  expect(resolveSessionAccount(dir, stateDir, "codex", "new")).toMatchObject({ account: "default@example.test", why: "当前选定账号" });
  expect(resolveSessionAccount(dir, stateDir, "codex", "unmapped")?.account).toBe("unknown-id");
  expect(resolveSessionAccount(dir, stateDir, "lenny", "session")).toBeNull();
  for (const [entryId, account] of [["agy", "bound@example.test"], ["codex", "codex@example.test"]]) {
    expect(liveFeed(dir, stateDir, now, { entryId, sessionId: "session", threadId: "syn", start: now }).events).toEqual([
      expect.objectContaining({ status: "bound", account, durationMs: null, why: "会话绑定账号" }),
    ]);
  }
  write(join(dir, "official-codex/routes-log.jsonl"), { event: "start", thread: "session", account: id, at: now - 5000 });
  const codex = liveFeed(dir, stateDir, now, { entryId: "codex", sessionId: "session", threadId: "syn", start: now });
  expect(codex.events).toEqual([expect.objectContaining({ status: "start", account: "codex@example.test" })]);
  expect(JSON.stringify(codex)).not.toContain("fixture-only");
});

test("unbound routing logs match AGY pools and Magpie model identifiers without treating upstream IDs as Syn threads", () => {
  const dir = temp(), now = Date.now();
  const at = new Date(now).toISOString();
  const match = (entryId: string, model: string, concurrent = false) =>
    liveFeed(dir, dir, now, { entryId, model, concurrent, threadId: "syn-thread", start: now - 100 }).events;
  const agy = join(dir, "official-agy/router_events.jsonl");
  for (const [pool, model] of [["gemini", "gemini-4-neon"], ["claude", "gpt-6.2"], ["claude", "claude-fable"]]) {
    write(agy, { at, model: pool, to_email: "agy@example.test" });
    expect(match("agy", model)).toEqual([expect.objectContaining({ account: "agy@example.test" })]);
    expect(match("agy", model, true)).toEqual([]);
  }
  const lenny = join(dir, "routing", at.slice(0, 10) + ".jsonl");
  for (const fields of [
    { model: "group/lenny-u-gpt-6-2-sol--high" },
    { model: "resolved-vendor", group: { id: "group/lenny-gpt-6-2-sol--high" } },
    { group: { name: "GPT-6.2 Sol / 高" } },
  ]) {
    write(lenny, { ...fields, at, conv: "magpie-internal", responseId: "resp_internal", account: "served", provider: "warp", requestObserved: true });
    expect(match("lenny", "lenny/gpt-6-2-sol[high]")).toEqual([expect.objectContaining({ account: "served" })]);
    expect(match("lenny", "lenny/unrelated")).toEqual([]);
  }
});

test("real gateway chat routing rows carry requestObserved while prewritten rows stay rejected", async () => {
  const dir = temp(),
    root = join(dir, "gateway"),
    stateDir = join(root, "own");
  fs.mkdirSync(join(root, "scripts"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(join(root, "scripts/account_strategy.py"), "# Syn selector overrides v1\n");
  write(join(root, "providers.json"), { providers: [{ id: "warp" }] });
  write(join(root, "unified-catalog.json"), {
    models: [{
      id: "quota-observe-model",
      name: "Quota Observe",
      sources: [{ provider: "warp", id: "warp-quota-model" }],
    }],
  });
  const gw = await startGateway({
    stateDir,
    dataDir: root,
    configHome: root,
    lennyHome: root,
    port: 0,
    mcpPort: 0,
    getAuth: async () => ({ accountId: "quota-acct" }),
    plugins: {
      warp: async () => ({
        auth: {
          loader: async () => ({
            fetch: async () => new Response(JSON.stringify({
              error: { code: "insufficient_quota", message: "quota exhausted" },
            }), { status: 429, headers: { "content-type": "application/json" } }),
          }),
        },
      }),
    },
  });
  const start = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "quota-observe-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(429);
    expect(JSON.stringify(await res.json())).toContain("insufficient_quota");
  } finally {
    await gw.close();
  }

  const routingDir = join(stateDir, "routing");
  const files = fs.readdirSync(routingDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
  expect(files).toHaveLength(1);
  const routingFile = join(routingDir, files[0]);
  const rows = fs.readFileSync(routingFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    model: "quota-observe-model",
    upstreamModel: "warp-quota-model",
    provider: "warp",
    account: "quota-acct",
    status: 429,
    requestObserved: true,
  });
  expect(rows[0].attempted?.[0]?.cause?.code).toBe("insufficient_quota");

  fs.appendFileSync(routingFile, JSON.stringify({
    t: new Date().toISOString(),
    model: "quota-observe-model",
    provider: "warp",
    account: "forged-prewrite",
    status: 200,
    why: "prewritten without an observed request",
  }) + "\n");
  expect(liveFeed(root, stateDir, Date.now(), {
    entryId: "lenny",
    threadId: "syn-thread",
    start: start - 10,
    model: "quota-observe-model",
  }).events).toEqual([
    expect.objectContaining({ account: "quota-acct", provider: "warp", status: "429" }),
  ]);
});

test("thread details never backfill AGY from pool_current/last_selected_email and preserve disk routes", async () => {
  const f = await fixture({ entries: ["agy", "codex"].map(id => ({
    id, label: id, command: process.execPath, installed: true, models: [],
    capabilities: { mcp: false, nativeCompact: false, cancel: true, loadSession: true },
  })) });
  const agy = await f.thread("agy"), codex = await f.thread("codex");
  const routeFile = join(f.dataDir, "modules/usage/thread-routes.json");
  const routes = { [agy.threadId]: { source: "agy", account: null, alias: null, why: "未能确认实际账号" } };
  write(join(f.root, "official-agy/router_state.json"), {
    session_accounts: { "bound-agy-sid": "bound-agy@example.test" },
    pool_current: { gemini: "pool-head@example.test", claude: "agy@example.test" },
    last_selected_email: "agy@example.test",
  });
  write(join(f.root, "official-codex/routes.json"), { current: "current-id" });
  write(join(f.root, "logins.json"), { logins: [{ id: "current-id", agent: "codex", email: "codex@example.test" }] });
  await f.restart(() => write(routeFile, routes));
  expect((await f.client.getThreadDetail(agy.threadId)).thread.lastRouteAttribution).toMatchObject({ account: null });
  expect((await f.client.getThreadDetail(codex.threadId)).thread.lastRouteAttribution).toMatchObject({ account: "codex@example.test" });
  expect(JSON.parse(fs.readFileSync(routeFile, "utf8"))).toEqual(routes);
});

test("binds the three production formats before the turn and refuses ambiguous fallback", () => {
  const dir = temp(),
    now = Date.now(),
    at = new Date(now - 5000).toISOString();
  const magpie = join(dir, "routing", at.slice(0, 10) + ".jsonl");
  write(magpie, {
    time: at,
    order: [
      { id: "a", who: "wrong", provider: "warp" },
      { id: "b", who: "served", provider: "cursor" },
    ],
    tries: [
      { id: "a", status: 429 },
      { id: "b", status: 200 },
    ],
    session: "upstream",
    conv: "magpie-internal",
    responseId: "response",
    group: { name: "shared" },
    requestObserved: true,
    ms: 123,
    status: 200,
  });
  write(join(dir, "official-codex/routes-log-1.jsonl"), {
    at,
    event: "start",
    account: "codex-account",
    thread: "upstream",
  });
  write(join(dir, "official-agy/router_events.jsonl"), {
    ts: (now - 5000) / 1000,
    action: "pick",
    to_email: "agy-account",
    session_id: "upstream",
  });
  const match = (entryId: string, sessionId = "upstream", concurrent = false) =>
    liveFeed(dir, join(dir, "own"), now, {
      entryId,
      threadId: "thread",
      sessionId,
      start: now - 1000,
      model: "shared",
      concurrent,
    }).events;
  expect(liveFeed(dir, join(dir, "own"), now).events).toHaveLength(3);
  for (const [entryId, account] of [
    ["lenny", "served"],
    ["codex", "codex-account"],
    ["agy", "agy-account"],
  ]) {
    expect(match(entryId)).toHaveLength(1);
    expect(match(entryId)[0].account).toBe(account);
  }
  expect(match("lenny")[0]).toMatchObject({ durationMs: 123, provider: "cursor" });
  expect(match("lenny", "response")).toEqual([]);
  expect(match("lenny", "other")).toEqual([]);
  const line = (account: string, session?: string) =>
    JSON.stringify({ time: now, model: "shared", account, provider: "warp", session });
  fs.writeFileSync(magpie, line("a"));
  expect(match("lenny", "other", true)).toEqual([]);
  fs.appendFileSync(magpie, "\n" + line("b"));
  expect(match("lenny", "other")).toEqual([]);
});

test("charges inclusive and exclusive caches once, preserves contradictory totals and assigns a turn once", () => {
  const dir = temp(),
    ctx = {
      id: "a",
      threadId: "t",
      projectId: "p",
      entryId: "codex",
      model: "m",
      effort: null,
      durationMs: 1,
      status: "ok",
      retryCount: 0,
    },
    price = {
      inputPerM: 2,
      cacheReadPerM: 0.1,
      cacheWritePerM: 1,
      outputPerM: 10,
      source: "fixture",
      capturedAt: new Date().toISOString(),
    },
    route = { source: "codex", account: "test-a", alias: "Codex A", why: "实测" };
  const record = (usage: object) => recordTurn(dir, ctx, route, usage, undefined, price);
  for (const shape of [
    { inputTokens: 100, cachedReadTokens: 80, outputTokens: 20, totalTokens: 120 },
    { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, total_tokens: 120 },
    { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 20, total_tokens: 120 },
  ])
    expect(record(shape)).toMatchObject({
      inputTokens: 20,
      cacheReadTokens: 80,
      estimatedUsd: 0.000248,
      usageStatus: "measured",
    });
  expect(record({ inputTokens: 0, outputTokens: 0, totalTokens: 120 })).toMatchObject({
    estimatedUsd: null,
    usageStatus: "unknown",
  });
  const row = record({ inputTokens: 100, outputTokens: 20 }),
    now = Date.parse(row.recordedAt);
  const item = {
    category: "AI订阅额度",
    cycle: "年付",
    name: "Codex A",
    purpose: "",
    method: "手动续费",
    risk: "P1",
    notes: "",
    daysUntil: null,
    alertLevel: "none",
    alertReason: null,
    missingDate: true,
    lowBalance: false,
    canQuickRenew: false,
    creditAmountCny: null,
    creditAmountUsd: null,
    nextDueDate: "待补",
    monthlyCostUsd: 10,
    monthlyCostCny: null,
    costRaw: "USD120",
    id: "a",
  } as const;
  const report = ledgerReport(
    [row],
    [item, { ...item, name: "Codex B" }],
    [row],
    now - 90 * 86400000,
    now,
  ).renewalComparison;
  expect(report.items.map((i) => i.estimatedUsd)).toEqual([row.estimatedUsd, null]);
  expect(report.items[0].periodFixedUsd).toBeCloseTo((10 * 90) / 30.44);
  const ambiguous = ledgerReport([row], [item, { ...item, name: "test-a" }]).renewalComparison;
  expect(ambiguous.ambiguous.totalTurns).toBe(1);
  expect(ambiguous.items.every((i) => i.estimatedUsd === null)).toBe(true);
});

test("keeps parallel AGY turns and counts conflicts and missing coverage", () => {
  const dir = temp(),
    now = Date.now(),
    ts = now - 100,
    parts = { inputTokens: 30, outputTokens: 10, totalTokens: 40 };
  const event = { ts, model: "gemini-4-argon", value: 40, account: "u", tokenParts: parts };
  const file = join(dir, "agy-usage-reports/local.json");
  const coverage = {
    firstEventAt: new Date(now - 15 * 86400000).toISOString(),
    lastEventAt: new Date(now).toISOString(),
  };
  const report = { device: "local", generatedAt: new Date(now).toISOString(), coverage };
  const ctx = {
    id: "a",
    threadId: "t",
    projectId: "p",
    entryId: "agy",
    model: event.model,
    effort: null,
    durationMs: 30000,
    status: "ok",
    retryCount: 0,
  };
  const r = recordTurn(dir, ctx, { source: "antigravity", account: "u", why: "实测", alias: null }, parts);
  const window = Date.parse(r.recordedAt) + 1;
  write(file, { ...report, tokenEvents: [event, event] });
  expect(agyMetering(dir, [r], window).rolling7d).toMatchObject({ events: 3, method: "direct-meter" });
  write(file, {
    ...report,
    tokenEvents: [
      { ...event, session: "s", step: 1 },
      { ...event, session: "s", step: 1, value: 80 },
    ],
  });
  expect(agyMetering(dir, [r], window).rolling7d).toMatchObject({
    events: 2,
    unknown: 1,
    conflicts: 1,
    estimate: null,
    method: "composition-unknown",
  });
  write(file, {
    ...report,
    coverage: { ...coverage, firstEventAt: new Date(now - 1000).toISOString() },
    tokenEvents: [event],
  });
  expect(agyMetering(dir, [], window).rolling7d).toMatchObject({
    unknown: 1,
    coverageGaps: 1,
    method: "composition-unknown",
  });
});

test("shares partial Lenny settings and protocol defaults", () => {
  expect(resolveLennyAutoResume()).toEqual({ enabled: true, maxSwitchesPerTurn: 3, allowWaitForReset: true });
  expect(resolveLennyAutoResume({ enabled: false, maxSwitchesPerTurn: 0 })).toEqual({
    ...DEFAULT_LENNY_AUTO_RESUME,
    enabled: false,
    maxSwitchesPerTurn: 0,
  });
});

test("rejects stale alias, pool and order undo receipts, including plugin-prefixed callers", async () => {
  const dir = temp(),
    { gateway } = service(dir),
    { client } = await fixture({ gatewayService: gateway });
  const id = { agent: "plugin:codex", email: "two" };
  for (const [cap, first, last] of [
    ["gateway_account_alias", { ...id, alias: "1" }, { ...id, alias: "2" }],
    ["gateway_account_pool_toggle", { ...id, poolRemoved: true }, { ...id, poolRemoved: false }],
    [
      "gateway_account_set_order",
      { engine: "codex", users: ["two", "one"] },
      { engine: "codex", users: ["one", "two"] },
    ],
  ] as const) {
    const r = await client.invokeCapability(cap, first);
    await client.invokeCapability(cap, last);
    await expect(client.undoAudit(r.receipt!.auditId)).rejects.toMatchObject({ status: 409 });
  }
});

test("ordering requires a patched launcher and confirms its reported first account", async () => {
  const dir = temp(),
    config = join(dir, "config"),
    file = join(dir, "strategy.py");
  const accounts = [
    { agent: "codex", user: "a", plan: "ChatGPT Team", on: true },
    { agent: "codex", user: "b", plan: "Codex Team", on: true },
  ];
  write(join(config, "logins.json"), accounts);
  let prevGw: Awaited<ReturnType<typeof startGateway>> | undefined;
  onTestFinished(() => prevGw?.close());
  const make = async (path: string) => {
    await prevGw?.close();
    const gw = await startGateway({
      dataDir: dir,
      stateDir: join(dir, "account-gateway"),
      configHome: config,
      lennyHome: dir,
      accountStrategyPath: path,
      port: 0,
      mcpPort: 0,
      onLog() {},
    });
    prevGw = gw;
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);
    vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    return new GatewayService({
      dataDir: dir,
      lennyDir: dir,
      magpieConfigDir: config,
      backend: "own",
      machine,
      accountStrategyPath: path,
    });
  };
  const unpatched = await make(file);
  expect((await unpatched.getRouting()).canArrangeAccounts).toBe(false);
  await expect(unpatched.setAccountOrder({ engine: "codex", user: "b" })).rejects.toMatchObject({
    status: 409,
  });
  fs.writeFileSync(file + ".patched", "# Syn selector overrides v1\n");
  const patched = await make(file + ".patched");
  expect((await patched.getRouting()).canArrangeAccounts).toBe(true);
  expect(
    (await patched.accountAdmin.listAccounts()).accounts
      .filter((a) => a.agent === "codex")
      .every((a) => a.canManage),
  ).toBe(true);
  await expect(patched.setAccountOrder({ engine: "codex", user: "b" })).resolves.toMatchObject({
    codex: { accounts: expect.arrayContaining([expect.objectContaining({ user: "b" })]) },
  });
});

test("retains external successes when post-action refresh or local deletion cleanup fails", async () => {
  const dir = temp(),
    input = { agent: "warp", email: "me" },
    file = join(dir, "file.json");
  fs.writeFileSync(file, "");
  const stubBackend: GatewayBackend = {
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({ at: new Date().toISOString(), machine, sources: [] }),
    getRouting: async () => ({
      at: new Date().toISOString(),
      machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "独立",
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "", accounts: [] },
      lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    }),
    setRoutingStrategy: async () => { throw Error("unused"); },
    setAccountOrder: async () => { throw Error("unused"); },
    updateModels: async () => { throw Error("unused"); },
    listMcpConnections: async () => [],
    accountAdmin: {
      listAccounts: async () => ({
        error: null,
        accounts: [
          {
            agent: "warp",
            email: "me",
            alias: null,
            canManage: true,
            poolRemoved: false,
            preferred: false,
            locked: false,
            renewalOwner: "magpie",
          },
        ],
      }),
      accountAction: async (op) => {
        if (op === "import") return { ok: true, warning: "导入完成，配额刷新失败" };
        if (op === "login") return { sessionId: "00000000-0000-4000-8000-000000000002", agent: "warp", state: "completed", ok: true, warning: "登录完成", logs: [] };
        if (op === "pool") return { ok: true, warning: "仅在 Syn 展示与自动续跑生效" };
        if (op === "delete") return { ok: true, warning: "已删除，本机覆盖清理失败" };
        return { ok: true };
      },
      loginStatus: (id) => ({ sessionId: id, agent: "warp", state: "completed", ok: true, warning: "登录完成", logs: [] }),
      getLiveFeed: () => liveFeed(dir, join(dir, "account-gateway")),
    },
  };
  const gateway = new GatewayService({
    backend: stubBackend,
    dataDir: dir,
    magpieConfigDir: dir,
    lennyDir: dir,
    machine,
  });
  const { client } = await fixture({ gatewayService: gateway });
  expect(await client.gatewayAccountImport({ agent: "warp", files: [file] })).toMatchObject({
    ok: true,
    warning: expect.any(String),
  });
  const login = await client.gatewayAccountLogin({ agent: "warp" });
  await expect
    .poll(async () => await client.gatewayLoginStatus(login.sessionId))
    .toMatchObject({ state: "completed", ok: true, warning: expect.any(String) });
  expect(await client.gatewayAccountPool({ ...input, poolRemoved: true })).toMatchObject({
    ok: true,
    warning: "仅在 Syn 展示与自动续跑生效",
  });
  const ticket = await client.gatewayAccountDelete(input).catch((e) => e.ticket);
  await client.confirmGavelTicket(ticket.id, { autoExecute: false });
  expect(await client.withGavelTicket(ticket.id).gatewayAccountDelete(input)).toMatchObject({
    ok: true,
    warning: expect.any(String),
  });
});

test("internal compact, follow-up probe and failed Claude result all append usage", async () => {
  const root = temp(),
    bin = join(root, "test-cli");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs=require("node:fs"), path=require("node:path");
const out=o=>console.log(JSON.stringify(o));
out({type:"system",subtype:"init",session_id:"fixture",model:"claude-sonnet"});
out({type:"result",is_error:fs.existsSync(path.join(__dirname,"fail")),result:"fixture",usage:{input_tokens:9,output_tokens:7}});
`,
    { mode: 0o700 },
  );
  const f = await fixture({
    entries: [
      {
        id: "claude",
        label: "mock",
        transport: "claude-cli",
        command: bin,
        installed: true,
        models: [],
        capabilities: { mcp: false, nativeCompact: true, cancel: true, loadSession: true },
      },
    ],
  });
  const { threadId } = await f.thread("claude");
  await f.message(threadId, "warm");
  await f.done(threadId);
  await f.client.compactThread(threadId);
  // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
  expect(readRequestLedger(f.dataDir).rows).toHaveLength(3);
  fs.writeFileSync(join(root, "fail"), "1");
  await f.message(threadId, "fail");
  await expect
    .poll(() => readRequestLedger(f.dataDir).rows.find((r) => r.status === "error"), { timeout: 10_000 })
    .toMatchObject({ inputTokens: 9, outputTokens: 7 });
});

test("a due reset rechecks availability, and cancellation during switching cannot launch or settle twice", async () => {
  const dir = temp(),
    account = (id: string, available: boolean) =>
      QuotaAccount.parse({
        id,
        label: id,
        available,
        state: available ? "ready" : "exhausted",
        windows: [],
        nextResetAt: new Date(Date.now() + 40).toISOString(),
      });
  const input = { entryId: "lenny", threadId: "id", provider: "warp", account: "one", retryCount: 0 };
  let release!: () => void;
  const ops = {
    settings: () => resolveLennyAutoResume(),
    valid: () => true,
    accounts: vi.fn(async () => [account("one", false)]),
    select: vi.fn(
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    ),
    notify: vi.fn(),
    resume: vi.fn(),
    stopped: vi.fn(),
  };
  const runner = new LennyAutoResume(dir, ops);
  try {
    await runner.exhausted(input);
    await expect.poll(() => ops.stopped.mock.calls.length).toBe(1);
    expect(ops.accounts).toHaveBeenCalledTimes(2);
    expect(ops.resume).not.toHaveBeenCalled();
    ops.accounts.mockResolvedValue([account("one", false), account("two", true)]);
    const switching = runner.exhausted(input);
    await expect.poll(() => ops.select.mock.calls.length).toBe(1);
    const disk = join(dir, "modules/account-gateway/lenny-auto-resume.json");
    expect(JSON.parse(fs.readFileSync(disk, "utf8")).plans.id).toMatchObject({
      state: "switching",
      resumeAccount: "two",
    });
    runner.cancel("id");
    runner.cancel("id");
    release();
    await switching;
    expect(ops.stopped).toHaveBeenCalledTimes(2);
    expect(ops.stopped.mock.calls.at(-1)?.at(-1)).toBe("cancelled");
    expect(ops.resume).not.toHaveBeenCalled();
  } finally {
    runner.dispose();
  }
});

test("official /usage projects three windows, is throttled, and does not run on passive or mocked reads", async () => {
  const dir = temp(), bin = join(dir, "claude-fixture"), calls = join(dir, "usage-calls");
  const file = join(dir, "gateway/claude-rate-limit.json");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const out = m => console.log(JSON.stringify(m));
if (args[0] === 'auth') { out({ loggedIn: true, email: 'me@example.test', orgName: 'Fixture Org', subscriptionType: 'Team', secret: 'fixture-only' }); process.exit(0); }
if (args[0] === '--version') { console.log('fixture 1'); process.exit(0); }
if (['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].some(k => k in process.env)) process.exit(9);
fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'usage-calls'), JSON.stringify(args) + '\\n');
console.log('diagnostic (not quota)');
out({ type: 'usage_report', usage_report: { rate_limits: { limits: [
  { kind: 'session', percent: 25, resets_at: 1900000000 },
  { kind: 'weekly_all', percent: 15, resets_at: '2031-01-01T00:00:00Z' },
  { kind: 'weekly_scoped', percent: 80, resets_at: 1900000000000, scope: { model: { display_name: 'Fable' } }, refresh_token: 'fixture-only' }
] } } });
out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
`, { mode: 0o700 });
  vi.stubEnv("SYN_V2_CLAUDE_BIN", bin);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const options = { dataDir: dir, machine };
  const execMock = vi.fn() as unknown as typeof execFile;
  expect(await probeClaudeUsageQuota(bin, dir, execMock)).toBe(false);
  expect(execMock).not.toHaveBeenCalled();
  await localClaudeQuota(options, true);
  await localClaudeQuota({ ...options, claudeStatusProvider: () => ({ loggedIn: true }) });
  expect(fs.existsSync(calls)).toBe(false);
  expect(await probeClaudeAuth(bin)).toEqual(expect.objectContaining({ email: "me@example.test", orgName: "Fixture Org" }));
  const staleAt = new Date(Date.now() - 601_000).toISOString();
  write(file, { readAt: staleAt, unifiedWindows: { five_hour: { utilization: 0.5 } } });
  const [cached, concurrent] = await Promise.all([localClaudeQuota(options), localClaudeQuota(options)]);
  expect(cached).toEqual(concurrent);
  expect(cached.readAt).toBe(staleAt);
  await expect.poll(() => JSON.parse(fs.readFileSync(file,"utf8")).readAt).not.toBe(staleAt);
  const quota = await localClaudeQuota(options);
  expect(quota).toMatchObject({
    isolated: true, remainingPct: 20,
    accounts: [{ label: "me@example.test · Fixture Org", plan: "Team" }],
    pools: [
      { id: "five_hour", label: "5 小时", remainingPct: 75, resetsAt: new Date(1900000000000).toISOString() },
      { id: "seven_day", label: "7 天", remainingPct: 85, resetsAt: "2031-01-01T00:00:00.000Z" },
      { id: "weekly_scoped", label: "Fable · 7 天", remainingPct: 20, resetsAt: new Date(1900000000000).toISOString() },
    ],
  });
  expect(Date.parse(quota.readAt!)).toBeGreaterThan(Date.parse(staleAt));
  const snapshot = fs.readFileSync(file, "utf8");
  expect(JSON.parse(snapshot).readAt).toBe(quota.readAt);
  expect(snapshot).not.toContain("fixture-only");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(await probeClaudeUsageQuota(bin, dir)).toBe(false);
  expect((await localClaudeQuota(options)).readAt).toBe(quota.readAt);
  expect(fs.readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["-p", "/usage", "--output-format", "stream-json", "--verbose", "--strict-mcp-config"],
  ]);
});

test("Claude quota refresh domain uses the local CLI and returns fresh quotas without account admin", async () => {
  const dir = temp(), bin = join(dir, "claude-fixture");
  fs.writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, email: 'me@example.test', orgName: 'Fixture Org' }));
else if (args[0] === '--version') console.log('fixture 1');
else if (args[1] === '/usage') console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4 } } } }));
`, { mode: 0o700 });
  const emptyBackend = (): GatewayBackend => ({
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({ at: new Date().toISOString(), machine, sources: [] }),
    getRouting: async () => ({
      at: new Date().toISOString(),
      machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "独立",
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "", accounts: [] },
      lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    }),
    setRoutingStrategy: async () => { throw Error("unused"); },
    setAccountOrder: async () => { throw Error("unused"); },
    updateModels: async () => { throw Error("unused"); },
    listMcpConnections: async () => [],
    accountAdmin: {
      listAccounts: async () => ({
        error: null,
        accounts: [
          {
            agent: "warp",
            email: "me",
            alias: null,
            canManage: true,
            poolRemoved: false,
            preferred: false,
            locked: false,
            renewalOwner: "magpie",
          },
        ],
      }),
      accountAction: async () => ({ ok: true }),
      loginStatus: () => { throw Error("unused"); },
      getLiveFeed: () => liveFeed(dir, join(dir, "account-gateway")),
    },
  });
  const gateway = new GatewayService({
    backend: emptyBackend(), dataDir: dir, lennyDir: dir, magpieConfigDir: dir, machine,
    claudeStatusProvider: () => probeClaudeAuth(bin),
  });
  const accountAction = vi.spyOn(gateway.accountAdmin, "accountAction");
  const f = await fixture({ dataDir: dir, gatewayService: gateway, entries: [{
    id: "claude", label: "Claude fixture", installed: true, command: bin, transport: "claude-cli", models: [],
    capabilities: { mcp: false, cancel: true, loadSession: true, nativeCompact: false },
  }] });
  const refresh = (provider: string) => f.kernel.moduleHost.dispatchRoute({
    method: "POST", path: "/api/gateway",
    body: { section: "gateway", id: "quotas", action: "refresh", method: "POST", data: { provider } },
  });
  expect(await refresh("claude-team")).toMatchObject({ refresh: "updated", sources: expect.arrayContaining([
    expect.objectContaining({ id: "claude", remainingPct: 60, accounts: [expect.objectContaining({ label: "me@example.test · Fixture Org" })] }),
  ]) });
  expect(await refresh("claude")).toMatchObject({ refresh: "no-new-quota" });
  expect(accountAction).not.toHaveBeenCalled();
});

test("Claude auth-status probe is shared by concurrent quota requests on the same node", async () => {
  const dir = temp(),
    probe = vi.fn(async () => ({ loggedIn: true, subscriptionType: "Team" }));
  const emptyBackend: GatewayBackend = {
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({ at: new Date().toISOString(), machine, sources: [] }),
    getRouting: async () => { throw Error("unused"); },
    setRoutingStrategy: async () => { throw Error("unused"); },
    setAccountOrder: async () => { throw Error("unused"); },
    updateModels: async () => { throw Error("unused"); },
    listMcpConnections: async () => [],
  };
  const gw = new GatewayService({
    backend: emptyBackend,
    machine,
    dataDir: dir,
    lennyDir: dir,
    magpieConfigDir: dir,
    claudeStatusProvider: probe,
  });
  await Promise.all([gw.getQuotas(), gw.getQuotas()]);
  await gw.getQuotas();
  expect(probe).toHaveBeenCalledTimes(1);
});

test("own selector uses the same identity check for sorting and forwarding as for refresh", () => {
  const dir = temp(),
    script = join(dir, "patched.py");
  fs.writeFileSync(script, "# Syn selector overrides v1");
  write(join(dir, "providers.json"), {
    providers: [
      {
        id: "codex",
        accounts: [
          { accountId: "work", plan: "ChatGPT Team" },
          { accountId: "personal", plan: "Claude Team" },
        ],
      },
    ],
  });
  const engine = new AccountsEngine({
    configHome: dir,
    lennyHome: dir,
    stateDir: dir,
    accountStrategyPath: script,
  });
  expect(engine.write("/api/routing/order", { engine: "codex", user: "work" }).codex.accounts[0].user).toBe(
    "work",
  );
  for (const action of [
    () => engine.write("/api/routing/order", { engine: "codex", user: "personal" }),
    () => engine.assertAccountAllowed("codex", "personal", {}),
    () => engine.assertCanRenewAccount("codex", "personal"),
  ]) {
    expect(action).toThrowError(expect.objectContaining({ ruleId: "claude_team", statusCode: 403 }));
  }
});

test("entry summary requires both an available account and an enabled model", async () => {
  const dir = temp();
  write(join(dir, "providers.json"), {
    providers: [
      { id: "codex", models: ["m"] },
      { id: "warp", models: ["m"] },
    ],
  });
  write(join(dir, "unified-catalog.json"), {
    models: [{ id: "m", name: "model", sources: [{ provider: "warp", id: "m" }] }],
  });
  let used = 0;
  let prevGw: Awaited<ReturnType<typeof startGateway>> | undefined;
  onTestFinished(() => prevGw?.close());
  const make = async () => {
    await prevGw?.close();
    const gw = await startGateway({
      dataDir: dir,
      stateDir: join(dir, "account-gateway"),
      configHome: dir,
      lennyHome: dir,
      port: 0,
      mcpPort: 0,
      onLog() {},
    });
    prevGw = gw;
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);
    vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    return new GatewayService({
      dataDir: dir,
      lennyDir: dir,
      magpieConfigDir: dir,
      backend: "own",
      machine,
    });
  };
  for (const pct of [0, 100]) {
    used = pct;
    write(join(dir, "quotas.json"), {
      "codex/work": { at: new Date().toISOString(), quota: { windows: [{ name: "5 hours", used }] } },
      "warp/work": { at: new Date().toISOString(), quota: { windows: [{ name: "Warp subscription credits", used }] } },
    });
    const entries = (await (await make()).getRouting()).entriesSummary!;
    for (const id of ["codex", "lenny"])
      expect(entries.find((e) => e.entryId === id)).toMatchObject({
        health: pct === 100 ? "warn" : "ready",
        modelCount: 1,
      });
    expect(entries.find((e) => e.entryId === "agy")?.health).toBe("warn");
  }
});

test.each([true, false])(
  "stale=%s wake enforces verified availability and preserves the per-turn switch limit",
  async (staleFlag) => {
    for (const state of ["ready", "unknown", "needsLogin", "off", "exhausted"] as const) {
      const dir = temp();
      vi.useFakeTimers();
      try {
        const now = Date.now(), reset = new Date(now + 1000).toISOString();
        let waking = false;
        const ops = {
          settings: () => ({ enabled: true, allowWaitForReset: true, maxSwitchesPerTurn: 1 }),
          valid: () => true,
          select: vi.fn(async () => {}),
          resume: vi.fn(),
          notify: vi.fn(),
          accounts: async () => [
            QuotaAccount.parse({
              id: "one",
              label: "one",
              state: waking ? state : "exhausted",
              available: waking && state === "ready",
              windows: [{ id: "quota", label: "quota", remainingPct: waking ? 10 : 0, resetsAt: reset }],
              stale: staleFlag,
              nextResetAt: reset,
            }),
          ],
        };
        const runner = new LennyAutoResume(dir, ops);
        const input = { entryId: "lenny", threadId: "thread", provider: "warp", account: "one", retryCount: 0 };
        try {
          await runner.exhausted(input);
          waking = true;
          await vi.advanceTimersByTimeAsync(1000);
          const shouldResume = !staleFlag && state === "ready";
          expect(ops.resume).toHaveBeenCalledTimes(shouldResume ? 1 : 0);
          if (shouldResume) {
            expect(ops.resume.mock.calls[0][0].retryCount).toBe(1);
            await runner.exhausted({ ...input, retryCount: 1 });
            expect(ops.resume).toHaveBeenCalledTimes(1);
            expect(runner.plan("thread")).toBeUndefined();
          }
        } finally {
          runner.dispose();
        }
      } finally {
        vi.useRealTimers();
      }
    }
  },
);
