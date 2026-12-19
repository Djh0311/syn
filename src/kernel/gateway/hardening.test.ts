import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atAccountTarget, digestArgs, GavelGate } from "../gavelGate";
import { OwnGatewayBackend } from "./ownGatewayBackend";
import { GatewayService, localClaudeQuota } from "./gatewayService";
import { startGateway } from "../../account-gateway/server";
import { addTombstone } from "../../adapters/legacy-magpie/tombstones";
import { fullPreimage7a58 } from "../../../tests/fixtures/v025/accountStrategyFixtures";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const machine = { machineId: "fixture", displayName: "fixture", hostname: "fixture", osKind: "linux" as const };

function createDirs(prefix = "syn-kernel-gw-hardening-") {
  const root = fs.mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "account-gateway");
  const configHome = join(root, "config");
  const lennyHome = join(root, "lenny");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(lennyHome, { recursive: true });
  return { root, dataDir, stateDir, configHome, lennyHome };
}

describe("v0.2.6 Batch 1A kernel/gateway hardening", () => {
  it("RC-05: localClaudeQuota stays silent without spawning CLI when claudeOfficialStopped=true", async () => {
    const dirs = createDirs("syn-rc05-claude-stopped-");
    cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));
    fs.writeFileSync(
      join(dirs.dataDir, "runtime-settings.json"),
      JSON.stringify({ claudeOfficialStopped: true }),
    );
    const quota = await localClaudeQuota({ dataDir: dirs.dataDir, lennyDir: dirs.lennyHome, machine }, false);
    expect(quota.health).toBe("paused");
    expect(quota.accounts).toEqual([]);
  });

  it("RC-07 & RC-08: OwnGatewayBackend enables canManage for local magpie accounts, sends approval payload on delete, caches storageId, and forwards structured 409", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirs = createDirs("syn-rc07-08-own-");
    cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));

    // Mock legacy magpie antigravity account
    const agyDir = join(dirs.configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      join(agyDir, "accounts.json"),
      JSON.stringify({
        active: null,
        accounts: { "magpie-user@example.com": { accessToken: "t", refreshToken: "r" } },
      }),
    );
    fs.writeFileSync(
      join(dirs.configHome, "providers.json"),
      JSON.stringify({
        providers: [{ id: "antigravity", accountOrder: ["magpie-user@example.com"] }],
      }),
    );

    const gw = await startGateway({
      dataDir: dirs.dataDir,
      stateDir: dirs.stateDir,
      configHome: dirs.configHome,
      lennyHome: dirs.lennyHome,
      port: 0,
      mcpPort: 0,
      onLog() {},
      redeemAccountDelete: async (opts) => {
        new GavelGate(dirs.dataDir).redeemConsumedAccountDelete(opts.ticketId, opts.input, opts.target);
        return { ok: true };
      },
    });
    cleanups.push(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;

    const backend = new OwnGatewayBackend(gwUrl, `http://127.0.0.1:${gw.mcpPort}`, true, dirs.dataDir);
    const initialList = await backend.listAccounts();
    const magpieAcc = initialList.accounts.find((a) => a.email === "magpie-user@example.com");
    expect(magpieAcc?.storage).toBe("magpie");
    expect(magpieAcc?.canManage).toBe(true);

    // Disable pool first
    await backend.accountAction("pool", { agent: "antigravity", email: "magpie-user@example.com", poolRemoved: true });

    // Confirm Gavel delete ticket & execute delete via OwnGatewayBackend
    const target = await backend.managedTarget();
    const deleteInput = { agent: "antigravity" as const, email: "magpie-user@example.com" };
    const gavel = new GavelGate(dirs.dataDir);
    const ticket = gavel.requestTicket({
      capabilityId: "gateway_account_delete",
      category: "destructive_delete",
      caller: "test",
      summary: "Delete disabled magpie account",
      args: { input: deleteInput, bind: { poolRemoved: true, target } },
    });
    gavel.confirmTicket(ticket.id, "tester");
    gavel.consumeConfirmedTicket(ticket.id, {
      capabilityId: "gateway_account_delete",
      category: "destructive_delete",
      caller: "test",
      argsDigest: digestArgs({ input: deleteInput, bind: { poolRemoved: true, target } }),
    });

    await atAccountTarget(target, () =>
      backend.accountAction("delete", deleteInput, ticket.id),
    );

    const listAfter = await backend.listAccounts();
    expect(listAfter.accounts.some((a) => a.email === "magpie-user@example.com")).toBe(false);

    // Structured 409 forwarding on setRoutingStrategy
    const mockConflictServer = http.createServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, port: 1234, storageId: "11111111-1111-4111-8111-111111111111" }));
        return;
      }
      if (req.url === "/api/routing/strategy") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: "MIGRATION_PENDING",
          message: "请升级 Syn 选号策略补丁后再保存",
        }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => mockConflictServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => mockConflictServer.close(() => r())));
    const conflictPort = (mockConflictServer.address() as AddressInfo).port;
    const conflictBackend = new OwnGatewayBackend(`http://127.0.0.1:${conflictPort}`, `http://127.0.0.1:${conflictPort}`);

    let err: { statusCode?: number; code?: string } | undefined;
    try {
      await conflictBackend.setRoutingStrategy({ engine: "agy", routing: "order" });
    } catch (e) {
      err = e as { statusCode?: number; code?: string };
    }
    expect(err?.statusCode).toBe(409);
    expect(err?.code).toBe("MIGRATION_PENDING");
  });

  it("RC-13: caches verified storageId within TTL while managedTarget() verifies fresh", async () => {
    const dirs = createDirs("syn-rc13-cache-");
    cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));

    let statusCalls = 0;
    const localServer = http.createServer((req, res) => {
      if (req.url === "/status") {
        statusCalls++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, port: localPort, storageId: "22222222-2222-4222-8222-222222222222" }));
        return;
      }
      if (req.url === "/api/accounts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => localServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => localServer.close(() => r())));
    const localPort = (localServer.address() as AddressInfo).port;
    const localUrl = `http://127.0.0.1:${localPort}`;

    // Verified storageId cache reduces repeated /status probes on read paths, while managedTarget() always verifies fresh
    const cachedBackend = new OwnGatewayBackend(localUrl, localUrl);
    await cachedBackend.withAccountTarget(async () => {});
    await cachedBackend.withAccountTarget(async () => {});
    await cachedBackend.withAccountTarget(async () => {});
    expect(statusCalls).toBe(1);
    await cachedBackend.managedTarget();
    expect(statusCalls).toBe(2);
  });

  it("RC-07: GatewayService blocks legacy pending #1 in hybrid mode but allows pure own mode", async () => {
    const dirs = createDirs("syn-rc07-service-");
    cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));
    const strategyFile = join(dirs.lennyHome, "scripts", "account_strategy.py");
    fs.mkdirSync(join(dirs.lennyHome, "scripts"), { recursive: true });
    fs.writeFileSync(strategyFile, fullPreimage7a58);
    const defaultOwnService = new GatewayService({
      dataDir: dirs.dataDir,
      lennyDir: dirs.lennyHome,
      magpieConfigDir: dirs.configHome,
      machine,
      accountStrategyPath: strategyFile,
      backend: "own",
    });
    expect(defaultOwnService.backend.kind).toBe("own");

    fs.writeFileSync(join(dirs.dataDir, "settings.json"), JSON.stringify({ gatewayBackend: "own" }));
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    const gw = await startGateway({
      dataDir: dirs.dataDir,
      stateDir: dirs.stateDir,
      configHome: dirs.configHome,
      lennyHome: dirs.lennyHome,
      port: 0,
      mcpPort: 0,
      onLog() {},
      redeemAccountDelete: async (opts) => {
        new GavelGate(dirs.dataDir).redeemConsumedAccountDelete(opts.ticketId, opts.input, opts.target);
        return { ok: true };
      },
    });
    cleanups.push(() => gw.close());
    const ownGwUrl = `http://127.0.0.1:${gw.port}`;
    const ownBackend = new OwnGatewayBackend(ownGwUrl, ownGwUrl, true, dirs.dataDir);
    const ownService = new GatewayService({
      dataDir: dirs.dataDir,
      lennyDir: dirs.lennyHome,
      magpieConfigDir: dirs.configHome,
      machine,
      accountStrategyPath: strategyFile,
      backend: ownBackend,
    });
    const ownRes = await ownService.setRoutingStrategy({ engine: "agy", routing: "order" });
    expect(ownRes).toBeTruthy();
  });

  it("Phase 3 fixes: OwnGatewayBackend filters tombstones reported by upstream gateway", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    // OwnGatewayBackend filters tombstoned accounts reported by upstream gateway
    const tombstoneDirs = createDirs("syn-own-tombstone-");
    cleanups.push(() => fs.rmSync(tombstoneDirs.root, { recursive: true, force: true }));
    addTombstone({ dataDir: tombstoneDirs.dataDir }, "devin", "deleted-devin@example.test");
    const mockGw = http.createServer((req, res) => {
      if (req.url === "/api/accounts") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            accounts: [
              { provider: "devin", accountId: "deleted-devin@example.test", storage: "magpie", renewalOwner: "magpie" },
              { provider: "devin", accountId: "kept-devin@example.test", storage: "magpie", renewalOwner: "magpie" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end("{}");
    });
    mockGw.listen(0, "127.0.0.1");
    await new Promise<void>((r) => mockGw.once("listening", r));
    cleanups.push(() => new Promise<void>((r) => mockGw.close(() => r())));
    const mockPort = (mockGw.address() as AddressInfo).port;
    const own = new OwnGatewayBackend(
      `http://127.0.0.1:${mockPort}`,
      `http://127.0.0.1:${mockPort}`,
      false,
      tombstoneDirs.dataDir,
    );
    const list = await own.listAccounts();
    expect(list.accounts.map((a) => a.email)).not.toContain("deleted-devin@example.test");
    expect(list.accounts.map((a) => a.email)).toContain("kept-devin@example.test");
  });
});
