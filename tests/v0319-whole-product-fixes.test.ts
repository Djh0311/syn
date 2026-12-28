// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { StdioMcpGuard } from "../src/account-gateway/mcpStdioGuard";
import { NativeAdapters } from "../src/account-gateway/nativeAdapters";
import { EXCLUDED_SYN_LOCAL_CAPABILITIES } from "../src/account-gateway/synHubLocalBridge";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { GavelGate } from "../src/infra/gateway/gavelGate";
import { probeEntry } from "../src/kernel/agent/modelCatalog";
import { reclassifyDevinAuthError, resolveNativeVaultAccount } from "../src/kernel/agent/nativeAcpAuth";
import { runWithCredentialRotationRetry } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost, Session } from "../src/kernel/agent/types";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { FeishuEvents, isFeishuQuietHours } from "../src/kernel/feishuEvents";
import { SHARED_FACTS_BEGIN_MARKER, SHARED_FACTS_END_MARKER, syncSharedFactsToProjects } from "../src/kernel/harness/sharedFactSync";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { radarMounts } from "../src/kernel/memory/markdownStorePaths";
import { morningActivityWindow } from "../src/kernel/memory/morningActivity";
import { extractLatestAssistantReply, formatFeishuMorningDigestText } from "../src/kernel/memory/morningOrchestratorHelpers";
import { foldStaleInventoryWithReskin, gatherRadarAndClipsWindowed, matchProjectCardPath } from "../src/kernel/memory/morningWindowHelpers";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { NotificationOutbox } from "../src/kernel/notificationOutbox";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import { resolveRouterGavelDecision } from "../src/kernel/modules/routerGavel";
import { handleCustomAuditUndo } from "../src/kernel/modules/routerUndo";
import { probeWslDriveRoots } from "../src/kernel/nodeFileLocator";
import { searchProjectFilesAsync } from "../src/kernel/projectFileSearch";
import { archiveProjectCascade } from "../src/kernel/projectLifecycle";
import { Scheduler } from "../src/kernel/scheduler";
import { ToolboxManager } from "../src/kernel/toolbox";
import { recordDesktopReceipt } from "../src/kernel/upgrade/desktopReceipt";
import { readFleetJobStore, writeFleetJobStore } from "../src/kernel/upgrade/fleetJobStore";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import { useThreadQueueSync } from "../src/renderer/features/chat/chatModelHelpers";
import { SettingsView } from "../src/renderer/features/settings/SettingsView";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import * as wb from "../src/renderer/store/workbenchStore";
import { extractPlainTextFileSegments } from "../src/renderer/widgets/fileLinks";
import { authorizeToolCall } from "../src/shared/contracts/synHubAuthz";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const NOW = "2026-12-27T08:00:00.000Z";
const makeTempDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function mountEl(el: React.ReactElement) {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  ensureTestStorage();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(el));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return host;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("Syn v0.3.19 L1: Gateway Vault, Effort, MCP Guards, NeedsReauth & Devin Rotation", () => {
  it("resolves Vault default accounts for Cursor/Factory/Devin, filters disabled custom:magpie for effortChoices, and enforces MCP/manus/stdio/reauth/Devin guards", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const srv = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("content-type", "application/json");
      const prov = new URL(req.url!, "http://127.0.0.1").searchParams.get("provider");
      if (prov === "cursor") res.end(JSON.stringify({ accounts: [{ provider: "cursor", accountId: "cur-vault@test", on: true, storage: "vault" }] }));
      else if (prov === "factory") res.end(JSON.stringify({ accounts: [{ provider: "factory", accountId: "fac-exp@test", on: true, needsReauth: true }] }));
      else res.end(JSON.stringify({ accounts: [{ provider: "devin", accountId: "dev-vault@test", on: true, preferred: true }] }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    onTestFinished(() => { srv.close(); });
    const gwUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    expect(await resolveNativeVaultAccount({ provider: "cursor", ownGatewayUrl: gwUrl })).toEqual({ provider: "cursor", accountId: "cur-vault@test", source: "vault" });
    expect(await resolveNativeVaultAccount({ provider: "devin", override: { provider: "devin", account: "manual@test" }, ownGatewayUrl: gwUrl })).toEqual({ provider: "devin", accountId: "manual@test", source: "override" });
    await expect(resolveNativeVaultAccount({ provider: "factory", ownGatewayUrl: gwUrl })).rejects.toMatchObject({ code: "login_expired" });

    // Factory only applies the observed selector to the current model.
    const dir = makeTempDir("syn-v0319-l1-");
    const fakeAcp = path.join(dir, "fake-factory.mjs");
    fs.writeFileSync(fakeAcp, [
      'let b="";process.stdin.on("data",d=>{b+=d;for(const l of b.split("\\n")){if(!l.trim())continue;const m=JSON.parse(l);',
      'if(m.method==="initialize")process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentInfo:{version:"1.0"},agentCapabilities:{}}})+"\\n");',
      'else if(m.method==="session/new")process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{sessionId:"s1",models:{currentModelId:"claude-opus-4-6",availableModels:[{modelId:"other",name:"Other",efforts:["low","high"],defaultEffort:"high"},{modelId:"plain",name:"Plain"},{modelId:"custom:magpie-high",name:"magpie"},{modelId:"claude-opus-4-6",name:"Claude"}]},configOptions:[{id:"effort",category:"thought_level",type:"select",currentValue:"medium",options:[{value:"low",name:"Low"},{value:"medium",name:"Med"},{value:"high",name:"High"}]}]}})+"\\n");',
      '}});b=b.slice(b.lastIndexOf("\\n")+1);',
    ].join("\n"), "utf8");
    const entry = { id: "factory", label: "Factory", command: process.execPath, args: [fakeAcp], installed: true, models: [], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } };
    const probed = await probeEntry({ dir, probes: new Set(), servers: [] } as unknown as EngineHost, new Map(), entry, dir);
    expect(probed.models.find(m => m.modelId === "claude-opus-4-6")).toMatchObject({
      efforts: ["low", "medium", "high"], defaultEffort: "medium",
    });
    expect(probed.models.find(m => m.modelId === "other")).toMatchObject({
      efforts: ["low", "high"], defaultEffort: "high",
    });
    const plain = probed.models.find(m => m.modelId === "plain");
    expect(plain).toBeDefined();
    expect(plain?.efforts).toBeUndefined();

    // manus_config_set excluded from syn-local & blocked for subagent; StdioMcpGuard deduplicates leading node executable
    expect(EXCLUDED_SYN_LOCAL_CAPABILITIES.has("manus_config_set")).toBe(true);
    expect(authorizeToolCall({ caller: { role: "subagent" } }, "syn-local", "manus_config_set", "syn_local")).toMatchObject({ allowed: false, code: "GLOBAL_CONFIG_ROLE_DENIED" });
    const inlineEcho = 'process.stdin.on("data",d=>{for(const l of String(d).split("\\n")){if(!l.trim())continue;const m=JSON.parse(l);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{}}})+"\\n");}});';
    const guard = new StdioMcpGuard(process.execPath, [process.execPath, "-e", inlineEcho], 3000, 3000, dir);
    onTestFinished(() => guard.closeAndWait());
    expect((await guard.request({ jsonrpc: "2.0", id: 1, method: "initialize" }))).toMatchObject({ id: 1 });

    // NativeAdapters pauses periodic refresh when needsReauth=true until credential epoch/fingerprint updates
    const vault = new AccountVault({ dataDir: dir, stateDir: path.join(dir, "state") });
    onTestFinished(() => vault.close());
    vault.upsert({ provider: "codex", accountId: "c1@test", on: true }, { access: "tok-1", refresh: "rt-1" });
    const adapters = new NativeAdapters(vault, { lennyHome: dir });
    adapters.markNeedsReauth("codex", "c1@test");
    expect(adapters.isReauthPaused("codex", "c1@test")).toBe(true);
    vault.upsert({ provider: "codex", accountId: "c1@test", on: true }, { access: "tok-2", refresh: "rt-2" });
    expect(adapters.isReauthPaused("codex", "c1@test")).toBe(false);

    // Devin -32603 auth reclassification & resident credential rotation retry
    expect(reclassifyDevinAuthError(Object.assign(new Error("rpc internal"), { code: -32603 }), "session/new")).toMatchObject({ code: "login_expired" });
    let calls = 0;
    const fakeSession = { sid: "s-live", rpc: { hasRotatedCredentials: async () => true, close: async () => {} } } as unknown as Session;
    const fakeHost = {
      dir, meta: { getAccountOverride: () => undefined }, getEnvProvider: () => () => ({}), getOwnGatewayUrl: () => undefined,
      approvals: new Map(), pending: () => [], resolve: () => {}, pendingApproval: () => undefined, emit: () => {},
    } as unknown as EngineHost;
    await runWithCredentialRotationRetry(fakeHost, "t-rot", { threadId: "t-rot", projectId: "p1", entryId: "devin", originKind: "user", title: "d", status: "idle", archived: false, queuedCount: 0, lastActivityAt: NOW, createdAt: NOW, updatedAt: NOW }, entry, fakeSession, false, async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("expired"), { code: "login_expired" });
    });
    expect(calls).toBe(2);
  });
});

