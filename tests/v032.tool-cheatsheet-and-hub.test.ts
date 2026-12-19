import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpVault } from "../src/account-gateway/mcpVault";
import { startGateway } from "../src/account-gateway/server";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { describeMcpService, MCP_SERVICE_SUMMARIES, tokenizeCatalogQuery } from "../src/kernel/mcpServiceSummaries";
import { buildOpeningToolCheatSheet } from "../src/kernel/agent/toolCheatSheet";
import type { GatewayMcpConnection, ThreadRecord } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function tempDir(prefix = "v032-cheatsheet-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeThread(threadId = "th-1"): ThreadRecord {
  return {
    threadId,
    projectId: "proj-1",
    title: "新对话",
    entryId: "mock",
    status: "idle",
    archived: false,
    originKind: "user",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    lastActivityAt: "2026-12-09T00:00:00.000Z",
    queuedCount: 0,
    effectivePermissionMode: "auto",
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("W-5B: mcpHub lazy status, Chinese MCP summaries, multi-word catalog query & opening tool cheat sheet", () => {
  it("mcpHub.hubTools() distinguishes 4 clear states (需授权 / 已连接 / 异常 / 已授权待连) and never scares AI with 未连接", async () => {
    const root = tempDir("v032-hub-states-");
    const servicesDir = path.join(root, "mcp/services");
    fs.mkdirSync(servicesDir, { recursive: true });

    // 1. Authorized idle HTTP service (has token in vault, never started yet)
    fs.writeFileSync(
      path.join(servicesDir, "mobbin.json"),
      JSON.stringify({ name: "Mobbin", transport: "http", url: "https://mcp.mobbin.example/mcp", authType: "oauth" }),
    );
    // 2. OAuth service lacking token -> 需授权
    fs.writeFileSync(
      path.join(servicesDir, "notion.json"),
      JSON.stringify({ name: "Notion", transport: "http", url: "https://mcp.notion.example/mcp", authType: "oauth" }),
    );
    // 3. Disabled service -> omitted
    fs.writeFileSync(
      path.join(servicesDir, "box.json"),
      JSON.stringify({ name: "Box", transport: "http", url: "https://mcp.box.example/mcp", enabled: false }),
    );
    // 4. Local stdio service that we will connect via probe -> 已连接
    const stdioScript = path.join(root, "ok-mcp.cjs");
    fs.writeFileSync(
      stdioScript,
      `require("readline").createInterface({input:process.stdin}).on("line", line => {
        const f = JSON.parse(line);
        if (f.id === undefined) return;
        const result = f.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "ok" } }
          : { tools: [{ name: "ping", description: "pong", inputSchema: { type: "object" } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result }) + "\\n");
      });`,
    );
    fs.writeFileSync(
      path.join(servicesDir, "syn-vault.json"),
      JSON.stringify({ name: "Syn Vault", command: process.execPath, args: [stdioScript] }),
    );
    // 5. Failing HTTP service -> after failed probe -> 异常
    fs.writeFileSync(
      path.join(servicesDir, "broken-svc.json"),
      JSON.stringify({ name: "BrokenSvc", transport: "http", url: "https://broken.example/mcp" }),
    );

    const vault = new McpVault(root);
    vault.update("mobbin", { accessToken: "valid-token" });

    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("network unreachable");
    });

    const hub = new McpHub(root, 4000, 4000, 2000, undefined, { stateDir: root, configHome: root, fetch: fetcher });
    onTestFinished(() => hub.close());

    // Before any probe: mobbin & syn-vault are 已授权待连, notion is 需授权, box is omitted
    const beforeReply = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const beforeDesc = String(beforeReply.result.tools[0].description);
    expect(beforeDesc).toContain("Mobbin(已授权待连)");
    expect(beforeDesc).toContain("Syn Vault(已授权待连)");
    expect(beforeDesc).toContain("Notion(需授权)");
    expect(beforeDesc).not.toContain("未连接");
    expect(beforeDesc).not.toContain("Box(");

    // Connect syn-vault and fail broken-svc
    await hub.probeService("syn-vault");
    await hub.probeService("broken-svc");

    const afterReply = await hub.rpcHub({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const afterDesc = String(afterReply.result.tools[0].description);
    expect(afterDesc).toContain("Syn Vault(已连接/1工具)");
    expect(afterDesc).toContain("Mobbin(已授权待连)");
    expect(afterDesc).toContain("Notion(需授权)");
    expect(afterDesc).toContain("BrokenSvc(异常)");
    expect(afterDesc).not.toContain("未连接");
  });

  it("mcpServiceSummaries covers all common external MCPs, normalizes aliases, and tokenizes multi-word queries", () => {
    const requiredIds = [
      "mobbin", "magic-patterns", "lovable", "framer", "canva", "linear", "notion",
      "elevenlabs", "runway", "railway", "supabase", "jam", "posthog", "readwise",
      "syn-vault", "entire-review", "gflow", "granola", "sentry", "github", "cloudflare",
      "resend", "openrouter", "telegram", "box", "devin", "langsmith", "higgsfield",
      "ploy", "textexpander",
    ];
    for (const id of requiredIds) {
      expect(MCP_SERVICE_SUMMARIES[id], `missing summary for ${id}`).toBeTruthy();
      expect(describeMcpService(id)).toBe(MCP_SERVICE_SUMMARIES[id]);
    }

    // Alias / formatting normalization
    expect(describeMcpService("Magic Patterns")).toBe(MCP_SERVICE_SUMMARIES["magic-patterns"]);
    expect(describeMcpService("ElevenLabs")).toBe(MCP_SERVICE_SUMMARIES.elevenlabs);
    expect(describeMcpService("GitHub MCP")).toBe(MCP_SERVICE_SUMMARIES.github);
    expect(describeMcpService("mcp-server-notion")).toBe(MCP_SERVICE_SUMMARIES.notion);
    expect(describeMcpService("Syn Vault")).toBe(MCP_SERVICE_SUMMARIES["syn-vault"]);
    expect(describeMcpService("cloudflare-workers")).toBe(MCP_SERVICE_SUMMARIES.cloudflare);

    // Unknown services return undefined without false positives
    expect(describeMcpService("unknown-custom-mcp")).toBeUndefined();
    expect(describeMcpService("toolbox")).toBeUndefined();

    // Multi-word tokenization
    expect(tokenizeCatalogQuery("UI 原型")).toEqual(["ui", "原型"]);
    expect(tokenizeCatalogQuery("配音 elevenlabs")).toEqual(["配音", "elevenlabs"]);
    expect(tokenizeCatalogQuery("知识库，vault / obsidian | 笔记 + 精华、vault")).toEqual([
      "知识库", "vault", "obsidian", "笔记", "精华",
    ]);
    expect(tokenizeCatalogQuery("   ")).toEqual([]);
  });

  it("capabilityCatalog enriches external MCP descriptions in Chinese and supports multi-word tokenized matching", async () => {
    const baseDeps = {
      localNodeId: "local-1",
      localMachine: "win-wsl",
      remoteServices: {
        intelRadar: { machine: "primary-host" },
      },
      listCapabilities: () => [],
      listMcpConnections: () => [
        { id: "syn-vault", name: "Syn Vault", enabled: true, transport: { type: "stdio" } },
      ],
      listGatewayMcpConnections: async (): Promise<GatewayMcpConnection[]> => [
        { id: "mobbin", name: "Mobbin", transport: "http", enabled: true, status: "authorized_idle" },
        {
          id: "magic-patterns",
          name: "Magic Patterns",
          description: "Generate UI components",
          transport: "http",
          enabled: true,
          status: "authorized_idle",
        },
        { id: "elevenlabs", name: "ElevenLabs", transport: "http", enabled: true, status: "connected" },
        { id: "linear", name: "Linear", transport: "http", enabled: true, status: "authorized_idle" },
        { id: "jam", name: "Jam", transport: "http", enabled: true, status: "authorized_idle" },
        { id: "entire-review", name: "Entire Review", transport: "stdio", enabled: true, status: "stopped" },
      ],
    };

    const all = await buildCapabilityCatalog(baseDeps, { kind: "mcp" });
    expect(all.items.find((i) => i.id === "mcp:gateway:mobbin")?.description).toBe("查真实产品 UI 界面与交互参考");
    expect(all.items.find((i) => i.id === "mcp:gateway:magic-patterns")?.description).toBe(
      "生成与探索前端 UI 组件原型（Generate UI components）",
    );
    expect(all.items.find((i) => i.id === "mcp:gateway:elevenlabs")?.description).toBe("AI 语音合成、克隆与配音");
    expect(all.items.find((i) => i.id === "mcp:syn:syn-vault")?.description).toBe("读写个人 Obsidian 知识库与精华笔记");

    // Multi-word queries return real hits
    const uiProto = await buildCapabilityCatalog(baseDeps, { query: "UI 原型" });
    expect(uiProto.items.map((i) => i.id)).toEqual(["mcp:gateway:magic-patterns"]);

    const voice = await buildCapabilityCatalog(baseDeps, { query: "配音 elevenlabs" });
    expect(voice.items.map((i) => i.id)).toEqual(["mcp:gateway:elevenlabs"]);

    const vault = await buildCapabilityCatalog(baseDeps, { query: "知识库 vault" });
    expect(vault.items.map((i) => i.id)).toEqual(["mcp:syn:syn-vault"]);

    const bugVideo = await buildCapabilityCatalog(baseDeps, { query: "录屏、bug" });
    expect(bugVideo.items.map((i) => i.id)).toEqual(["mcp:gateway:jam"]);

    const codeReview = await buildCapabilityCatalog(baseDeps, { query: "代码评审|回放" });
    expect(codeReview.items.map((i) => i.id)).toEqual(["mcp:gateway:entire-review"]);

    const remoteMachine = await buildCapabilityCatalog(baseDeps, { query: "primary-host/雷达" });
    expect(remoteMachine.items.map((i) => i.id)).toEqual(["service:intel-radar"]);

    // Mismatched token combination returns 0 hits (strict AND)
    const noMatch = await buildCapabilityCatalog(baseDeps, { query: "配音 linear" });
    expect(noMatch.items).toHaveLength(0);
  });

  it("buildOpeningToolCheatSheet outputs concise grouped markdown, excludes needs_auth/disabled, and degrades safely on slow/offline hub", async () => {
    const thread = makeThread("th-unit");
    const baseHost = {
      dir: tempDir("v032-unit-host-"),
      meta: { read: () => ({ threads: {} }) } as never,
      servers: [{ name: "syn", command: "node", args: [], env: [] }],
      getMcpProvider: () => () => [{ type: "http", name: "syn-hub", url: "http://127.0.0.1:3450/mcp/hub", headers: [] }],
    };

    const connections: GatewayMcpConnection[] = [
      { id: "mobbin", name: "Mobbin", transport: "http", enabled: true, status: "authorized_idle" },
      { id: "framer", name: "Framer", transport: "http", enabled: true, status: "connected" },
      { id: "elevenlabs", name: "ElevenLabs", transport: "http", enabled: true, status: "authorized_idle" },
      { id: "syn-vault", name: "Syn Vault", transport: "stdio", enabled: true, status: "stopped" },
      { id: "github", name: "GitHub", transport: "http", enabled: true, status: "connected" },
      { id: "notion", name: "Notion", transport: "http", enabled: true, status: "needs_auth" },
      { id: "linear", name: "Linear", transport: "http", enabled: false, status: "disabled" },
      { id: "sentry", name: "Sentry", transport: "http", enabled: true, status: "error", lastError: "502" },
    ];

    const sheet = await buildOpeningToolCheatSheet({
      host: baseHost,
      thread,
      entry: { id: "mock", capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true } },
      gatewayConnections: connections,
    });

    expect(sheet).toBeTruthy();
    const lines = sheet!.split("\n");
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(lines[0]).toBe("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(sheet).toContain("`syn-hub`（`find_tools` → `call_tool`）");
    expect(sheet).toContain("`kb_search`/`kb_read`");
    expect(sheet).toContain("`gateway_realtime_state`");
    expect(sheet).toContain("`list_capability_catalog`");
    expect(sheet).toContain("`run_tool`");
    expect(sheet).toContain("本机可用原版 ego-browser 时优先调原版");
    expect(sheet).toContain("`mobbin`（查真实产品 UI 界面与交互参考）");
    expect(sheet).toContain("`framer`（设计、编辑与发布网站页面）");
    expect(sheet).toContain("`elevenlabs`（AI 语音合成、克隆与配音）");
    expect(sheet).toContain("`syn-vault`（读写个人 Obsidian 知识库与精华笔记）");
    expect(sheet).toContain("`github`（代码仓库、Issue 与 PR 操作）");
    // Strictly exclude needs_auth / disabled / error services from ready list
    expect(sheet).not.toContain("`notion`");
    expect(sheet).not.toContain("`linear`");
    expect(sheet).not.toContain("`sentry`");
    expect(sheet).toContain("已省略 1 个需授权、2 个停用/异常服务");

    // Non-blocking fallback when loopback endpoint hangs past timeout
    const hangingServer = http.createServer(() => {
      // intentionally never responds
    });
    hangingServer.listen(0, "127.0.0.1");
    await once(hangingServer, "listening");
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          hangingServer.closeAllConnections();
          hangingServer.close(() => resolve());
        }),
    );
    const hangPort = (hangingServer.address() as AddressInfo).port;
    const t0 = Date.now();
    const fallbackSheet = await buildOpeningToolCheatSheet({
      host: {
        ...baseHost,
        getMcpProvider: () => () => [{ type: "http", name: "syn-hub", url: `http://127.0.0.1:${hangPort}/mcp/hub` }],
      },
      thread,
      entry: { id: "mock", capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true } },
      timeoutMs: 80,
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(fallbackSheet).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(fallbackSheet).toContain("`list_capability_catalog`");

    // MCP-less entry or disabled syn-hub returns null
    const noMcpEntry = await buildOpeningToolCheatSheet({
      host: baseHost,
      thread,
      entry: { id: "lenny", capabilities: { mcp: false, nativeCompact: false, loadSession: true, cancel: true } },
      gatewayConnections: connections,
    });
    expect(noMcpEntry).toBeNull();

    const disabledHub = await buildOpeningToolCheatSheet({
      host: {
        ...baseHost,
        meta: { read: () => ({ threads: { [thread.threadId]: { disabledMcpNames: ["syn-hub"] } } }) } as never,
      },
      thread,
      entry: { id: "mock", capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true } },
      gatewayConnections: connections,
    });
    expect(disabledHub).toBeNull();
  });

  it("turnRunner injects opening tool cheat sheet ONLY on turn 1 of a new thread alongside startup context", async () => {
    const gwDir = tempDir("v032-e2e-gw-");
    const gwConfig = path.join(gwDir, "config");
    const gwLenny = path.join(gwDir, "lenny");
    const gwState = path.join(gwDir, "state");
    fs.mkdirSync(path.join(gwLenny, "mcp/services"), { recursive: true });
    fs.mkdirSync(gwConfig, { recursive: true });
    fs.writeFileSync(path.join(gwConfig, "providers.json"), JSON.stringify({ providers: [], groups: [] }));

    // Authorized idle mobbin + elevenlabs, unauthenticated notion, disabled box
    fs.writeFileSync(
      path.join(gwLenny, "mcp/services/mobbin.json"),
      JSON.stringify({ name: "Mobbin", transport: "http", url: "https://mcp.mobbin.example/mcp", authType: "oauth" }),
    );
    fs.writeFileSync(
      path.join(gwLenny, "mcp/services/elevenlabs.json"),
      JSON.stringify({ name: "ElevenLabs", transport: "http", url: "https://mcp.elevenlabs.example/mcp", authType: "oauth" }),
    );
    fs.writeFileSync(
      path.join(gwLenny, "mcp/services/notion.json"),
      JSON.stringify({ name: "Notion", transport: "http", url: "https://mcp.notion.example/mcp", authType: "oauth" }),
    );
    fs.writeFileSync(
      path.join(gwLenny, "mcp/services/box.json"),
      JSON.stringify({ name: "Box", transport: "http", url: "https://mcp.box.example/mcp", enabled: false }),
    );
    const vault = new McpVault(gwState);
    vault.update("mobbin", { accessToken: "mobbin-token" });
    vault.update("elevenlabs", { accessToken: "elevenlabs-token" });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir: gwDir,
      configHome: gwConfig,
      lennyHome: gwLenny,
      stateDir: gwState,
    });
    onTestFinished(() => gw.close());

    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);

    const f = await fixture();
    const t = await f.thread();
    const prompts = () => f.calls().filter((c) => c.method === "session/prompt").map((c) => String(c.params.prompt[0].text));

    // Turn 1: injects startup context + dynamic opening tool cheat sheet
    await f.message(t.threadId, "帮我参考竞品做个登录页原型");
    await f.done(t.threadId);
    const turn1Prompt = prompts()[0];
    expect(turn1Prompt).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(turn1Prompt).toContain("`mobbin`（查真实产品 UI 界面与交互参考）");
    expect(turn1Prompt).toContain("`elevenlabs`（AI 语音合成、克隆与配音）");
    expect(turn1Prompt).not.toContain("`notion`");
    expect(turn1Prompt).not.toContain("`box`");
    expect(turn1Prompt).toContain("帮我参考竞品做个登录页原型");

    // Turn 2: does NOT re-inject the opening tool cheat sheet
    await f.message(t.threadId, "第二轮追问细节");
    await f.done(t.threadId);
    expect(prompts()[1]).toBe("第二轮追问细节");

    // 需求变更（开场白双开关 & 工具速查解耦）：旧预期关闭「我是谁」画像后连带跳过工具速查卡 →
    // 新预期工具速查卡与「我是谁」/「AGENTS.md」开场白开关解耦：关闭画像后不再注入「我是谁」，但首轮工具速查卡照常注入且第 2 轮不重复。
    const privateThread = await f.thread();
    await f.client.setThreadContextEnabled(privateThread.threadId, { enabled: false, whoamiEnabled: false, agentsMdEnabled: false });
    await f.message(privateThread.threadId, "隐私对话关闭开场白但保留工具速查");
    await f.done(privateThread.threadId);
    const privateTurn1 = prompts().at(-1)!;
    expect(privateTurn1).not.toContain("我是谁.md");
    expect(privateTurn1).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(privateTurn1).toContain("隐私对话关闭开场白但保留工具速查");

    await f.message(privateThread.threadId, "隐私对话第二轮");
    await f.done(privateThread.threadId);
    expect(prompts().at(-1)).toBe("隐私对话第二轮");
  }, 30000);
});
