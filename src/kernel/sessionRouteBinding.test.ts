import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRouterProjectionCaches } from "../adapters/legacy-magpie/routerStateProjection";
import { SessionRouteBindingStore } from "./sessionRouteBinding";

const tempDirs: string[] = [];

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-route-bind-"));
  tempDirs.push(root);
  const dataDir = path.join(root, "data");
  const configHome = path.join(root, "magpie");
  fs.mkdirSync(path.join(dataDir, "modules/usage"), { recursive: true });
  fs.mkdirSync(path.join(configHome, "official-agy"), { recursive: true });
  return { root, dataDir, configHome };
}

afterEach(() => {
  clearRouterProjectionCaches();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SessionRouteBindingStore (RC-09 AGY lifetime lock)", () => {
  it("binds on connect from session_accounts[acpSessionId] and stays immutable on turn settlement", () => {
    const { dataDir, configHome } = makeTempWorkspace();
    const acpSessionId = "49ab4baf-cae7-4f18-b832-cd78389780d9";
    const threadId = "f42faf3f-883a-44ef-a1f8-2e4e0b1b1d32";

    fs.writeFileSync(
      path.join(configHome, "official-agy/router_state.json"),
      JSON.stringify({
        session_accounts: { [acpSessionId]: "da-primary@example.test" },
        pool_current: { gemini: "jo-hijack@example.test" },
        last_selected_email: "jo-hijack@example.test",
      }),
    );

    const store = new SessionRouteBindingStore(dataDir);
    const bound = store.bindOnConnect(threadId, "agy", acpSessionId, configHome);
    expect(bound?.account).toBe("da-primary@example.test");

    // Simulate 8-second delayed turn settlement receiving a competing probe pick event for jo***
    const settled = store.recordTurnRoute(
      threadId,
      "agy",
      {
        source: "antigravity",
        account: "jo-hijack@example.test",
        alias: "jo***",
        why: "误匹配的后台探测 pick",
        accessMode: "gateway",
      },
      acpSessionId,
      configHome,
    );
    expect(settled.account).toBe("da-primary@example.test");

    // Reload from disk and verify persistence remained locked to da***
    const reloaded = new SessionRouteBindingStore(dataDir);
    expect(reloaded.get(threadId)?.account).toBe("da-primary@example.test");
  });

  it("auto-heals misbound historical f42faf3f records back to session_accounts[acpSessionId] via deferred flush", async () => {
    const { dataDir, configHome } = makeTempWorkspace();
    const acpSessionId = "49ab4baf-cae7-4f18-b832-cd78389780d9";
    const threadId = "f42faf3f-883a-44ef-a1f8-2e4e0b1b1d32";

    fs.writeFileSync(
      path.join(dataDir, "modules/usage/thread-routes.json"),
      JSON.stringify({
        [threadId]: {
          source: "antigravity",
          account: "jo-hijack@example.test",
          alias: "jo***",
          why: "历史错绑",
          accessMode: "gateway",
        },
      }),
    );
    fs.writeFileSync(
      path.join(configHome, "official-agy/router_state.json"),
      JSON.stringify({
        session_accounts: { [acpSessionId]: "da-true@example.test" },
        pool_current: { gemini: "jo-hijack@example.test" },
      }),
    );

    const store = new SessionRouteBindingStore(dataDir);
    const healed = store.resolveAgyThreadRoute(
      { threadId, entryId: "agy", acpSessionId },
      configHome,
    );
    expect(healed?.account).toBe("da-true@example.test");
    expect(healed?.why).toContain("自愈");

    // Verify healed record was persisted back to thread-routes.json via deferred flush (no sync write in hot read)
    await vi.waitFor(() => {
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(dataDir, "modules/usage/thread-routes.json"), "utf8"),
      );
      expect(onDisk[threadId].account).toBe("da-true@example.test");
    });
  });

  it("never falls back to pool_current or last_selected_email for unbound historical sessions", () => {
    const { dataDir, configHome } = makeTempWorkspace();
    const threadId = "cc930a3d-1111-2222-3333-444455556666";

    fs.writeFileSync(
      path.join(dataDir, "modules/usage/thread-routes.json"),
      JSON.stringify({
        [threadId]: {
          source: "agy",
          account: null,
          alias: null,
          why: "未能确认实际账号",
        },
      }),
    );
    fs.writeFileSync(
      path.join(configHome, "official-agy/router_state.json"),
      JSON.stringify({
        session_accounts: {},
        pool_current: { gemini: "jo-top@example.test", claude: "jo-top@example.test" },
        last_selected_email: "jo-top@example.test",
      }),
    );

    const store = new SessionRouteBindingStore(dataDir);
    const route = store.resolveAgyThreadRoute(
      { threadId, entryId: "agy", acpSessionId: "missing-sid" },
      configHome,
    );
    expect(route?.account).toBeNull();

    // Unrecorded thread with no session_accounts entry also returns undefined (no pool_current!)
    const freshUnbound = store.resolveAgyThreadRoute(
      { threadId: "a0510a2b-0000-0000-0000-000000000000", entryId: "agy", acpSessionId: null },
      configHome,
    );
    expect(freshUnbound).toBeUndefined();
  });
});