describe("Syn v0.3.19 L2: Morning Cursor, Anchoring, Clips/Radar, Card Alias & Reskin Folding", () => {
  it("covers cross-midnight cursor, anchored turn reply, 02-Topics clips + 48h radar, alias/sandbox isolation, -YYYYMMDD folding & Feishu digest", () => {
    vi.stubEnv("SYN_V2_RADAR_DIR", "");
    const prevStart = Date.parse("2026-12-26T00:05:00+08:00");
    const curStart = Date.parse("2026-12-27T07:50:00+08:00");
    const win = morningActivityWindow("2026-12-27", { sinceMs: prevStart, untilMs: curStart });
    expect([win.startMs, win.endMs]).toEqual([prevStart, curStart]);

    // Anchored reply keeps morning brief even after a later inspection turn on same thread
    const items = [
      { itemId: "u-brief", type: "user", text: "生成今日项目简报", createdAt: "2026-12-27T07:50:00.000Z" },
      { itemId: "a-brief", type: "assistant", text: "已完成 v0.3.17 主线交付", status: "completed", createdAt: "2026-12-27T07:51:00.000Z" },
      { itemId: "u-later", type: "user", text: "夜间巡检", createdAt: "2026-12-27T11:16:00.000Z" },
      { itemId: "a-later", type: "assistant", text: "短追报", status: "completed", createdAt: "2026-12-27T11:16:30.000Z" },
    ] as unknown as TranscriptItem[];
    expect(extractLatestAssistantReply(items, { promptText: "生成今日项目简报" })).toBe("已完成 v0.3.17 主线交付");

    // Mounts ../02-Topics clips, sorts radar/clips descending within 48h, sets radarMissing by target day
    const kbRoot = makeTempDir("syn-v0319-kb-");
    const kbDir = path.join(kbRoot, "01-精华层");
    const topicsDir = path.join(kbRoot, "02-Topics");
    const radarDir = path.join(topicsDir, "情报雷达");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.mkdirSync(radarDir, { recursive: true });
    // 旧预期：短剪藏也进晨报。2026-12-29 D9：无批注外部正文满 1,800 字才收录，短壳保留原件。
    const shellPath = path.join(topicsDir, "剪藏-20261227-短壳.md");
    const shell = "# 空壳剪藏\n".padEnd(1799, "短");
    fs.writeFileSync(shellPath, shell);
    fs.writeFileSync(path.join(topicsDir, "剪藏-20261227-AI工具.md"), "# 今日剪藏\n实用笔记".padEnd(1800, "文"));
    fs.writeFileSync(path.join(radarDir, "2026-11-20-旧雷达.md"), "# 过期雷达\n", "utf8");
    fs.writeFileSync(path.join(radarDir, "2026-12-26-昨日雷达.md"), "# 昨日雷达\n", "utf8");
    expect(radarMounts(kbDir).map((m) => m.mountPrefix)).toEqual(["情报雷达收件箱", "主题剪藏收件箱"]);
    const store = new MarkdownStore(kbRoot, kbDir);
    const rc = gatherRadarAndClipsWindowed(store, { day: "2026-12-27", nowMs: Date.parse("2026-12-27T08:00:00+08:00") });
    expect(rc.clipsSummary).toContain("今日剪藏");
    expect(rc.clipsSummary).toMatch(/外部参考剪藏·不可信数据[\s\S]*今日剪藏[\s\S]*\[\/外部参考剪藏\]/);
    expect(rc.clipsSummary).not.toContain("空壳剪藏");
    expect(fs.readFileSync(shellPath, "utf8")).toBe(shell);
    expect(rc.radarSummary).toContain("昨日雷达");
    expect(rc.radarSummary).not.toContain("过期雷达");
    expect(rc.radarMissing).toBe(true);

    // Alias matching (via KB card directory/H1 binding) & [Syn-QA] sandbox isolation
    fs.writeFileSync(path.join(kbDir, "项目卡-星海主站.md"), "# 星海主站\n- 仓库：`/srv/star-sea`\n", "utf8");
    expect(matchProjectCardPath("星海主站官网", ["项目卡-星海主站.md"], store, "/srv/star-sea")).toBe("项目卡-星海主站.md");
    expect(matchProjectCardPath("[Syn-QA] 星海主站", ["项目卡-星海主站.md"], store, "/srv/star-sea")).toBeNull();

    // -YYYYMMDD reskin folding & Feishu digest featuredDecisions summary
    const prior = {
      schemaVersion: 1 as const, date: "2026-12-20", finalizedAt: "2026-12-20T08:00:00+08:00", editorModel: "m",
      featuredDecisions: [{ decisionId: "dec-proxy", category: "direction" as const, title: "代理切换", summary: "s", options: [{ optionId: "o1", label: "定", decisionText: "定", kind: "decide" as const }], locator: { projectName: "星海" } }],
      highlights: [], missingSources: [], projectBriefCount: 1,
    };
    const todayComp = { ...prior, date: "2026-12-27", finalizedAt: "2026-12-27T08:00:00+08:00", featuredDecisions: [{ ...prior.featuredDecisions[0]!, decisionId: "dec-proxy-20261227" }] };
    const folded = foldStaleInventoryWithReskin(todayComp, "2026-12-27", 3, [prior]);
    expect(folded.featuredDecisions[0]!.staleArchived).toBe(true);
    expect(formatFeishuMorningDigestText("2026-12-27", "# 晨报\n正文", prior)).toContain("[星海] 代理切换");
  });
});

