import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { liveFeed } from "../src/adapters/legacy-magpie/liveFeed";
import { startGateway } from "../src/account-gateway/server";
import { AccountVault } from "../src/account-gateway/accountVault";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix = "syn-codex-routing-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakeJwt(payload: Record<string, unknown>) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${b}.sig`;
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Stage 1a Codex routing 31fc0edf517089cd & real model discovery fix", () => {
  it("resolves top-level array logins.json codex routingId to email in liveFeed", () => {
    const dir = tempDir();
    const config = path.join(dir, "magpie");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(path.join(config, "official-codex"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    fs.writeFileSync(
      path.join(config, "logins.json"),
      JSON.stringify([{ id: "31fc0edf517089cd", agent: "codex", user: "codex-user@example.test" }]),
    );
    fs.writeFileSync(
      path.join(config, "official-codex", "routes-log.jsonl"),
      JSON.stringify({
        at: "2026-12-04T14:30:23.066Z",
        event: "start",
        thread: "thr-1",
        account: "31fc0edf517089cd",
      }) + "\n",
    );

    const feed = liveFeed(config, stateDir);
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0].entryId).toBe("codex");
    expect(feed.events[0].account).toBe("codex-user@example.test");
  });

  it("resolves 16-hex routing ID without logins.json or hand-seeded routingId via official-codex/homes, suppresses unknown hex IDs, and discovers real Codex models honestly", async () => {
    const dir = tempDir();
    const prevStore = process.env.SYN_SECRET_STORE;
    process.env.SYN_SECRET_STORE = "file";
    cleanups.push(() => {
      if (prevStore === undefined) delete process.env.SYN_SECRET_STORE;
      else process.env.SYN_SECRET_STORE = prevStore;
    });

    const config = path.join(dir, "magpie");
    const stateDir = path.join(dir, "account-gateway");
    fs.mkdirSync(path.join(config, "official-codex", "homes", "31fc0edf517089cd"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // NO logins.json AND NO hand-seeded routingId in vault: resolve from official-codex/homes/<16-hex>/auth.json!
    fs.writeFileSync(
      path.join(config, "official-codex", "homes", "31fc0edf517089cd", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: fakeJwt({ email: "codex-user@example.test" }),
          access_token: fakeJwt({ email: "codex-user@example.test", exp: 4102444800 }),
        },
      }),
    );

    // Include BOTH a resolvable 16-hex ID AND a newer orphaned 16-hex ID (must NOT leak deadbeef12345678!)
    fs.writeFileSync(
      path.join(config, "official-codex", "routes-log.jsonl"),
      [
        JSON.stringify({
          at: "2026-12-04T14:30:23.066Z",
          event: "start",
          thread: "thr-2",
          account: "31fc0edf517089cd",
        }),
        JSON.stringify({
          at: "2026-12-04T14:35:00.000Z",
          event: "start",
          thread: "thr-orphan",
          account: "deadbeef12345678",
        }),
      ].join("\n") + "\n",
    );

    const vault = new AccountVault({ stateDir, dataDir: dir });
    vault.upsert(
      { provider: "codex", accountId: "codex-user@example.test", on: true },
      {
        access: fakeJwt({ email: "codex-user@example.test", exp: 4102444800 }),
        refresh: "rt_test_codex",
        expires: Date.now() + 3600_000,
      },
    );
    vault.close();

    // Seed quota WITHOUT models and WITHOUT local models_cache.json -> MUST stay honest warn / 0 models (no fake ready!)
    fs.writeFileSync(
      path.join(stateDir, "quotas-cache.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          {
            provider: "codex",
            accountId: "codex-user@example.test",
            readAt: new Date().toISOString(),
            plan: "plus",
            windows: [
              { name: "5 hours", remainingPct: 82, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
            ],
          },
        ],
      }),
    );

    const gwNoModels = await startGateway({
      dataDir: dir,
      stateDir,
      lennyHome: dir,
      configHome: config,
      port: 0,
      mcpPort: 0,
      nativeEnv: { ...process.env, HOME: dir, CODEX_HOME: path.join(dir, ".codex"), SYN_SECRET_STORE: "file" },
    });
    cleanups.push(() => gwNoModels.close());

    const noModelRes = await fetch(`http://127.0.0.1:${gwNoModels.port}/api/routing`);
    const noModelRouting = (await noModelRes.json()) as {
      entriesSummary?: Array<{ entryId: string; health: string; account: string | null; modelCount: number }>;
    };
    const codexNoModel = noModelRouting.entriesSummary?.find((e) => e.entryId === "codex");
    expect(codexNoModel).toBeDefined();
    expect(codexNoModel!.modelCount).toBe(0);
    expect(codexNoModel!.health).toBe("warn");
    expect(codexNoModel!.account).toBe("codex-user@example.test");
    await gwNoModels.close();

    // Now seed real official Codex CLI models_cache.json -> discovers real visible models -> ready with exact count!
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", visibility: "list" },
          { slug: "gpt-5.6-luna", visibility: "list" },
          { slug: "gpt-internal-hidden", visibility: "hide" },
        ],
      }),
    );

    const gw = await startGateway({
      dataDir: dir,
      stateDir,
      lennyHome: dir,
      configHome: config,
      port: 0,
      mcpPort: 0,
      nativeEnv: { ...process.env, HOME: dir, CODEX_HOME: path.join(dir, ".codex"), SYN_SECRET_STORE: "file" },
    });
    cleanups.push(() => gw.close());

    const routingRes = await fetch(`http://127.0.0.1:${gw.port}/api/routing`);
    expect(routingRes.status).toBe(200);
    const routing = (await routingRes.json()) as {
      entriesSummary?: Array<{ entryId: string; health: string; account: string | null; modelCount: number }>;
    };
    const codex = routing.entriesSummary?.find((e) => e.entryId === "codex");
    expect(codex).toBeDefined();
    expect(codex!.health).toBe("ready");
    expect(codex!.modelCount).toBe(2);
    expect(codex!.account).toBe("codex-user@example.test");

    const liveRes = await fetch(`http://127.0.0.1:${gw.port}/api/live-feed`);
    expect(liveRes.status).toBe(200);
    const feed = (await liveRes.json()) as { events: Array<{ entryId: string; account: string | null }> };
    const codexEvents = feed.events.filter((e) => e.entryId === "codex");
    expect(codexEvents.some((e) => e.account === "codex-user@example.test")).toBe(true);
    expect(codexEvents.some((e) => e.account === "deadbeef12345678")).toBe(false);
  });
});
