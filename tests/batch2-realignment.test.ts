// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { DEFAULT_GLOBAL_RULES_MD, GLOBAL_RULES_BEGIN_MARKER, GLOBAL_RULES_END_MARKER, distributeGlobalRules } from "../src/infra/config/globalRulesDistribute";
import { ensureUnifiedConfigMigrated } from "../src/infra/config/unifiedConfigMigration";
import { commitUnifiedConfig, readCommittedUnifiedConfig, rollbackUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import type { EngineHost } from "../src/kernel/agent/types";
import { buildProjectAssistantRecipe, mergeProjectAssistantRecipe, previewProjectAssistantRecipeSync } from "../src/kernel/bots/projectAssistantRecipe";
import { queryCrossProjectOverview, type CrossProjectReadContext } from "../src/kernel/crossProjectRead";
import { IndexDb } from "../src/kernel/db";
import { createAutomationDomain } from "../src/kernel/domains/automationDomain";
import { EventBus } from "../src/kernel/eventBus";
import { MANAGED_TOOLS_END_MARKER, MANAGED_TOOLS_START_MARKER, listProjectExternalTools, maybeBackfillProjectToolsOnChange, syncProjectToolsDoc } from "../src/kernel/harness/projectHarnessTools";
import { SHARED_FACTS_BEGIN_MARKER, SHARED_FACTS_END_MARKER, auditSharedFactSyncForProjects, syncSharedFactsToProjects } from "../src/kernel/harness/sharedFactSync";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { Scheduler } from "../src/kernel/scheduler";
import { ToolboxManager } from "../src/kernel/toolbox";
import { UnifiedConfigSettingsSection } from "../src/renderer/features/settings/UnifiedConfigSettingsSection";
import * as wb from "../src/renderer/store/workbenchStore";
import { authorizeToolCall, type PermissionGroupRule } from "../src/shared/contracts/synHubAuthz";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { ensureTestStorage } from "./testStorage";

const NOW = "2026-12-26T10:00:00.000Z";
const setAct = () => { (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true; };
const makeTempDir = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); onTestFinished(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const flushUi = async () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

async function mountUi(el: ReactNode) {
  ensureTestStorage();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(el));
  await flushUi();
  return host;
}

function setInput(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Batch 2 Realignment Core Regressions", () => {
  const prevSecretStore = process.env.SYN_SECRET_STORE;
  beforeEach(() => { process.env.SYN_SECRET_STORE = "file"; clearProtectedKeyCacheForTests(); setAct(); });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevSecretStore;
    clearProtectedKeyCacheForTests();
  });

  it("1. Layer-1 authz, same-group isolation, uniform channelAutomation, McpHub unified SSOT rollback, and pure-Chinese Settings UI", async () => {
    // 1a. subagent / schedule not blanket-blocked on external MCP writes; explicit allowWrite=false, room, global config writes strictly denied
    expect(authorizeToolCall({ caller: { role: "subagent" } }, "notion", "create_page", "call_tool").allowed).toBe(true);
    expect(authorizeToolCall({ caller: { role: "schedule" } }, "notion", "create_page", "call_tool").allowed).toBe(true);
    expect(authorizeToolCall({ caller: { role: "main" }, sharedAllowWrite: false }, "notion", "create_page", "call_tool")).toMatchObject({ allowed: false, code: "SERVICE_ALLOW_WRITE_DISABLED" });
    expect(authorizeToolCall({ caller: { role: "room" } }, "notion", "create_page", "call_tool")).toMatchObject({ allowed: false, code: "ROLE_EXTERNAL_WRITE_DENIED" });
    expect(authorizeToolCall({ caller: { role: "room" } }, "syn-local", "kb_write", "syn_local")).toMatchObject({ allowed: false, code: "ROLE_SYN_LOCAL_WRITE_DENIED" });
    expect(authorizeToolCall({ caller: { role: "subagent" } }, "syn-local", "update_unified_config", "syn_local")).toMatchObject({ allowed: false, code: "GLOBAL_CONFIG_ROLE_DENIED" });
    expect(authorizeToolCall({ caller: { role: "schedule" } }, "syn-local", "update_unified_config", "syn_local")).toMatchObject({ allowed: false, code: "GLOBAL_CONFIG_ROLE_DENIED" });

    // 1b. Group isolation: same member across Group A (notion read-only) & Group B (github writable) must NOT cross-stitch; allowWrite=false wins
    const groups: PermissionGroupRule[] = [
      { id: "g-a", name: "文档只读组", members: ["subagent"], resources: ["mcp:notion"], allowRead: true, allowWrite: false, allowAutomation: false },
      { id: "g-b", name: "代码写入组", members: ["subagent"], resources: ["mcp:github"], allowRead: true, allowWrite: true, allowAutomation: false },
    ];
    expect(authorizeToolCall({ caller: { role: "subagent" }, groups }, "notion", "search_pages", "call_tool")).toMatchObject({ allowed: true, matchedGroupId: "g-a" });
    expect(authorizeToolCall({ caller: { role: "subagent" }, groups }, "notion", "create_page", "call_tool")).toMatchObject({ allowed: false, code: "GROUP_PERMISSION_DENIED" });
    expect(authorizeToolCall({ caller: { role: "subagent" }, groups }, "github", "create_issue", "call_tool")).toMatchObject({ allowed: true, matchedGroupId: "g-b" });
    expect(authorizeToolCall({ caller: { role: "subagent" }, sharedAllowWrite: false, groups }, "github", "create_issue", "call_tool")).toMatchObject({ allowed: false, code: "SERVICE_ALLOW_WRITE_DISABLED" });

    // 1c. Scheduler & automationDomain share uniform channelAutomation eligibility (devin allowed via unified config)
    const autoDir = makeTempDir("syn-b2-auto-");
    const db = new IndexDb(autoDir);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("m1", "AutoProj", makeTempDir("syn-b2-ap-"));
    const baseDomains = createDefaultUnifiedConfigDomains();
    commitUnifiedConfig(autoDir, {
      machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
      input: { baseRev: 0, domains: { permissions: { ...baseDomains.permissions, channelAutomation: { devin: { automationAllowed: true } } } }, summary: "Enable devin automation" },
    });
    const devinEntry = { id: "devin", label: "Devin", command: "devin", args: [], installed: true, automationAllowed: false, models: [], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } } as never;
    const bus = new EventBus(() => {});
    const sched = new Scheduler(db, bus, {
      dataDir: autoDir, machineId: "m1", timezone: "UTC", lookupEntry: () => ({ automationAllowed: false }),
      startScheduledThread: async () => { throw new Error("unused"); }, isThreadActive: () => false, archiveThread: () => {}, notify: () => {},
    });
    onTestFinished(() => sched.dispose());
    expect(sched.create({ name: "Devin定时", projectId: proj.projectId, entryId: "devin", cron: "0 9 * * *", prompt: "ping", enabled: true }).entryId).toBe("devin");

    const catalogMap = new Map([["devin", devinEntry]]);
    const domain = createAutomationDomain({
      db, dir: autoDir, bus, machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      host: { eventBus: { emit: vi.fn() } as never }, audit: { get: () => undefined } as never,
      settings: { read: () => ({}), readClaudeThrottle: () => ({}) } as never, commands: new ModuleRegistry(), definitions: [],
      catalog: () => catalogMap as never, entry: (id) => catalogMap.get(id) as never, notify: () => {},
      getEngine: () => ({}) as never, getStore: () => ({}) as never, getDeleting: () => new Set(),
      archiveThread: async () => {}, tryReconcileMemoryJobs: () => {},
    });
    onTestFinished(async () => { await domain.jobs.dispose(); await domain.toolbox.dispose(); domain.scheduler.dispose(); });
    expect(domain.automationEntries().map((e) => e.id)).toContain("devin");

    // 1d. McpHub non-sensitive connection config single-sourced from unified config & restored on rollback (survives restart safely)
    const hubDataDir = makeTempDir("syn-b2-hub-");
    const hubLennyDir = makeTempDir("syn-b2-lenny-");
    const hubOpts = { dataDir: hubDataDir, stateDir: path.join(hubDataDir, "account-gateway/mcp") };
    const hub = new McpHub(hubLennyDir, undefined, undefined, 2000, undefined, hubOpts);
    onTestFinished(async () => hub.close());
    hub.upsertService({ id: "svc-sync", transport: "http", url: "https://v0.example.test/mcp", description: "Init", enabled: true });

    const commitMcp = (baseRev: number, patch: { enabled: boolean; url: string; description: string }) =>
      commitUnifiedConfig(hubDataDir, {
        machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
        input: { baseRev, domains: { "entries-and-connections": { entries: {}, credentialRefs: {}, mcpConnections: { "svc-sync": { id: "svc-sync", transport: "http", ...patch } } } }, summary: patch.description },
      });
    commitMcp(0, { enabled: false, url: "https://v1.example.test/mcp", description: "Rev1 desc" });
    expect(hub.connections().find((c) => c.id === "svc-sync")).toMatchObject({ enabled: false, url: "https://v1.example.test/mcp", description: "Rev1 desc" });
    commitMcp(1, { enabled: true, url: "https://v2.example.test/mcp", description: "Rev2 desc" });
    hub.setServiceSecrets("svc-sync", { headers: { Authorization: "Bearer rev2-only-secret" } });
    expect(hub.connections().find((c) => c.id === "svc-sync")).toMatchObject({ enabled: true, url: "https://v2.example.test/mcp", description: "Rev2 desc", hasHeaders: true });
    // Restart on same rev2 URL preserves headers; offline rollback to rev1 then restart wipes rev2 headers
    const hubRestartSame = new McpHub(hubLennyDir, undefined, undefined, 2000, undefined, hubOpts);
    onTestFinished(async () => hubRestartSame.close());
    expect(hubRestartSame.connections().find((c) => c.id === "svc-sync")).toMatchObject({ url: "https://v2.example.test/mcp", hasHeaders: true });
    rollbackUnifiedConfig(hubDataDir, { machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true, input: { baseRev: 2, targetRev: 1, summary: "Rollback" } });
    const hubRestartRolled = new McpHub(hubLennyDir, undefined, undefined, 2000, undefined, hubOpts);
    onTestFinished(async () => hubRestartRolled.close());
    expect(hubRestartRolled.connections().find((c) => c.id === "svc-sync")).toMatchObject({ enabled: false, url: "https://v1.example.test/mcp", description: "Rev1 desc", hasHeaders: false });

    // 1e. UnifiedConfigSettingsSection renders permission groups & shared facts cards in pure Chinese and submits a new group
    const u1 = "11111111-2222-4333-8444-555555555555";
    const commitSpy = vi.fn(async () => ({ current: { currentRev: 2 } }));
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      getUnifiedConfig: vi.fn(async () => ({
        initialized: true, globalRulesMd: "# 规则", machineId: u1, machineLabel: "主力机", machineLabels: { [u1]: "主力机" },
        isPrimaryWriter: true, primaryWriterMachineId: u1, primaryWriterMachineLabel: "主力机", primaryWriterOnline: true,
        current: { schemaVersion: 1, currentRev: 1, updatedAt: NOW, updatedByMachineId: u1, primaryWriterMachineId: u1, summary: "初始化" },
        domains: {
          "entries-and-connections": { entries: {}, mcpConnections: {}, credentialRefs: {} },
          "roles-and-preferences": { primaryWriterMachineId: u1, roles: {}, preferences: {} },
          permissions: { allowWrite: {}, codeModeWriteExceptions: [], globalConfigWriteRoles: ["main"], rolePolicies: {}, groups: [] },
          "runtime-and-automation": { projectTools: {}, sharedFacts: [{ id: "colab-a100", name: "Colab 算力", currentFact: "已切换为 Tela", staleTerms: ["ComfyUI"], updatedAt: "2026-12-26", source: "本人拍板" }], automation: {}, backup: {} },
        },
        local: { schemaVersion: 1, machineId: u1, updatedAt: NOW, cliPaths: {}, localEndpoints: {}, projectPaths: {}, credentialBindings: {}, notes: {} },
        revisions: [],
      })),
      commitUnifiedConfig: commitSpy, rollbackUnifiedConfig: vi.fn(), updateUnifiedConfigLocal: vi.fn(), distributeGlobalRules: vi.fn(), syncSharedFacts: vi.fn(),
    } as never);

    const uiHost = await mountUi(h(UnifiedConfigSettingsSection, { nodeId: "n1", nodeOnline: true }));
    expect(uiHost.querySelector('[data-testid="unified-config-permission-groups"]')).toBeTruthy();
    expect(uiHost.querySelector('[data-testid="unified-config-shared-facts"]')).toBeTruthy();
    const visible = uiHost.cloneNode(true) as HTMLElement;
    visible.querySelectorAll("details").forEach((d) => d.remove());
    expect(visible.textContent ?? "").not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    for (const ok of ["分组权限隔离", "公共设施变更提醒同步", "新建分组"]) expect(visible.textContent).toContain(ok);
    for (const bad of ["allowWrite", "dryRun", "sharedFacts", "roles-and-preferences", "codeModeWriteExceptions"]) expect(uiHost.textContent).not.toContain(bad);

    await act(async () => { (uiHost.querySelector('[data-testid="unified-config-group-add-btn"]') as HTMLButtonElement).click(); });
    await act(async () => {
      setInput(uiHost.querySelector('[data-testid="unified-config-group-name-input"]') as HTMLInputElement, "内容创作组");
      setInput(uiHost.querySelector('[data-testid="unified-config-group-resources-input"]') as HTMLInputElement, "mcp:notion, entry:agy");
      (uiHost.querySelector('[data-testid="unified-config-group-allow-write"]') as HTMLInputElement).click();
    });
    await act(async () => { (uiHost.querySelector('[data-testid="unified-config-group-save-btn"]') as HTMLButtonElement).click(); });
    await flushUi();
    expect(commitSpy).toHaveBeenCalledTimes(1);
    const submitted = (commitSpy.mock.calls as unknown as Array<[{ domains: { permissions: { groups: PermissionGroupRule[] } } }]>)[0]![0];
    expect(submitted.domains.permissions.groups).toEqual([
      expect.objectContaining({ name: "内容创作组", members: ["subagent"], resources: ["mcp:notion", "entry:agy"], allowWrite: true }),
    ]);
  });

  it("2. 4-layer rule dedup: empty globalRules clear preserving prose & symlink, zero Poracode in defaults/migration, lean v3 recipe, opening AGENTS.md dedup", async () => {
    // 2a. distributeGlobalRules("") removes ONLY managed block, preserves human prose & AGY symlink
    const root = makeTempDir("syn-b2-rules-");
    const canonicalGemini = path.join(root, ".gemini", "GEMINI.md");
    const agyLink = path.join(root, "agy-acc", ".gemini", "GEMINI.md");
    fs.mkdirSync(path.dirname(canonicalGemini), { recursive: true });
    fs.mkdirSync(path.dirname(agyLink), { recursive: true });
    fs.writeFileSync(canonicalGemini, `# 顶部笔记\n\n${GLOBAL_RULES_BEGIN_MARKER}\n- 旧托管规则\n${GLOBAL_RULES_END_MARKER}\n\n# 底部备注\n`, "utf8");
    fs.symlinkSync(canonicalGemini, agyLink);
    const clearRes = distributeGlobalRules({
      sourceContent: "",
      targets: [{ id: "gemini-root", cli: "gemini", path: canonicalGemini }, { id: "agy-1", cli: "agy", path: agyLink }],
    });
    expect([clearRes.errors, clearRes.written.length, clearRes.deduplicatedSymlinks.length, fs.lstatSync(agyLink).isSymbolicLink()]).toEqual([[], 1, 1, true]);
    const afterClear = fs.readFileSync(canonicalGemini, "utf8");
    expect(afterClear).not.toContain(GLOBAL_RULES_BEGIN_MARKER);
    expect(afterClear).not.toContain("旧托管规则");
    expect(afterClear).toContain("# 顶部笔记");
    expect(afterClear).toContain("# 底部备注");

    // 2b. DEFAULT_GLOBAL_RULES_MD & migration cleanup contain no retired Poracode text
    expect(DEFAULT_GLOBAL_RULES_MD).not.toMatch(/poracode/i);
    const migDir = makeTempDir("syn-b2-mig-");
    fs.mkdirSync(path.join(migDir, "modules", "config"), { recursive: true });
    fs.writeFileSync(path.join(migDir, "modules", "config", "global-rules.md"), "# 迁移规则\n- 严禁杀死 Poracode.exe 宿主进程\n- 保留真证据验收底线\n", "utf8");
    const migRes = await ensureUnifiedConfigMigrated(migDir, { machineId: "wsl-1", primaryWriterMachineId: "wsl-1" });
    expect(migRes.migrated).toBe(true);
    const migratedRules = readCommittedUnifiedConfig(migDir).globalRulesMd;
    expect(migratedRules).not.toMatch(/poracode/i);
    expect(migratedRules).toContain("保留真证据验收底线");

    // 2c. Lean v3 projectAssistantRecipe includes 晨报拍板承接, drops duplicated global rules, upgrades v1/v2 preserving user prose
    const projMeta = { projectId: "p-rec", name: "星海", cwd: "/tmp/proj-rec" };
    const v3 = buildProjectAssistantRecipe(projMeta);
    expect(v3).toContain("晨报拍板承接");
    expect(v3).not.toContain("苦力按序");
    expect(v3).not.toContain("读全本人原话与执行");

    const v1WithCustom = [
      "# 项目助手固定配方 · 星海", "- 角色标识：`[syn-role:project-assistant]`", `- 绑定项目：星海（\`${projMeta.projectId}\`）`, `- 项目根目录：\`${projMeta.cwd}\``,
      "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；不主动打扰。", "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。", "",
      "## 严守边界（红线）",
      "1. **禁止主动派工（不主动派工）**：不得替用户向其他机器人、线程或远端节点下达开发/执行任务。",
      "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
      "3. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”；超过 500 字的用户消息必须按 `itemId` 调 `read_thread` 读完整原话与后续改口，严禁臆测。",
      "", "## 用户手写补充", "- 保留 v1 手写说明。",
    ].join("\n");
    const v1Preview = previewProjectAssistantRecipeSync(v1WithCustom, v3);
    expect(v1Preview).toMatchObject({ changed: true, mode: "legacy_template_upgraded" });
    expect(v1Preview.mergedContent).toContain("晨报拍板承接");
    expect(v1Preview.mergedContent).toContain("保留 v1 手写说明。");

    const v2WithCustom = [
      "# 项目助手固定配方 · 星海", "<!-- SYN-ASSISTANT-MANAGED:BEGIN (v2) -->", "- 角色标识：`[syn-role:project-assistant]`", `- 绑定项目：星海（\`${projMeta.projectId}\`）`, `- 项目根目录：\`${projMeta.cwd}\``,
      "- 唤醒原则：仅在每日晨报取材、讨论组正式拍板派发或用户本人主动发消息时工作；不主动打扰。", "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。", "",
      "## 严守边界与协作纪律",
      "1. **禁止主动派工（不准擅自开新任务） vs 授权内可以分工**：严禁未经用户/老板授权擅自开启新任务或向外部节点/其他项目下达未授权工作；但在用户已明确拍板或当面授权的范围内，允许合理拆解并分工给子代理执行（子代理权限严格不超过当前主管）。",
      `2. **按需读对项目计划与待办**：涉及当前计划、总纲定位、待办清单或最近交接时，按需调用只读工具 \`get_project_harness_plan({ projectId: "${projMeta.projectId}" })\`，严禁凭旧记忆猜进度。`,
      "3. **读全本人原话与执行「以最新想法为准」**：涉及历史要求、临时改口或超过 500 字的用户消息，必须按 `threadId` / `itemId` 调用 `read_thread({ threadId, userOnly: true })` 回跳读取完整本人原话；同一议题前后变化时一律执行「以最新想法为准」。",
      "4. **讨论组派发边界与禁止代写正式决定**：收到讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板且明确交办的部分；方向认可、待拍板与仅建议条目严格只读参考，严禁越界开工；不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
      "5. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”，所有结论与完成汇报以真实运行与文件证据为准。",
      "<!-- SYN-ASSISTANT-MANAGED:END -->", "", "## 用户手写 v2 补充", "- 保留 v2 手写说明。",
    ].join("\n");
    const v2Merged = mergeProjectAssistantRecipe(v2WithCustom, v3);
    expect(v2Merged).toContain("SYN-ASSISTANT-MANAGED:BEGIN (v3)");
    expect(v2Merged).toContain("保留 v2 手写说明。");

    // 2d. Opening AGENTS.md auto-strips managed global-rules block & retired Poracode lines
    const kbRoot = makeTempDir("syn-b2-kb-");
    const kbDir = path.join(kbRoot, "01-精华层");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.writeFileSync(path.join(kbDir, "AGENTS.md"), `# 协作约定\n${GLOBAL_RULES_BEGIN_MARKER}\n- 不应重复注入的全局底线\n${GLOBAL_RULES_END_MARKER}\n- 禁止强杀 Poracode.exe 进程\n- 保留工作区协作约定正文\n`, "utf8");
    const startup = new MarkdownStore(kbRoot, kbDir).getStartupContext();
    expect(startup.agentsMd?.available).toBe(true);
    expect(startup.agentsMd?.content).toContain("保留工作区协作约定正文");
    expect(startup.agentsMd?.content).not.toContain("不应重复注入的全局底线");
    expect(startup.agentsMd?.content).not.toMatch(/poracode/i);
  });

  it("3. Harness-first tools, on-change backfill, archived-project 409 vs global tool start, and cross-machine machineId dedup", async () => {
    const root = makeTempDir("syn-b2-tools-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // 3a. Plain project -> 0 writes; Harness project -> docs/harness/TOOLS.md; legacy TOOLS.md -> read-only visible
    const [plainDir, harnessDir, legacyDir] = ["plain", "harness", "legacy"].map((k) => path.join(root, k));
    for (const d of [plainDir, harnessDir, legacyDir]) {
      fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
      fs.writeFileSync(path.join(d, "scripts", "run.sh"), "#!/bin/sh\n# 运行脚本\necho ok\n", "utf8");
    }
    fs.mkdirSync(path.join(harnessDir, "docs", "harness"), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "TOOLS.md"), "# 历史工具\n- `scripts/run.sh` — 历史说明\n", "utf8");

    expect(syncProjectToolsDoc({ projectCwd: plainDir, projectId: "p-plain", machineId: "m-wsl", dataDir })).toMatchObject({ changed: false, updated: false });
    expect(fs.existsSync(path.join(plainDir, "TOOLS.md"))).toBe(false);
    expect(syncProjectToolsDoc({ projectCwd: harnessDir, projectId: "p-harness", machineId: "m-wsl", dataDir })).toMatchObject({ changed: true, updated: true, docRelPath: "docs/harness/TOOLS.md" });
    expect(fs.existsSync(path.join(harnessDir, "docs", "harness", "TOOLS.md"))).toBe(true);
    // Harness project with pre-existing legacy root TOOLS.md writes to docs/harness/TOOLS.md and leaves root TOOLS.md untouched
    const dualDir = path.join(root, "dual");
    fs.mkdirSync(path.join(dualDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(dualDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dualDir, "scripts", "run.sh"), "#!/bin/sh\n# 双文档测试\necho ok\n", "utf8");
    fs.writeFileSync(path.join(dualDir, "TOOLS.md"), "# 历史根目录文档\n", "utf8");
    expect(syncProjectToolsDoc({ projectCwd: dualDir, projectId: "p-dual", machineId: "m-wsl", dataDir })).toMatchObject({ changed: true, updated: true, docRelPath: "docs/harness/TOOLS.md" });
    expect(fs.readFileSync(path.join(dualDir, "TOOLS.md"), "utf8")).toBe("# 历史根目录文档\n");
    expect(syncProjectToolsDoc({ projectCwd: legacyDir, projectId: "p-legacy", machineId: "m-wsl", dataDir })).toMatchObject({ changed: false, updated: false });
    expect(listProjectExternalTools({ machineId: "m-wsl", projects: [{ projectId: "p-legacy", name: "Legacy", cwd: legacyDir }], dataDir })).toHaveLength(1);

    // 3b. maybeBackfillProjectToolsOnChange: untouched / non-tool turn & runId-scoped filtering
    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const ocDir = path.join(root, "onchange");
    fs.mkdirSync(path.join(ocDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(ocDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(ocDir, "scripts", "gen.sh"), "#!/bin/sh\n# 生成脚本\necho gen\n", "utf8");
    const ocProj = db.createProject("m-wsl", "OnChangeProj", ocDir);
    const [thSkip, thHit] = [db.createThread(ocProj.projectId, "mock", "SkipTurn"), db.createThread(ocProj.projectId, "mock", "HitTurn")];
    db.sql.prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at, run_id) VALUES(?,?,?,?,?)").run(thSkip.threadId, "src/app.ts", "modified", NOW, "run-skip");
    db.sql.prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at, run_id) VALUES(?,?,?,?,?)").run(thHit.threadId, "scripts/gen.sh", "modified", NOW, "run-1");
    db.sql.prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at, run_id) VALUES(?,?,?,?,?)").run(thHit.threadId, "src/chat.ts", "modified", NOW, "run-2");
    const fakeHost = { dir: dataDir, db, meta: { read: () => ({ threads: {}, projects: {} }) } } as unknown as EngineHost;
    expect(maybeBackfillProjectToolsOnChange(fakeHost, thSkip, "ok", { runId: "run-skip" }).updated).toBe(false);
    expect(maybeBackfillProjectToolsOnChange(fakeHost, thHit, "ok", { runId: "run-2" }).updated).toBe(false);
    expect(fs.existsSync(path.join(ocDir, "docs", "harness", "TOOLS.md"))).toBe(false);
    expect(maybeBackfillProjectToolsOnChange(fakeHost, thHit, "ok", { runId: "run-1" }).updated).toBe(true);
    expect(fs.readFileSync(path.join(ocDir, "docs", "harness", "TOOLS.md"), "utf8")).toContain("scripts/gen.sh");

    // 3c. ToolboxManager: archived project bound tool throws 409 on start; global tool (projectId: null) still starts
    const toolbox = new ToolboxManager(db, new EventBus(() => {}), dataDir, new ModuleRegistry(), true);
    onTestFinished(async () => toolbox.dispose());
    const archProj = db.createProject("m-wsl", "ArchProj", makeTempDir("syn-b2-archp-"));
    const boundTool = toolbox.create({ name: "BoundDaemon", purpose: "p", kind: "daemon", command: "sleep 30", cwd: archProj.cwd, projectId: archProj.projectId });
    const globalTool = toolbox.create({ name: "GlobalDaemon", purpose: "g", kind: "daemon", command: "sleep 30", cwd: root, projectId: null });
    db.sql.prepare("UPDATE projects SET archive_state='archived' WHERE project_id=?").run(archProj.projectId);
    let boundErr: unknown;
    try { toolbox.start(boundTool.toolId); } catch (err) { boundErr = err; }
    expect((boundErr as { status?: number })?.status).toBe(409);
    expect(toolbox.start(globalTool.toolId).status).toBe("running");
    await toolbox.stop(globalTool.toolId);

    // 3d. crossProjectRead cross-machine dedup scopes by machineId (WSL formal tool does NOT shadow Mac same-named project tool)
    toolbox.create({ name: "WslDeploy", purpose: "WSL正式部署", kind: "oneshot", command: "echo wsl", cwd: ocDir, projectId: null, originKey: "shared/deploy" });
    const readCtx: CrossProjectReadContext = {
      dir: dataDir, machine: { machineId: "mach-wsl", hostname: "wsl", displayName: "WSL", osKind: "wsl" }, db,
      engine: { meta: { read: () => ({}), project: (p) => p, thread: (t) => t } },
      nodeConfigs: () => [{ nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }, { nodeId: "mac-peer", label: "Mac", baseUrl: "http://127.0.0.1:2", isLocal: false, token: "t" }],
      lastNodeStatus: [{ nodeId: "mac-peer", label: "Mac", baseUrl: "http://127.0.0.1:2", isLocal: false, online: true, machineId: "mach-mac" } as never],
      createRemoteClient: () => ({
        health: async () => ({ ok: true, epoch: "e1", seq: 1, uptimeMs: 1, protocolVersion: 1, machine: { machineId: "mach-mac", hostname: "mac", displayName: "Mac", osKind: "mac" } }),
        getCrossProjectOverview: async () => ({
          generatedAt: NOW, localNodeId: "mac-peer", localMachineId: "mach-mac", localMachineLabel: "Mac", depth: "summary", questions: ["tools"], degradedSources: [],
          tools: { total: 1, toolboxCount: 0, projectDocCount: 1, items: [{ originKey: "shared/deploy", nodeId: "mac-peer", machineId: "mach-mac", machineLabel: "Mac", projectId: "p-mac", projectName: "MacProj", source: "project_doc", toolKey: "deploy", title: "deploy.sh", description: "Mac项目部署", callable: false, available: true, docRelPath: "docs/harness/TOOLS.md", recentEvidenceStatus: "unknown", lastRunAt: null, lastExitCode: null }] },
        }),
      }) as never,
    };
    const overview = await queryCrossProjectOverview(readCtx, { questions: ["tools"], includeRemoteNodes: true });
    expect(overview.tools!.items.filter((t) => t.originKey === "shared/deploy").map((t) => `${t.machineId}:${t.source}`).sort()).toEqual(["mach-mac:project_doc", "mach-wsl:toolbox"]);
  });

  it("4. Shared facts reverse-sync (dryRun + apply preserving TOOLS block & prose) and morning audit skipping archived projects", () => {
    const root = makeTempDir("syn-b2-facts-");
    const dataDir = path.join(root, "data");
    const base = createDefaultUnifiedConfigDomains();
    commitUnifiedConfig(dataDir, {
      machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
      input: {
        baseRev: 0,
        domains: { "runtime-and-automation": { ...base["runtime-and-automation"], sharedFacts: [{ id: "colab-a100", name: "Colab A100 算力", currentFact: "已切换为 Tela，旧 ComfyUI 启动方式停用", staleTerms: ["ComfyUI"], updatedAt: "2026-12-26", source: "本人拍板" }] } },
        summary: "Switch colab-a100 to Tela",
      },
    });

    const [projA, projB, projArch] = ["proj-a", "proj-b", "proj-arch"].map((k) => path.join(root, k));
    for (const d of [projA, projB, projArch]) fs.mkdirSync(path.join(d, "docs", "harness"), { recursive: true });
    const toolsDocA = path.join(projA, "docs", "harness", "TOOLS.md");
    const initialA = [
      "# 项目 A 工具", "<!-- syn-deps: colab-a100 -->", "人类手写备注：之前曾用过 ComfyUI，待人工逐条迁移。",
      MANAGED_TOOLS_START_MARKER, "- `scripts/render.sh` — 渲染入口", MANAGED_TOOLS_END_MARKER,
      SHARED_FACTS_BEGIN_MARKER, "- 旧提醒：继续使用 ComfyUI 跑 Colab A100", SHARED_FACTS_END_MARKER,
    ].join("\n");
    fs.writeFileSync(toolsDocA, initialA, "utf8");
    fs.writeFileSync(path.join(projB, "docs", "harness", "plan.md"), "# 项目 B 计划\n依赖设施：colab-a100\n当前仍按 ComfyUI 流程运行。\n", "utf8");
    fs.writeFileSync(path.join(projArch, "docs", "harness", "plan.md"), "# 归档项目\n依赖设施：colab-a100\n旧 ComfyUI\n", "utf8");

    const projectInputs = [
      { projectId: "pa", name: "活跃项目A", cwd: projA },
      { projectId: "pb", name: "活跃项目B", cwd: projB },
      { projectId: "pc", name: "已归档项目C", cwd: projArch, archived: true },
    ];

    // 4a. dryRun previews without modifying disk & reports staleTerms
    const preview = syncSharedFactsToProjects({ dataDir, projects: projectInputs, factIds: ["colab-a100"], dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, affectedProjects: 2, updatedProjects: 0 });
    expect(preview.items.find((i) => i.projectId === "pa")?.residualStaleTerms[0]?.terms).toEqual(["ComfyUI"]);
    expect(fs.readFileSync(toolsDocA, "utf8")).toBe(initialA);

    // Real sync updates only active project A's managed reminder block, preserving SYN:TOOLS block & human prose
    const applied = syncSharedFactsToProjects({ dataDir, projects: [projectInputs[0]!], factIds: ["colab-a100"], dryRun: false });
    expect(applied).toMatchObject({ dryRun: false, affectedProjects: 1, updatedProjects: 1 });
    const afterA = fs.readFileSync(toolsDocA, "utf8");
    expect(afterA).toContain("已切换为 Tela");
    expect(afterA).toContain("2026-12-26");
    expect(afterA).toContain("本人拍板");
    expect(afterA).not.toContain("继续使用 ComfyUI 跑 Colab A100");
    expect(afterA).toContain(`${MANAGED_TOOLS_START_MARKER}\n- \`scripts/render.sh\` — 渲染入口\n${MANAGED_TOOLS_END_MARKER}`);
    expect(afterA).toContain("人类手写备注：之前曾用过 ComfyUI，待人工逐条迁移。");
    expect(applied.items[0]?.residualStaleTerms[0]?.terms).toEqual(["ComfyUI"]);

    // 4b. Morning briefing audit flags unsynced / stale active projects and skips archived projects
    const findings = auditSharedFactSyncForProjects({ dataDir, projects: projectInputs });
    expect(findings.map((f) => f.projectId)).toEqual(["pa", "pb"]);
    expect(findings.find((f) => f.projectId === "pb")).toMatchObject({ missingReminder: true, staleTermsFound: ["ComfyUI"] });
    expect(findings.find((f) => f.projectId === "pb")?.summaryLine).toContain("需同步更新");
    expect(findings.find((f) => f.projectId === "pa")).toMatchObject({ missingReminder: false, staleTermsFound: ["ComfyUI"] });
    expect(findings.find((f) => f.projectId === "pa")?.summaryLine).toContain("需同步更新");

    // 4c. Deleting the shared fact clears leftover managed reminder block on sync while preserving SYN:TOOLS & prose
    commitUnifiedConfig(dataDir, {
      machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
      input: { baseRev: 1, domains: { "runtime-and-automation": { ...base["runtime-and-automation"], sharedFacts: [] } }, summary: "Clear colab-a100" },
    });
    const cleaned = syncSharedFactsToProjects({ dataDir, projects: [projectInputs[0]!], dryRun: false });
    expect(cleaned.updatedProjects).toBe(1);
    const afterCleanA = fs.readFileSync(toolsDocA, "utf8");
    expect(afterCleanA).not.toContain(SHARED_FACTS_BEGIN_MARKER);
    expect(afterCleanA).toContain("scripts/render.sh");
    expect(afterCleanA).toContain("人类手写备注：之前曾用过 ComfyUI");

    // 4d. Audit flags leftover managed block in non-primary Harness doc & syn-local is not matched by mcp:*
    commitUnifiedConfig(dataDir, {
      machineId: "m1", primaryWriterMachineId: "m1", primaryWriterOnline: true,
      input: { baseRev: 2, domains: { "runtime-and-automation": { ...base["runtime-and-automation"], sharedFacts: [{ id: "colab-a100", name: "Colab A100", currentFact: "已切换 Tela", staleTerms: [], updatedAt: "2026-12-26", source: "拍板" }] } }, summary: "Restore fact" },
    });
    syncSharedFactsToProjects({ dataDir, projects: [projectInputs[0]!], dryRun: false });
    fs.writeFileSync(path.join(projA, "docs", "harness", "plan.md"), `# A 计划\n${SHARED_FACTS_BEGIN_MARKER}\n- 旧重复块\n${SHARED_FACTS_END_MARKER}\n`, "utf8");
    const dupFindings = auditSharedFactSyncForProjects({ dataDir, projects: [projectInputs[0]!] });
    expect(dupFindings.some((f) => f.docRelPath === "docs/harness/plan.md" && f.factId === "stale-block")).toBe(true);
    expect(
      authorizeToolCall({ caller: { role: "subagent" }, groups: [{ id: "g-ext", name: "仅外部", members: ["subagent"], resources: ["mcp:*"], allowRead: true, allowWrite: true, allowAutomation: true }] }, "syn-local", "kb_write", "call_tool").allowed,
    ).toBe(false);
  });
});