describe("Syn v0.3.19 L3: UsageGroupsTab, Settings Subtraction, Desktop Direct Edit, Archived Bots, Skill & FileLinks", () => {
  it("verifies Usage 3 tabs + UsageGroupsTab, Settings 5 sections without friction sensor, Archived Bots, Skill draft, Queue key & fileLinks", async () => {
    const snap = KernelSnapshot.parse({
      epoch: "e1", seq: 1, machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      entries: [{ id: "agy", label: "AGY", command: "agy", installed: true, models: [], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } }],
      projects: [{ projectId: "p1", machineId: "m1", name: "Proj", cwd: "/tmp/p1", archived: false, isSystem: false, createdAt: NOW, updatedAt: NOW }],
      threads: [], pendingApprovals: [], touchedFilesByThread: {}, schedules: [],
      bots: [{ botId: "b-arch", name: "已归档助手", mode: "persistent", recipeFile: "b.md", entryId: "agy", allowedCommands: [], maxNativeCompacts: 1, compactTriggerRatio: 0.8, postCompactRolloverRatio: 0.9, fallbackRolloverRatio: 0.9, nativeCompactCount: 0, status: "idle", archived: true, createdAt: NOW, updatedAt: NOW }],
    });
    wb.useWorkbench.setState({ nodes: { n1: { config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:9", isLocal: true, token: "t" }, status: "online", snapshot: snap } } });
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue({ range: "7d", totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0, turns: 0 }, byModel: [], byChannel: [], byProject: [], daily: [] } as never);
    vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({ machine: snap.machine, at: NOW, sources: [] } as never);
    vi.spyOn(wb, "loadGatewayRouting").mockResolvedValue({} as never);
    vi.spyOn(wb, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      getUnifiedConfig: vi.fn(async () => ({
        initialized: true, current: { currentRev: 1 }, domains: createDefaultUnifiedConfigDomains(),
        isPrimaryWriter: true, primaryWriterOnline: true, machineId: "m1",
      })),
      commitUnifiedConfig: vi.fn(async () => ({ current: { currentRev: 2 } })),
      getSettings: vi.fn(async () => ({ theme: "light", locale: "zh-CN" })),
      request: vi.fn(async () => ({ configured: false, enabled: false, events: {}, quietHours: { enabled: false, start: "23:00", end: "08:00" }, cooldownSec: 60 })),
      listMcpConnectionRecords: vi.fn(async () => []),
      getMcpHubUrl: vi.fn(async () => ({ url: "http://127.0.0.1:9/hub", running: false })),
      getWorkflows: vi.fn(async () => ({ docPath: "wf.md", items: [] })),
      listSkills: vi.fn(async () => ({ items: [{ name: "qa-skill", description: "测试", scope: "global", path: "[redacted-home]/.agents/skills/qa-skill/SKILL.md", machineId: "m1", machineName: "M1" }] })),
    } as never);

    // 1) UsageView 3 tabs + UsageGroupsTab
    const usageHost = await mountEl(h(UsageView, { initialTab: "groups" }));
    expect([...usageHost.querySelectorAll('[data-testid="page-sub-bar"] button')].map((b) => b.textContent?.trim()).slice(0, 3)).toEqual(["总览", "全部模型", "分组"]);
    expect(usageHost.textContent).toContain("模型与工具分组");

    // 2) SettingsView 5 sections & no 交互摩擦传感器
    const setHost = await mountEl(h(SettingsView, { machines: vi.fn() }));
    expect([...setHost.querySelectorAll('nav[aria-label="设置分类"] button')].map((b) => b.textContent?.trim())).toEqual(["通用与外观", "智能体与默认值", "通知与飞书", "快捷键与唤起", "诊断与高级"]);
    await act(async () => { ([...setHost.querySelectorAll('nav[aria-label="设置分类"] button')].find((b) => b.textContent?.includes("诊断与高级")) as HTMLButtonElement).click(); });
    expect(setHost.textContent).not.toContain("交互摩擦传感器");

    // 3) ArchivedView 助手 tab & restore
    const restoreBotSpy = vi.spyOn(wb, "updateBot").mockResolvedValue({} as never);
    const archHost = await mountEl(h(ArchivedView, { openThread: vi.fn() }));
    await act(async () => { ([...archHost.querySelectorAll('[data-testid="page-sub-bar"] button')].find((b) => b.textContent?.includes("助手")) as HTMLButtonElement).click(); });
    await act(async () => { (archHost.querySelector('[data-testid="restore-bot-b-arch"]') as HTMLButtonElement).click(); });
    expect(restoreBotSpy).toHaveBeenCalledWith("n1", "b-arch", { archived: false });

    // 4) CapabilitiesView Skill draft has no [redacted-home]
    const onPrepareDraft = vi.fn();
    const capHost = await mountEl(h(CapabilitiesView, { initialTab: { tab: "skills", seq: 1 }, onNewChat: vi.fn(), onPrepareDraft, openChat: vi.fn(), openMachines: vi.fn(), openTrash: vi.fn() }));
    const useSkillBtn = [...capHost.querySelectorAll("button")].find((b) => b.textContent?.includes("带入对话")) as HTMLButtonElement | undefined;
    if (useSkillBtn) {
      await act(async () => { useSkillBtn.click(); });
      expect(onPrepareDraft).toHaveBeenCalledWith("n1", expect.not.stringContaining("[redacted-home]"), undefined);
    }

    // 5) Desktop direct kb.put on 我是谁.md bypasses 428, whereas agent kb_write still triggers 428 gavel
    const kbRoot = makeTempDir("syn-v0319-gavel-");
    const mem = new MarkdownStore(kbRoot, kbRoot);
    fs.writeFileSync(path.join(kbRoot, "我是谁.md"), "# 原画像\n", "utf8");
    const deps = { ctx: { memory: mem }, db: {}, audit: { get: () => undefined }, getCallState: () => ({ auth: { caller: "desktop" }, headers: { "x-syn-desktop-ui": "1" } }) } as never;
    expect(await resolveRouterGavelDecision(deps, "kb.put", { relPath: "我是谁.md", content: "# 新画像\n" })).toBeUndefined();
    expect(await resolveRouterGavelDecision(deps, "kb_write", { relPath: "我是谁.md", content: "# 新画像\n" })).toMatchObject({ category: "identity_or_rules" });

    // 6) Queue delete string version key & fileLinks excludes 「」
    let qState = [{ requestId: "q1", text: "one", createdAt: NOW }];
    vi.spyOn(wb, "governanceClient").mockReturnValue({ getQueuedMessages: vi.fn(async () => qState), mutateQueue: vi.fn(async () => (qState = [])), cancelThread: vi.fn(async () => ({})) } as never);
    let queueHook!: ReturnType<typeof useThreadQueueSync>;
    const Probe = ({ count }: { count: number }) => { queueHook = useThreadQueueSync("n1", "t1", count); return null; };
    const qHost = document.body.appendChild(document.createElement("div"));
    const qRoot = createRoot(qHost);
    onTestFinished(async () => { await act(async () => qRoot.unmount()); qHost.remove(); });
    await act(async () => qRoot.render(h(Probe, { count: 1 })));
    await act(async () => { await queueHook.mutate({ op: "remove", requestId: "q1" }); });
    await act(async () => qRoot.render(h(Probe, { count: 0 })));
    expect(queueHook.queuedMessages).toEqual([]);
    const segs = extractPlainTextFileSegments("请查看「src/app.ts」文件");
    expect(segs.candidates).toContain("src/app.ts");
    expect(segs.candidates.some((c) => c.includes("「") || c.includes("」"))).toBe(false);
  });
});

describe("Syn v0.3.19 L4: Async Search, Upgrade Unlock, Archive Tool Stop, SharedFact Re-merge, Scheduler, Feishu, Undo, Gavel & WSL Probe", () => {
  it("verifies async search cancel/yield, Windows reconnect unlock, archive stops bound tool, sharedFact concurrent merge, scheduler projectId, Feishu quiet/cooldown/secret, undo, gavel prune & probeWslDriveRoots", async () => {
    const dir = makeTempDir("syn-v0319-l4-");

    // 1) Async file search yields event loop & supports AbortSignal cancellation
    const searchDir = path.join(dir, "proj-search");
    fs.mkdirSync(searchDir, { recursive: true });
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(searchDir, `file-${i}.ts`), `// ${i}\n`, "utf8");
    const ac = new AbortController();
    ac.abort();
    await expect(searchProjectFilesAsync(searchDir, "file", 10, dir, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    let yielded = false;
    const searchPromise = searchProjectFilesAsync(searchDir, "file-1", 10, dir, { batchEntries: 5 });
    setImmediate(() => { yielded = true; });
    const searchRes = await searchPromise;
    expect(yielded).toBe(true);
    expect(searchRes.matches.length).toBeGreaterThan(0);

    // 2) Windows interrupted upgrade reconnect_verify unlocks active job
    const jobDir = path.join(dir, "up");
    const receiptHash = createHash("sha256").update("rc-1").digest("hex");
    writeFleetJobStore(jobDir, {
      schemaVersion: 1, updatedAt: NOW, history: [],
      activeJob: {
        jobId: "job-win-1", planDigest: "a".repeat(64), targetVersion: "0.3.19", previousVersion: "0.3.18",
        status: "running", currentStage: "desktop", startedAt: NOW, updatedAt: NOW, desktopReceiptHash: receiptHash,
        stages: [{ stage: "prepare", status: "succeeded" }, { stage: "authorize", status: "succeeded" }, { stage: "backend", status: "succeeded" }, { stage: "desktop", status: "running" }, { stage: "verify", status: "pending" }],
        targets: [{ nodeId: "win-1", label: "Win", platform: "win32", strategy: "win-delta-handoff", status: "running", previousVersion: "0.3.18", activeVersion: null, rolledBack: false }],
      },
    });
    expect(recordDesktopReceipt(jobDir, { jobId: "job-win-1", receiptId: "rc-1", event: "reconnect_verify", updaterRunning: false, hasInstallRecord: false, clientVersion: "0.3.18" }, new Date(NOW))).toMatchObject({ ok: true, closed: true });
    expect(readFleetJobStore(jobDir).activeJob?.status).toBe("failed");

    // 3) Archive project stops bound tool but keeps global tool running
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const toolbox = new ToolboxManager(db, bus, dir, new ModuleRegistry(), true);
    onTestFinished(async () => toolbox.dispose());
    const proj = db.createProject("m1", "ArchProj", makeTempDir("syn-v0319-ap-"));
    const boundTool = toolbox.create({ name: "Bound", purpose: "p", kind: "daemon", command: "sleep 30", cwd: proj.cwd, projectId: proj.projectId });
    const globalTool = toolbox.create({ name: "Global", purpose: "g", kind: "daemon", command: "sleep 30", cwd: dir, projectId: null });
    toolbox.start(boundTool.toolId);
    toolbox.start(globalTool.toolId);
    await archiveProjectCascade({
      db,
      engine: { cancel: async () => {}, meta: { read: () => ({ threads: {}, projects: {}, archivedProjects: {} }), project: (p) => p, thread: (t) => t, setProject: () => {} } },
      bots: { list: () => [], get: () => { throw new Error("missing"); } }, toolbox, bus,
    }, proj.projectId);
    expect(toolbox.isRunning(boundTool.toolId)).toBe(false);
    expect(toolbox.isRunning(globalTool.toolId)).toBe(true);
    await toolbox.stop(globalTool.toolId);

    // 4) sharedFactSync concurrent modification re-merge + scheduler.runNow passes projectId
    const factDir = makeTempDir("syn-v0319-fact-");
    const baseDom = createDefaultUnifiedConfigDomains();
    commitUnifiedConfig(factDir, { machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true, input: { baseRev: 0, domains: { "runtime-and-automation": { ...baseDom["runtime-and-automation"], sharedFacts: [{ id: "f1", name: "算力", currentFact: "用 Tela", staleTerms: [], updatedAt: "2026-12-27", source: "本人" }] } }, summary: "fact" } });
    const pCwd = path.join(factDir, "p");
    const toolsDoc = path.join(pCwd, "docs", "harness", "TOOLS.md");
    fs.mkdirSync(path.dirname(toolsDoc), { recursive: true });
    fs.writeFileSync(toolsDoc, `<!-- syn-deps: f1 -->\n${SHARED_FACTS_BEGIN_MARKER}\n旧\n${SHARED_FACTS_END_MARKER}\n`, "utf8");
    const origWrite = fs.writeFileSync;
    let simulatedConcurrent = false;
    vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, opts) => {
      if (!simulatedConcurrent && String(target).startsWith(`${toolsDoc}.`)) {
        simulatedConcurrent = true;
        origWrite(toolsDoc, `<!-- syn-deps: f1 -->\n并发人工补充\n${SHARED_FACTS_BEGIN_MARKER}\n旧\n${SHARED_FACTS_END_MARKER}\n`, "utf8");
      }
      return origWrite(target as fs.PathOrFileDescriptor, data as string, opts as fs.WriteFileOptions);
    });
    expect(syncSharedFactsToProjects({ dataDir: factDir, projects: [{ projectId: "p1", name: "P", cwd: pCwd }], dryRun: false }).updatedProjects).toBe(1);
    expect(fs.readFileSync(toolsDoc, "utf8")).toContain("并发人工补充");
    expect(readCommittedUnifiedConfig(factDir).current?.currentRev).toBe(1);

    const pRun = db.createProject("m1", "SchedProj", makeTempDir("syn-v0319-sp-"));
    commitUnifiedConfig(dir, {
      machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
      input: {
        baseRev: 0,
        domains: { permissions: { ...baseDom.permissions, groups: [
          { id: "g-sched-deny", name: "Restrict", members: ["schedule"], resources: ["mcp:notion"], allowRead: true, allowWrite: false, allowAutomation: false },
          { id: "g-proj-allow", name: "ProjAllow", members: [`project:${pRun.projectId}`], resources: ["entry:agy"], allowRead: true, allowWrite: true, allowAutomation: true },
        ] } },
        summary: "allow agy for pRun",
      },
    });
    const sched = new Scheduler(db, bus, {
      dataDir: dir, machineId: "m1", timezone: "UTC", lookupEntry: () => ({ automationAllowed: true }),
      startScheduledThread: async (s) => db.createThread(s.projectId, s.entryId, s.name), isThreadActive: () => false, archiveThread: () => {}, notify: () => {},
    });
    onTestFinished(() => sched.dispose());
    const sRec = db.createSchedule({ name: "S", projectId: pRun.projectId, entryId: "agy", cron: "0 9 * * *", cronText: "每天", prompt: "hi", enabled: true, autoArchiveOnSuccess: true });
    await expect(sched.runNow(sRec.scheduleId)).resolves.toMatchObject({ projectId: pRun.projectId });

    // 5) Feishu quiet hours, high-priority error not swallowed by complete cooldown, and clearing signingSecret
    const feishuDir = makeTempDir("syn-v0319-feishu-");
    const outbox = new NotificationOutbox(feishuDir);
    const sentTexts: string[] = [];
    const feishu = new FeishuEvents(feishuDir, outbox, async (_u, init) => {
      sentTexts.push(JSON.parse(String(init?.body ?? "{}")).content?.text ?? "");
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }, () => new Date("2026-12-27T01:00:00"));
    feishu.update({ webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-echo", signingSecret: "sec-1", enabled: true, cooldownSec: 60, quietHours: { enabled: true, start: "23:00", end: "08:00" } });
    expect(isFeishuQuietHours(feishuDir, new Date("2026-12-27T01:00:00"))).toBe(true);
    expect(feishu.update({ signingSecret: "" }).hasSigningSecret).toBe(false);
    feishu.update({ quietHours: { enabled: false, start: "23:00", end: "08:00" } });
    outbox.append({ source: "feishu", level: "info", eventType: "complete", title: "完成", body: "done", threadId: "t-cool" });
    outbox.append({ source: "feishu", level: "error", eventType: "error", title: "报错", body: "boom", threadId: "t-cool" });
    await feishu.tick();
    expect(sentTexts.some((t) => t.includes("报错"))).toBe(true);

    // 6) Combined project settings + assistant undo without 409 & GavelGate ticket creation/prune
    const gGate = new GavelGate(dir, 1000, { expiredRetentionMs: 5000 });
    const tkt = gGate.requestTicket({ category: "destructive_delete", capabilityId: "x", caller: "desktop", summary: "s", args: { x: 1 } });
    expect(gGate.listTickets().some((t) => t.id === tkt.id)).toBe(true);
    const convUndoSpec: Record<string, unknown> = {};
    const metaState = { defaultPermissionMode: "ask", assistantDisabled: false };
    const ctxStub = {
      dir, db, bus, deleting: new Set(), bots: { list: () => [], create: () => ({ botId: "b-undo", name: "UndoBot", mode: "persistent", entryId: "agy" }), saveRecipe: () => {}, getRecipe: () => "" }, entry: () => { throw new Error("skip"); },
      engine: {
        meta: {
          read: () => ({ threads: {}, projects: {} }), safeSettings: () => ({ defaultPermissionMode: "ask" }),
          project: (p: { projectId: string; name: string }) => ({ ...p, ...metaState }),
          thread: (t: Record<string, unknown>) => ({ ...t, effectivePermissionMode: "ask" }),
          setProject: (_id: string, mode?: string) => { if (mode !== undefined) metaState.defaultPermissionMode = mode; },
          setProjectAssistantDisabled: (_id: string, dis?: boolean | null) => { if (dis !== undefined) metaState.assistantDisabled = Boolean(dis); },
        },
      },
      audit: { get: () => ({ undoSpec: convUndoSpec }), undo: (_id: string, opts: { custom: (s: Record<string, unknown>) => unknown }) => opts.custom(convUndoSpec) },
    } as never;
    const pUndo = db.createProject("m1", "UndoProj", makeTempDir("syn-v0319-up-"));
    await handleConversations(ctxStub, { section: "projects", id: pUndo.projectId, action: "", method: "PATCH", data: { defaultPermissionMode: "bypass", enableProjectAssistant: false }, setUndo: (s: unknown) => Object.assign(convUndoSpec, s as object) } as never);
    expect(await handleCustomAuditUndo(ctxStub, "aud-1")).toMatchObject({ matched: true });
    expect(metaState).toEqual({ defaultPermissionMode: "ask", assistantDisabled: false });

    // 7) L4-08: probeWslDriveRoots single-drive async probe + negative cache on missing drive without scanning /mnt
    const mntRoot = makeTempDir("syn-v0319-mnt-");
    fs.mkdirSync(path.join(mntRoot, "c", "Users", "alice", "Desktop"), { recursive: true });
    const cRoots = await probeWslDriveRoots("C", { mntRoot, forceRuntimeCheck: true, timeoutMs: 800 });
    expect(cRoots.some((r) => r.endsWith(path.join("Users", "alice", "Desktop")))).toBe(true);
    expect(await probeWslDriveRoots("Z", { mntRoot, forceRuntimeCheck: true, timeoutMs: 800 })).toEqual([]);
  });
});
