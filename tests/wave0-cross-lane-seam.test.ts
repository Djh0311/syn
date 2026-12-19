import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { startGateway } from "../src/account-gateway/server";
import type { Entry } from "../src/kernel/acpEntries";
import { updateEntryModelVisibility } from "../src/kernel/agent/opencodeAuth";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { fixture } from "./kernelFixture";

describe("Wave 0 Cross-Lane Real HTTP Kernel Seam Integration (C + D + E + F)", () => {
  it("1. C <-> E seam: real HTTP POST /threads, PATCH /threads/:id, and POST /threads/:id/handoff enforce disabled models while allowing enabled models", async () => {
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave0-seam-script-"));
    const scriptPath = path.join(probeRoot, "noop.mjs");
    fs.writeFileSync(
      scriptPath,
      `import {createInterface} from "node:readline";
const send = m => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\\n");
createInterface({input:process.stdin}).on("line", line => {
  const {method,id,params:p} = JSON.parse(line);
  if (method === "initialize") return send({id, result:{protocolVersion:1, agentCapabilities:{loadSession:true}}});
  if (method === "session/new") return send({id, result:{sessionId:crypto.randomUUID(), models:{currentModelId:"model-on", availableModels:[{modelId:"model-on",name:"Model On"},{modelId:"model-off",name:"Model Off"}]}}});
  if (method === "session/prompt") {
    send({method:"session/update", params:{sessionId:p.sessionId, update:{sessionUpdate:"agent_message_chunk", content:{type:"text", text:"ok"}}}});
    return send({id, result:{stopReason:"end_turn"}});
  }
  if (id !== undefined) send({id, result:{}});
});\n`,
    );
    const entries: Entry[] = [
      {
        id: "mock",
        label: "Mock Entry",
        command: process.execPath,
        args: [scriptPath],
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        defaultModelId: "model-on",
        models: [
          { modelId: "model-on", name: "Model On", enabled: true },
          { modelId: "model-off", name: "Model Off", enabled: false },
        ],
      },
      {
        id: "lenny",
        label: "Lenny Managed",
        command: process.execPath,
        args: [scriptPath],
        installed: true,
        managedCatalog: true,
        capabilitySource: "gateway_snapshot",
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        defaultModelId: "lenny/claude-opus-5-5",
        models: [{ modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true }],
      },
    ];
    const token = randomUUID();
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const gwDir = path.join(probeRoot, "gw");
    const gwStateDir = path.join(gwDir, "account-gateway");
    const gwConfigDir = path.join(gwDir, "config");
    const gwLennyDir = path.join(gwDir, "lenny");
    for (const d of [gwDir, gwStateDir, gwConfigDir, gwLennyDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(
      path.join(gwConfigDir, "providers.json"),
      JSON.stringify({ providers: [{ id: "factory", routing: "order" }], groups: [] }),
    );
    const vault = new AccountVault({ dataDir: gwDir, stateDir: gwStateDir });
    vault.upsert(
      { provider: "factory", accountId: "fac@example.com", on: true, preferred: true },
      { type: "oauth", access: "tok-fac", refresh: "rt-fac", expires: Date.now() + 3600_000 },
    );
    setAccountRenewalOwner(gwDir, { provider: "factory", accountId: "fac@example.com", owner: "syn-gateway" });
    vault.close();

    const gw = await startGateway({
      dataDir: gwDir,
      stateDir: gwStateDir,
      configHome: gwConfigDir,
      lennyHome: gwLennyDir,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      isolate: false,
      onLog() {},
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "claude-opus-5-5": {
                id: "claude-opus-5-5",
                name: "Claude Opus 5.5",
                provider: { npm: "@ai-sdk/anthropic", api: "http://127.0.0.1:9/v1" },
                context_length: 200000,
                max_output_tokens: 16384,
              },
              "claude-fable-5-1": {
                id: "claude-fable-5-1",
                name: "Claude Fable 5.1",
                provider: { npm: "@ai-sdk/anthropic", api: "http://127.0.0.1:9/v1" },
                context_length: 200000,
                max_output_tokens: 16384,
              },
            }),
          },
          auth: {
            loader: async () => ({ baseURL: "http://127.0.0.1:9/v1", apiKey: "tok-fac" }),
          },
        }),
      },
    });
    const gwUrl = `http://127.0.0.1:${gw.port}`;
    await fetch(`${gwUrl}/api/capabilities/discover`, { method: "POST" });

    const gatewayService = new GatewayService({
      dataDir: gwDir,
      magpieConfigDir: gwConfigDir,
      lennyDir: gwLennyDir,
      ownGatewayUrl: gwUrl,
      ownMcpUrl: `http://127.0.0.1:${gw.mcpPort}`,
      machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
      execFileImpl: async () => {
        throw new Error("no gateway proc");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    const f = await fixture({
      authToken: token,
      entries,
      gatewayService,
      mockModelIds: ["model-on", "model-off", "lenny/claude-opus-5-5"],
    });
    try {
      updateEntryModelVisibility(f.dataDir, {
        entryId: "mock",
        updates: [{ modelId: "model-off", enabled: false }],
      });
      const proj = await f.project();
      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      };

      // Disable lenny/claude-fable-5-1 via REAL kernel gateway endpoint (POST /api/gateway/models)
      const routingRes = await fetch(`${f.url}/api/gateway/routing`, { headers });
      expect(routingRes.status).toBe(200);
      const routingBody = (await routingRes.json()) as {
        lenny?: { sources?: Array<{ id: string; revision?: string }> };
        models?: Array<{ id: string }>;
      };
      const fableRow = routingBody.models?.find((m) => m.id.includes("claude-fable-5-1"));
      const factoryRev = routingBody.lenny?.sources?.find((s) => s.id === "factory")?.revision;
      expect(fableRow).toBeDefined();
      expect(factoryRev).toBeDefined();
      const disableModelRes = await fetch(`${f.url}/api/gateway/models`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          sources: [
            {
              source: "factory",
              revision: factoryRev!,
              changes: [{ id: fableRow!.id, enabled: false }],
            },
          ],
        }),
      });
      expect(disableModelRes.status).toBe(200);

      // Disable an API Key provider model via REAL gateway_apikey_provider_upsert capability (PUT /api/api-key-providers/:id)
      await f.client.invokeCapability("gateway_apikey_provider_upsert", {
        providerId: "my-or",
        displayName: "My OR",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test-key",
        enabled: true,
        models: [
          { id: "api-on", enabled: true },
          { id: "api-off", enabled: false },
        ],
      });

      // 1) POST /api/threads with disabled model -> 400
      const createDisabled = await fetch(`${f.url}/api/threads`, {
        method: "POST",
        headers,
        body: JSON.stringify({ projectId: proj.projectId, entryId: "mock", modelId: "model-off", title: "Blocked" }),
      });
      expect(createDisabled.status).toBe(400);

      // 2) POST /api/threads with enabled model -> 200
      const created = await f.client.createThread({
        projectId: proj.projectId,
        entryId: "mock",
        modelId: "model-on",
        title: "Allowed",
      });
      expect(created.modelId).toBe("model-on");

      // 3) PATCH /api/threads/:id switching to disabled model -> 400
      const patchDisabled = await fetch(`${f.url}/api/threads/${created.threadId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ modelId: "model-off" }),
      });
      expect(patchDisabled.status).toBe(400);

      // 4) POST /api/threads/:id/handoff to disabled model -> 400
      const handoffDisabled = await fetch(`${f.url}/api/threads/${created.threadId}/handoff`, {
        method: "POST",
        headers,
        body: JSON.stringify({ agentId: "mock", modelId: "model-off" }),
      });
      expect(handoffDisabled.status).toBe(400);

      // 5) Managed catalog (lenny): disabled routing model AND disabled API Key provider model fail POST/PATCH/handoff with 400
      const lennyAllowed = await f.client.createThread({
        projectId: proj.projectId,
        entryId: "lenny",
        modelId: "lenny/claude-opus-5-5",
        title: "Allowed Lenny",
      });
      expect(lennyAllowed.modelId).toBe("lenny/claude-opus-5-5");

      const lennyApiOn = await f.client.createThread({
        projectId: proj.projectId,
        entryId: "lenny",
        modelId: "lenny/apikey/my-or/api-on",
        title: "Allowed API Key Lenny",
      });
      expect(lennyApiOn.modelId).toBe("lenny/apikey/my-or/api-on");

      for (const blockedLennyModel of ["lenny/claude-fable-5-1", "lenny/apikey/my-or/api-off"]) {
        const createLennyDisabled = await fetch(`${f.url}/api/threads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            projectId: proj.projectId,
            entryId: "lenny",
            modelId: blockedLennyModel,
            title: "Blocked Lenny",
          }),
        });
        expect(createLennyDisabled.status).toBe(400);

        const patchLennyDisabled = await fetch(`${f.url}/api/threads/${lennyAllowed.threadId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ modelId: blockedLennyModel }),
        });
        expect(patchLennyDisabled.status).toBe(400);

        const handoffLennyDisabled = await fetch(`${f.url}/api/threads/${created.threadId}/handoff`, {
          method: "POST",
          headers,
          body: JSON.stringify({ agentId: "lenny", modelId: blockedLennyModel }),
        });
        expect(handoffLennyDisabled.status).toBe(400);
      }

      // Astra R2 P1-3: Transient routingSnapshot / getApiKeyProviders failure (null) MUST preserve known disabled models!
      const routingSpy = vi.spyOn(gatewayService, "routingSnapshot").mockResolvedValueOnce(null);
      const providersSpy = vi.spyOn(gatewayService, "getApiKeyProviders").mockResolvedValueOnce(null);
      await f.client.probeEntry("lenny");
      for (const blockedLennyModel of ["lenny/claude-fable-5-1", "lenny/apikey/my-or/api-off"]) {
        const stillBlocked = await fetch(`${f.url}/api/threads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            projectId: proj.projectId,
            entryId: "lenny",
            modelId: blockedLennyModel,
            title: "Still Blocked On Snapshot Failure",
          }),
        });
        expect(stillBlocked.status).toBe(400);
      }
      routingSpy.mockRestore();
      providersSpy.mockRestore();
    } finally {
      vi.unstubAllEnvs();
      await gw.close();
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }
  });

  it("2. D <-> E <-> F seam: real subagent drawer follow-up persists subagent_notice without polluting boss prompts/handoff, empty handoff auto-sends hidden turn, and pin/favorite survive kernel restart without bumping lastActivityAt", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    const proj = await f.project();
    const parent = await f.client.createThread({
      projectId: proj.projectId,
      entryId: "mock",
      title: "主对话主管",
    });
    const child = await f.client.createThread({
      projectId: proj.projectId,
      entryId: "mock",
      title: "调研子代理",
      parentThreadId: parent.threadId,
    });

    // Run a real turn on parent
    await f.message(parent.threadId, "主对话老板原话第一条");
    await f.done(parent.threadId);

    // Send follow-up directly to subagent child with fromSubagentDrawer: true
    const sendSubRes = await fetch(`${f.url}/api/threads/${child.threadId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: randomUUID(),
        text: "子代理抽屉追问细节",
        fromSubagentDrawer: true,
      }),
    });
    expect(sendSubRes.status).toBe(200);
    await f.done(child.threadId);

    // Verify parent transcript has subagent_notice, while userPrompts, userOnly, and handoff-preview stay clean
    const parentDetail = await f.client.getThreadDetail(parent.threadId);
    const notices = parentDetail.items.filter((i) => i.type === "subagent_notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.type === "subagent_notice" && notices[0].subagentThreadId).toBe(child.threadId);
    expect(notices[0]?.type === "subagent_notice" && notices[0].previewText).toBe("子代理抽屉追问细节");

    expect(parentDetail.userPrompts?.map((p) => p.text)).toEqual(["主对话老板原话第一条"]);

    const userOnlyRes = await fetch(`${f.url}/api/threads/${parent.threadId}?userOnly=1`, { headers });
    expect(userOnlyRes.status).toBe(200);
    const userOnlyBody = (await userOnlyRes.json()) as { items: Array<{ text?: string }> };
    expect(userOnlyBody.items.map((i) => i.text)).toEqual(["主对话老板原话第一条"]);

    const preview = await f.client.getHandoffPreview(parent.threadId);
    expect(preview.contextText).toContain("主对话老板原话第一条");
    expect(preview.contextText).toContain("answer 主对话老板原话第一条");
    expect(preview.contextText).toContain("note.md");
    expect(preview.contextText).not.toContain("子代理抽屉追问细节");

    // Empty-input handoff auto-sends hidden continuation message and completes real turn
    const handoffRes = await fetch(`${f.url}/api/threads/${parent.threadId}/handoff`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: "mock", autoSendFirstMessage: true }),
    });
    expect(handoffRes.status).toBe(200);
    const handedOff = (await handoffRes.json()) as { threadId: string };
    const nextDetail = await f.done(handedOff.threadId);
    const hiddenUsers = nextDetail.items.filter((i) => i.type === "user" && i.hidden === true);
    expect(hiddenUsers).toHaveLength(1);
    expect(nextDetail.items.some((i) => i.type === "assistant" && i.text.includes("answer"))).toBe(true);
    expect(nextDetail.userPrompts ?? []).toHaveLength(0);

    // Pin & Favorite toggle without mutating lastActivityAt, and persist across full kernel restart
    const quietThread = await f.client.createThread({
      projectId: proj.projectId,
      entryId: "mock",
      title: "置顶收藏持久化测试",
    });
    const beforePin = (await f.client.getThreadDetail(quietThread.threadId)).thread;
    await new Promise((r) => setTimeout(r, 25));
    const pinned = await f.client.updateThread(quietThread.threadId, { pinned: true, favorited: true });
    expect(pinned.pinned).toBe(true);
    expect(pinned.favorited).toBe(true);
    expect(pinned.pinnedAt).toBeTruthy();
    expect(pinned.favoritedAt).toBeTruthy();
    expect(pinned.lastActivityAt).toBe(beforePin.lastActivityAt);

    await f.restart();
    const afterRestart = await f.client.getThreadDetail(quietThread.threadId);
    expect(afterRestart.thread.pinned).toBe(true);
    expect(afterRestart.thread.favorited).toBe(true);
    expect(afterRestart.thread.lastActivityAt).toBe(beforePin.lastActivityAt);

    const unpinned = await f.client.updateThread(quietThread.threadId, { pinned: false, favorited: false });
    expect(unpinned.pinned).toBe(false);
    expect(unpinned.favorited).toBe(false);
    expect(unpinned.lastActivityAt).toBe(beforePin.lastActivityAt);
  });
});
