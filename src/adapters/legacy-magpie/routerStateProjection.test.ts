import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { metadata } from "../../account-gateway/metadata";
import {
  clearRouterProjectionCaches,
  readRouterMetadata,
  resolveExactSessionAccount,
} from "./routerStateProjection";

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-rsp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearRouterProjectionCaches();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("routerStateProjection & metadata caching", () => {
  it("projects 5MB+ router_state.json with <0.05ms repeat read and enforces strict session_accounts lookup", () => {
    const configHome = makeTempDir();
    const agyDir = path.join(configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    const stateFile = path.join(agyDir, "router_state.json");

    const sessionAccounts: Record<string, string> = {};
    const sessionModels: Record<string, string> = {};
    for (let i = 0; i < 45_000; i++) {
      const sid = `sess-${i.toString().padStart(6, "0")}-uuid`;
      sessionAccounts[sid] = `acct-${i % 3}@example.invalid`;
      sessionModels[sid] = "gemini-2.5-pro-extremely-long-model-identifier-for-padding-over-5mb";
    }
    sessionAccounts["bound-session-1"] = "da***@example.invalid";

    const payload = JSON.stringify({
      session_accounts: sessionAccounts,
      session_models: sessionModels,
      pool_current: { gemini: "jo***@example.invalid", claude: "jo***@example.invalid" },
      last_selected_email: "jo***@example.invalid",
    });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(5_000_000);
    fs.writeFileSync(stateFile, payload);

    // Cold read
    const cold = readRouterMetadata(configHome);
    expect(cold?.session_accounts?.["bound-session-1"]).toBe("da***@example.invalid");
    expect(Object.isFrozen(cold)).toBe(true);

    // Warm repeat reads must be <0.05ms average
    for (let i = 0; i < 100; i++) resolveExactSessionAccount("bound-session-1", configHome);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      if (resolveExactSessionAccount("bound-session-1", configHome) !== "da***@example.invalid") {
        throw new Error("Expected exact cached account");
      }
    }
    const avgMs = (performance.now() - t0) / 1000;
    expect(avgMs).toBeLessThan(0.05);

    // STRICT lookup: NEVER falls back to pool_current or last_selected_email
    expect(resolveExactSessionAccount("unknown-session-id", configHome)).toBeNull();
    expect(resolveExactSessionAccount("", configHome)).toBeNull();
    expect(resolveExactSessionAccount(null, configHome)).toBeNull();
    expect(resolveExactSessionAccount(undefined, configHome)).toBeNull();
  });

  it("wires account-gateway/metadata.ts through cached projection and invalidates on file edit", () => {
    const configHome = makeTempDir();
    const providersFile = path.join(configHome, "providers.json");
    fs.writeFileSync(
      providersFile,
      JSON.stringify({
        providers: [{ id: "antigravity", accountOrder: ["a@example.invalid"], secretEnv: "SHOULD_BE_SKIPPED" }],
      }),
    );

    const first = metadata(configHome, "providers.json", {
      providers: { id: true, accountOrder: true },
    }) as { providers: Array<{ id: string; accountOrder: string[]; secretEnv?: string }> };
    expect(first.providers).toEqual([{ id: "antigravity", accountOrder: ["a@example.invalid"] }]);
    // Callers like accountsEngine mutate returned provider rows
    first.providers[0].accountOrder.push("mutated");

    const second = metadata(configHome, "providers.json", {
      providers: { id: true, accountOrder: true },
    }) as { providers: Array<{ id: string; accountOrder: string[] }> };
    expect(second.providers[0].accountOrder).toEqual(["a@example.invalid"]);

    fs.writeFileSync(
      providersFile,
      JSON.stringify({
        providers: [{ id: "antigravity", accountOrder: ["b@example.invalid"] }],
      }),
    );
    const third = metadata(configHome, "providers.json", {
      providers: { id: true, accountOrder: true },
    }) as { providers: Array<{ id: string; accountOrder: string[] }> };
    expect(third.providers[0].accountOrder).toEqual(["b@example.invalid"]);
  });
});
