import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { AccountVault } from "../src/account-gateway/accountVault";
import { startGateway } from "../src/account-gateway/server";
import { updateSelector } from "../src/infra/gateway/selector";
import type { Entry } from "../src/kernel/acpEntries";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { EventBus } from "../src/kernel/eventBus";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import { mutateProjectFile } from "../src/kernel/projectFileOps";
import { QuotaAccount } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1 Astra review Batch 1 fixes", () => {
  it("P1-01: preserves leading/trailing whitespace in filenames when renaming, trashing, and permanently deleting", async () => {
    const baseDir = makeTmpDir("syn-p1-01-");
    const projectDir = path.join(baseDir, "proj");
    const xdgDataHome = path.join(baseDir, "xdg");
    fs.mkdirSync(projectDir, { recursive: true });

    const plainPath = path.join(projectDir, "report.md");
    const leadingPath = path.join(projectDir, " report.md");
    const trailingPath = path.join(projectDir, "trailing.md ");
    fs.writeFileSync(plainPath, "plain-report");
    fs.writeFileSync(leadingPath, "leading-space-report");
    fs.writeFileSync(trailingPath, "trailing-space-report");

    // Rename " report.md" -> " renamed.md" (must not touch "report.md")
    const renamed = await mutateProjectFile(projectDir, {
      op: "rename",
      relPath: " report.md",
      newName: " renamed.md",
    });
    expect(renamed).toMatchObject({ ok: true, op: "rename", relPath: " renamed.md" });
    expect(fs.readFileSync(plainPath, "utf8")).toBe("plain-report");
    expect(fs.existsSync(leadingPath)).toBe(false);
    expect(fs.readFileSync(path.join(projectDir, " renamed.md"), "utf8")).toBe("leading-space-report");

    // Trash " renamed.md" via XDG Trash (must not touch "report.md")
    const trashed = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: " renamed.md" },
      {
        platform: "linux",
        isWsl: false,
        xdgDataHome,
        now: () => new Date(2026, 11, 14, 10, 0, 0),
        execFileFn: async () => {
          throw Object.assign(new Error("no gio"), { code: "ENOENT" });
        },
      },
    );
    expect(trashed).toEqual({
      ok: true,
      op: "trash",
      relPath: " renamed.md",
      trashedVia: "os_trash",
    });
    expect(fs.existsSync(path.join(projectDir, " renamed.md"))).toBe(false);
    expect(fs.readFileSync(path.join(xdgDataHome, "Trash/files/ renamed.md"), "utf8")).toBe("leading-space-report");
    expect(fs.readFileSync(plainPath, "utf8")).toBe("plain-report");

    // Permanently delete "trailing.md " (must not touch "report.md")
    const xdgFile = path.join(baseDir, "xdg-not-a-dir");
    fs.writeFileSync(xdgFile, "not-a-dir");
    const perm = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: "trailing.md ", allowPermanent: true },
      {
        platform: "linux",
        isWsl: false,
        xdgDataHome: xdgFile,
        execFileFn: async () => {
          throw Object.assign(new Error("no gio"), { code: "ENOENT" });
        },
      },
    );
    expect(perm).toEqual({
      ok: true,
      op: "trash",
      relPath: "trailing.md ",
      trashedVia: "permanent",
    });
    expect(fs.existsSync(trailingPath)).toBe(false);
    expect(fs.readFileSync(plainPath, "utf8")).toBe("plain-report");

    // Reject whitespace-only names on all platforms, and trailing space only on win32
    await expect(
      mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "", name: "   " }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "", name: "win-trailing " }, { platform: "win32" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("P1-02: keeps poolRemoved accounts visible in real /api/quotas without distorting pool averages and allows manual thread switch", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTmpDir("syn-p1-02-");
    const dataDir = path.join(root, "gw-data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ gatewayBackend: "own" }));
    fs.writeFileSync(
      path.join(configHome, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "antigravity", routing: "order" },
          { id: "codex", routing: "order" },
        ],
        groups: [],
      }),
    );

    const vault = new AccountVault({ dataDir, stateDir });
    vault.upsert({ provider: "codex", accountId: "pool-a@example.test", alias: "Pool A" }, { access: "tok-a", expires: Date.now() + 600_000 });
    vault.upsert({ provider: "codex", accountId: "pool-b@example.test", alias: "Pool B" }, { access: "tok-b", expires: Date.now() + 600_000 });
    vault.close();

    const engine = new AccountsEngine({ dataDir, stateDir, configHome, lennyHome });
    engine.quotaCache.update([
      {
        provider: "codex",
        accountId: "pool-a@example.test",
        readAt: new Date().toISOString(),
        windows: [{ name: "5 hours", remainingPct: 80 }],
      },
      {
        provider: "codex",
        accountId: "pool-b@example.test",
        readAt: new Date().toISOString(),
        windows: [{ name: "5 hours", remainingPct: 20 }],
      },
    ]);
    engine.vault.close();

    const gw = await startGateway({
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
    });
    cleanups.push(() => gw.close());

    // Remove account B from the auto-routing pool via selector.excluded while keeping its quota cached at 20%
    updateSelector(dataDir, (s) => {
      s.excluded = { ...s.excluded, codex: ["pool-b@example.test"] };
    });

    const quotasRes = await fetch(`http://127.0.0.1:${gw.port}/api/quotas`);
    expect(quotasRes.ok).toBe(true);
    const quotasJson = await quotasRes.json();
    const codexSource = quotasJson.sources.find((s: { id: string }) => s.id === "codex");
    expect(codexSource).toBeTruthy();

    // Pool averages reflect ONLY in-pool account A (80%), not B (20%)
    expect(codexSource.remainingPct).toBe(80);
    expect(codexSource.pools[0].remainingPct).toBe(80);

    // Yet source.accounts still exposes B with poolRemoved: true for manual thread switching
    const accA = codexSource.accounts.find((a: { id: string }) => a.id === "pool-a@example.test");
    const accB = codexSource.accounts.find((a: { id: string }) => a.id === "pool-b@example.test");
    expect(accA).toMatchObject({ id: "pool-a@example.test" });
    expect(accA.poolRemoved).toBeUndefined();
    expect(accB).toMatchObject({ id: "pool-b@example.test", poolRemoved: true });

    // Real kernel switchThreadAccount without mocking getQuotas()
    const kernelDataDir = makeTmpDir("syn-p1-02-kernel-");
    fs.writeFileSync(
      path.join(kernelDataDir, "settings.json"),
      JSON.stringify({ gatewayBackend: "own", ownGatewayUrl: `http://127.0.0.1:${gw.port}` }),
    );
    const realGatewayService = new GatewayService({
      dataDir: kernelDataDir,
      magpieConfigDir: configHome,
      lennyDir: lennyHome,
      machine: { machineId: "m-p1-02", displayName: "M", hostname: "h", osKind: "linux" },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    const k = await fixture({ dataDir: kernelDataDir, gatewayService: realGatewayService });
    cleanups.push(() => k.dispose());
    const thread = await k.thread("codex");
    const switched = await k.client.switchThreadAccount(thread.threadId, { account: "pool-b@example.test" });
    expect(switched.account).toBe("pool-b@example.test");
    expect(new ConversationMeta(kernelDataDir).getAccountOverride(thread.threadId)).toMatchObject({
      provider: "codex",
      account: "pool-b@example.test",
    });
  });

  it("P1-03: never guesses selector.order[0] when multiple active accounts exist and route attribution is missing", async () => {
    const dir = makeTmpDir("syn-p1-03-");
    updateSelector(dir, (s) => {
      s.order = { codex: ["acc-a@example.test", "acc-b@example.test"] };
      s.excluded = { codex: [] };
    });

    const cooldownReports: Array<{ source: string; accountId?: string }> = [];
    const selected: Array<{ source: string; account: string }> = [];
    const resumed: Array<{ threadId: string; account?: string }> = [];
    const stopped: Array<{ id: string; msg: string }> = [];

    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 3, allowWaitForReset: true }),
      accounts: async () => [
        QuotaAccount.parse({ id: "acc-a@example.test", label: "A", available: true, state: "ready", windows: [] }),
        QuotaAccount.parse({ id: "acc-b@example.test", label: "B", available: true, state: "ready", windows: [] }),
      ],
      select: async (source, account) => {
        selected.push({ source, account });
      },
      reportCooldown: async (req) => {
        cooldownReports.push({ source: req.source, accountId: req.accountId });
      },
      resume: (p, account) => {
        resumed.push({ threadId: p.threadId, account });
      },
      notify: () => {},
      stopped: (id, msg) => {
        stopped.push({ id, msg });
      },
      valid: () => true,
    });
    cleanups.push(() => ar.dispose());

    await ar.exhausted({
      entryId: "codex",
      threadId: "t-unattributed",
      provider: "codex",
      account: "",
      retryCount: 0,
      requestId: "req-unattrib",
    });

    expect(cooldownReports).toEqual([]);
    expect(selected).toEqual([]);
    expect(resumed).toEqual([]);
    expect(stopped).toContainEqual({
      id: "t-unattributed",
      msg: "额度用尽，无法确认当前来源账号，已停止自动续跑",
    });
  });

  it("P1-05 & P1-08: persists assistantDisabled across restart and populates mtimeMs on listProjectFiles", async () => {
    const f = await fixture();
    const projDir = makeTmpDir("syn-p1-05-08-");
    fs.mkdirSync(path.join(projDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "README.md"), "# hello");

    const created = await f.client.createProject({
      name: "DisabledAssistantProj",
      cwd: projDir,
      enableProjectAssistant: false,
    });
    expect(created.assistantDisabled).toBe(true);
    expect(created.assistantBotId).toBeNull();
    expect(await f.client.listBots()).toEqual([]);

    await f.restart();
    const reloaded = (await f.client.snapshot()).projects.find((p) => p.projectId === created.projectId);
    expect(reloaded?.assistantDisabled).toBe(true);
    expect(await f.client.listBots()).toEqual([]);

    // P1-08: listProjectFiles includes numeric mtimeMs on both files and directories
    const listed = await f.client.listProjectFiles(created.projectId, "");
    const dirEntry = listed.entries.find((e) => e.name === "src");
    const fileEntry = listed.entries.find((e) => e.name === "README.md");
    expect(dirEntry?.isDir).toBe(true);
    expect(typeof dirEntry?.mtimeMs).toBe("number");
    expect(dirEntry!.mtimeMs!).toBeGreaterThan(0);
    expect(fileEntry?.isDir).toBe(false);
    expect(typeof fileEntry?.mtimeMs).toBe("number");
    expect(fileEntry!.mtimeMs!).toBeGreaterThan(0);

    // Toggling enableProjectAssistant back on clears assistantDisabled and provisions assistant bot
    const enabledProj = await f.client.updateProject(created.projectId, { enableProjectAssistant: true });
    expect(enabledProj.assistantDisabled).toBeUndefined();
    expect(enabledProj.assistantBotId).toBeTruthy();

    // Toggling off again re-persists assistantDisabled
    const disabledAgain = await f.client.updateProject(created.projectId, { enableProjectAssistant: false });
    expect(disabledAgain.assistantDisabled).toBe(true);
  });

  it("P1-14: emits thread.approval_resolved and thread.question_answered events from conversations module", async () => {
    const bus = new EventBus(() => {});
    const events = { emit: vi.fn(async () => {}) };
    const resolve = vi.fn(() => ({ threadId: "t1", status: "running" }));
    const answerQuestion = vi.fn(async () => ({ ok: true, threadId: "t1" }));
    const ctx = {
      db: {
        thread: () => ({ threadId: "t1", projectId: "p1", entryId: "mock", status: "waiting_approval", archived: false }),
      },
      machine: { machineId: "m1" },
      bus,
      events,
      updateThread: vi.fn(),
      memory: undefined,
      engine: {
        resolve,
        answerQuestion,
        meta: { thread: (t: unknown) => t },
      },
      terminals: { list: () => [] },
      deleting: new Set<string>(),
      entry: vi.fn(),
    } as never;

    // 旧预期：无 auth/桌面上下文也放行审批
    // 新预期：按 B-P0-3 拍板，审批接口必须具备人类桌面授权上下文（caller: "desktop" / x-syn-desktop-ui: 1）
    // 依据：Wave 1 B-P0-3
    const approvalRes = await handleConversations(ctx, {
      section: "threads",
      id: "t1",
      action: "approvals",
      sub: "appr-1",
      method: "POST",
      url: new URL("http://localhost/api/threads/t1/approvals/appr-1"),
      data: { optionId: "allow_once" },
      headers: { "x-syn-desktop-ui": "1" },
      auth: { caller: "desktop" },
    } as never);
    expect(approvalRes).toMatchObject({ ok: true });
    expect(events.emit).toHaveBeenCalledWith("thread.approval_resolved", expect.objectContaining({
      threadId: "t1",
      approvalId: "appr-1",
      optionId: "allow_once",
      cancelled: false,
      canAuthorize: true,
    }));

    const answerRes = await handleConversations(ctx, {
      section: "threads",
      id: "t1",
      action: "answer-question",
      method: "POST",
      url: new URL("http://localhost/api/threads/t1/answer-question"),
      data: { toolCallId: "tc-1", answers: [{ questionId: "q1", selectedOptions: ["A"] }] },
      headers: {},
    } as never);
    expect(answerRes).toMatchObject({ ok: true });
    expect(events.emit).toHaveBeenCalledWith("thread.question_answered", {
      threadId: "t1",
      toolCallId: "tc-1",
      answers: [{ questionId: "q1", selectedOptions: ["A"] }],
    });
  });

  it("P2-02: delivers handoff bootstrapContext on turn 1 even when first message is a native slash command", async () => {
    const agentDir = makeTmpDir("syn-p2-02-agent-");
    const callsLog = path.join(agentDir, "calls.jsonl");
    const scriptPath = path.join(agentDir, "mock-cmd-agent.mjs");
    fs.writeFileSync(
      scriptPath,
      `
import fs from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params: p } = JSON.parse(line);
  if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new") {
    const sid = crypto.randomUUID();
    update(sid, {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "plan", description: "Plan first" },
        { name: "compact", description: "Compact context" },
      ],
    });
    return reply(id, { sessionId: sid });
  }
  if (method === "session/prompt") {
    const promptText = String(p.prompt?.[0]?.text ?? "");
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ promptText }) + "\\n");
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id);
});
`,
    );

    const mockEntry: Entry = {
      id: "mock",
      label: "MockCmd",
      command: process.execPath,
      args: [scriptPath],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    };
    const f = await fixture({ entries: [mockEntry] });
    const parent = await f.thread("mock");
    await f.client.sendMessage(parent.threadId, {
      text: "先查一下认证模块的问题",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.done(parent.threadId);

    const child = await f.client.handoffThread(
      parent.threadId,
      { agentId: "mock", note: "/plan 先出方案", autoSendFirstMessage: true },
      undefined,
      "idem-p2-02-plan",
    );
    await f.done(child.threadId);

    // Second turn must not receive bootstrapContext again
    await f.client.sendMessage(child.threadId, {
      text: "继续执行",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.done(child.threadId);

    const logged = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { promptText: string });

    // Call 0: parent turn; Call 1: child turn 1 (/plan + handoff bootstrapContext); Call 2: child turn 2
    const childTurn1 = logged[1]!.promptText;
    const childTurn2 = logged[2]!.promptText;
    expect(childTurn1.startsWith("/plan 先出方案")).toBe(true);
    expect(childTurn1).toContain(`从 MockCmd / ${parent.title} 接手。`);
    expect(childTurn2).not.toContain(`从 MockCmd / ${parent.title} 接手。`);
  });
});
