import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addTombstone } from "../src/adapters/legacy-magpie/tombstones";
import { AccountVault } from "../src/account-gateway/accountVault";
import { startGateway } from "../src/account-gateway/server";
import { readSelector, updateSelector } from "../src/infra/gateway/selector";
import type { Entry } from "../src/kernel/acpEntries";
import { buildAccountSwitchBootstrap, threadSelectorPath } from "../src/kernel/agent/accountSwitch";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { readProjectFileDiff } from "../src/kernel/filePreview";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { getProjectGitStatus, readDeletedFileDiff, searchProjectFiles } from "../src/kernel/projectFileSearch";
import { startKernel } from "../src/kernel/server";
import type { TranscriptItem } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function initGitRepo(dir: string) {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@local.invalid");
  fs.mkdirSync(path.join(repo, "src/kernel"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Test Repo\n", "utf8");
  fs.writeFileSync(path.join(repo, "src/kernel/alpha.ts"), "export const alpha = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "src/kernel/deletedTarget.ts"), "export const gone = 'bye';\nline2\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  return repo;
}

const cleanupFns: Array<() => Promise<void> | void> = [];
function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanupFns.length) {
    await cleanupFns.pop()!();
  }
});

describe("v0.2.9 B1.6: project file search, git status, deleted file diff & worktree support", () => {
  it("fuzzy-searches project files, skips ignored build/deps dirs, and blocks traversal/symlinks", () => {
    const dir = tempDir("syn-b16-search-");
    const repo = initGitRepo(dir);
    const outside = path.join(dir, "outside-secret.txt");
    fs.writeFileSync(outside, "secret", "utf8");

    // Ignored directories must never appear in search results
    for (const ignored of ["node_modules/pkg", "dist", "dist-electron", ".next", "__pycache__", "target", ".venv"]) {
      fs.mkdirSync(path.join(repo, ignored), { recursive: true });
      fs.writeFileSync(path.join(repo, ignored, "alpha.ts"), "ignored\n", "utf8");
    }
    fs.writeFileSync(path.join(repo, "src/kernel/projectFileSearch.ts"), "export const x = 1;\n", "utf8");
    fs.symlinkSync(outside, path.join(repo, "src/escape-link.txt"));

    const bareHit = searchProjectFiles(repo, "alpha.ts");
    expect(bareHit.matches.map((m) => m.relPath)).toEqual(["src/kernel/alpha.ts"]);
    expect(bareHit.matches[0]?.name).toBe("alpha.ts");
    expect(bareHit.matches[0]?.dir).toBe("src/kernel");

    const fuzzyHit = searchProjectFiles(repo, "pfs");
    expect(fuzzyHit.matches.some((m) => m.relPath === "src/kernel/projectFileSearch.ts")).toBe(true);
    expect(fuzzyHit.matches.some((m) => m.relPath === "src/escape-link.txt")).toBe(false);

    const limited = searchProjectFiles(repo, "", 2);
    expect(limited.matches).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    expect(() => searchProjectFiles(repo, "../outside-secret.txt")).toThrow(/Outside project/);
    expect(() => searchProjectFiles(repo, "/etc/passwd")).toThrow(/Outside project/);
  });

  it("reports git status (modified, added, deleted, renamed, untracked) and handles non-git dirs", async () => {
    const dir = tempDir("syn-b16-git-");
    const repo = initGitRepo(dir);

    // Non-git directory
    const plain = path.join(dir, "plain-dir");
    fs.mkdirSync(plain, { recursive: true });
    expect(await getProjectGitStatus(plain)).toEqual({
      isGitRepo: false,
      cwd: fs.realpathSync(plain),
      truncated: false,
      files: [],
    });

    // Mutate git repo
    fs.writeFileSync(path.join(repo, "src/kernel/alpha.ts"), "export const alpha = 2;\n", "utf8"); // M unstaged
    fs.writeFileSync(path.join(repo, "staged-new.ts"), "export const n = 1;\n", "utf8"); // A staged
    git(repo, "add", "staged-new.ts");
    git(repo, "mv", "README.md", "DOCS.md"); // R staged rename
    fs.unlinkSync(path.join(repo, "src/kernel/deletedTarget.ts")); // D unstaged
    fs.writeFileSync(path.join(repo, "untracked.txt"), "hello\n", "utf8"); // ? untracked

    const status = await getProjectGitStatus(repo);
    expect(status.isGitRepo).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.truncated).toBe(false);

    const byPath = new Map(status.files.map((f) => [f.relPath, f]));
    expect(byPath.get("src/kernel/alpha.ts")).toMatchObject({ status: "M", staged: false, unstaged: true });
    expect(byPath.get("staged-new.ts")).toMatchObject({ status: "A", staged: true, unstaged: false });
    expect(byPath.get("DOCS.md")).toMatchObject({ status: "R", origPath: "README.md", staged: true, unstaged: false });
    expect(byPath.get("src/kernel/deletedTarget.ts")).toMatchObject({ status: "D", staged: false, unstaged: true });
    expect(byPath.get("untracked.txt")).toMatchObject({ status: "?", staged: false, unstaged: false, untracked: true });

    // Deleted file diff must NOT throw ENOENT and must return unified diff with del lines
    const deletedDiff = await readProjectFileDiff(repo, "src/kernel/deletedTarget.ts");
    expect(deletedDiff.isGitRepo).toBe(true);
    expect(deletedDiff.hasDiff).toBe(true);
    expect(deletedDiff.unifiedDiff).toContain("-export const gone = 'bye';");
    expect(deletedDiff.lines.some((l) => l.kind === "del" && l.oldLine === 1)).toBe(true);

    // Traversal on deleted file diff must still be rejected with 403
    expect(() => readDeletedFileDiff(repo, "../outside.ts")).toThrow(/Outside project/);
    const linkDir = path.join(dir, "outside-dir");
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(linkDir, path.join(repo, "src/linked-out"));
    expect(() => readDeletedFileDiff(repo, "src/linked-out/missing.ts")).toThrow(/Outside project/);
  });

  it("HTTP E2E: serves files/search, git-status, deleted diff, and scopes by threadId worktree", async () => {
    const dir = tempDir("syn-b16-e2e-");
    const repo = initGitRepo(dir);
    const dataDir = path.join(dir, "data");
    const token = randomUUID();
    const gw = new GatewayService({
      dataDir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      execFileImpl: async () => {
        throw Error("no gw");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    const kernel = await startKernel({
      dataDir,
      authToken: token,
      port: 0,
      disableAutoMagpie: true,
      gatewayService: gw,
      entries: [
        {
          id: "mock",
          label: "Mock",
          installed: true,
          command: process.execPath,
          args: [],
          capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
          models: [],
        },
      ],
    });
    cleanupFns.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const project = await client.createProject({ name: "demo", cwd: repo });
    const wtThread = await client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });

    // Create worktree-only file and delete a tracked file inside worktree (NOT in main repo)
    const wtPath = wtThread.worktree!.path;
    fs.writeFileSync(path.join(wtPath, "worktree-only-file.ts"), "export const wt = true;\n", "utf8");
    fs.unlinkSync(path.join(wtPath, "src/kernel/deletedTarget.ts"));

    // Main repo search should NOT see worktree-only file; worktree search MUST see it
    const mainSearch = await client.searchProjectFiles(project.projectId, "worktree-only");
    expect(mainSearch.matches).toHaveLength(0);
    const wtSearch = await client.searchProjectFiles(project.projectId, "worktree-only", 20, undefined, wtThread.threadId);
    expect(wtSearch.matches.map((m) => m.relPath)).toEqual(["worktree-only-file.ts"]);

    // Git status scoped to worktree vs main
    const mainGit = await client.getProjectGitStatus(project.projectId);
    expect(mainGit.files).toHaveLength(0);
    const wtGit = await client.getProjectGitStatus(project.projectId, undefined, wtThread.threadId);
    expect(wtGit.isGitRepo).toBe(true);
    expect(wtGit.files.some((f) => f.relPath === "worktree-only-file.ts" && f.status === "?")).toBe(true);
    expect(wtGit.files.some((f) => f.relPath === "src/kernel/deletedTarget.ts" && f.status === "D")).toBe(true);

    // Deleted file diff via HTTP + RemoteKernelClient scoped to worktree
    const wtDeletedDiff = await client.getFileDiff(project.projectId, "src/kernel/deletedTarget.ts", undefined, wtThread.threadId);
    expect(wtDeletedDiff.hasDiff).toBe(true);
    expect(wtDeletedDiff.unifiedDiff).toContain("-export const gone = 'bye';");

    // /files/list & /files/preview scoped to worktree
    const wtList = await client.listProjectFiles(project.projectId, "", undefined, wtThread.threadId);
    expect(wtList.entries.some((e) => e.name === "worktree-only-file.ts")).toBe(true);
    const wtPreview = await client.getFilePreview(project.projectId, "worktree-only-file.ts", undefined, wtThread.threadId);
    expect(wtPreview.contentText).toContain("export const wt = true;");
  });
});

describe("v0.2.9 B1.7: manual thread account switch (AGY / Codex / Lenny / Proxy)", () => {
  it("builds structured bootstrapContext with user, thought, assistant, and tool summaries within budget", () => {
    const items: TranscriptItem[] = [
      {
        itemId: "u1",
        threadId: "t1",
        type: "user",
        text: "请帮我修复登录接口 Bug",
        createdAt: "2026-12-08T10:00:00Z",
      },
      {
        itemId: "th1",
        threadId: "t1",
        type: "thought",
        text: "先检查 auth.ts 中的 token 校验逻辑",
        createdAt: "2026-12-08T10:00:01Z",
      },
      {
        itemId: "tc1",
        threadId: "t1",
        type: "tool_call",
        toolCallId: "call-1",
        title: "read_file",
        status: "completed",
        rawInput: { path: "src/auth.ts" },
        rawOutput: { ok: true, lines: 42 },
        createdAt: "2026-12-08T10:00:02Z",
      },
      {
        itemId: "a1",
        threadId: "t1",
        type: "assistant",
        text: "我已定位到 expiresAt 比较单位错误（秒 vs 毫秒）。",
        createdAt: "2026-12-08T10:00:03Z",
      },
    ];

    const full = buildAccountSwitchBootstrap(items, {
      previousAccount: "acct-a@example.com",
      targetAccount: "acct-b@example.com",
    });
    expect(full).toContain("acct-b@example.com");
    expect(full).toContain("请帮我修复登录接口 Bug");
    expect(full).toContain("先检查 auth.ts 中的 token 校验逻辑");
    expect(full).toContain("read_file (completed)");
    expect(full).toContain("src/auth.ts");
    expect(full).toContain("我已定位到 expiresAt 比较单位错误");

    // Test bounded truncation keeping head goal & recent items
    const manyItems: TranscriptItem[] = [
      items[0]!,
      ...Array.from({ length: 30 }, (_, idx) => ({
        itemId: `mid-${idx}`,
        threadId: "t1",
        type: "assistant" as const,
        text: `中间步骤 ${idx}: ` + "x".repeat(400),
        createdAt: "2026-12-08T10:01:00Z",
      })),
      {
        itemId: "u-last",
        threadId: "t1",
        type: "user",
        text: "最后一步请补充单测",
        createdAt: "2026-12-08T10:05:00Z",
      },
    ];
    const bounded = buildAccountSwitchBootstrap(manyItems, {
      previousAccount: "acct-a@example.com",
      targetAccount: "acct-b@example.com",
      maxChars: 2500,
    });
    expect(bounded.length).toBeLessThanOrEqual(2500);
    expect(bounded).toContain("请帮我修复登录接口 Bug");
    expect(bounded).toContain("最后一步请补充单测");
    expect(bounded).toContain("折叠");
  });

  it("handles AGY, Codex, Lenny manual account switching & enforces claude/devin/busy/tombstone rejections", async () => {
    const dir = tempDir("syn-b17-kernel-");
    const dataDir = path.join(dir, "data");
    const repo = initGitRepo(dir);
    const token = randomUUID();

    // Write a mock ACP script that records calls & env vars and supports delayed completion for busy test
    const mockScript = path.join(dir, "mock-acp.mjs");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const logDir = ${JSON.stringify(dir)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let sidCount = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params } = JSON.parse(line);
  fs.appendFileSync(path.join(logDir, "acp-calls.jsonl"), JSON.stringify({
    method,
    params,
    selectorOverrides: process.env.SYN_SELECTOR_OVERRIDES ?? null,
    threadAccount: process.env.SYN_THREAD_ACCOUNT ?? null,
  }) + "\\n");
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({ id, result: { sessionId: "sess-" + (++sidCount) } });
  if (method === "session/load") return send({ id, result: {} });
  if (method === "session/prompt") {
    const txt = params?.prompt?.[0]?.text ?? "";
    if (txt.includes("WAIT_BUSY")) {
      setTimeout(() => {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done busy" } } } });
        send({ id, result: { stopReason: "end_turn" } });
      }, 250);
      return;
    }
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking step" } } } });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply: " + txt.slice(-30) } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (id !== undefined) send({ id, result: {} });
});
      `,
      "utf8",
    );

    const mockEntries: Entry[] = [
      { id: "agy", label: "AGY", installed: true, command: process.execPath, args: [mockScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      { id: "codex", label: "Codex", installed: true, command: process.execPath, args: [mockScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      { id: "lenny", label: "Lenny", installed: true, command: process.execPath, args: [mockScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      { id: "claude", label: "Claude", installed: true, command: process.execPath, args: [mockScript], transport: "claude-cli", capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      { id: "devin", label: "Devin", installed: true, command: process.execPath, args: [mockScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
    ];

    fs.mkdirSync(dataDir, { recursive: true });
    updateSelector(dataDir, (s) => {
      s.order = { antigravity: ["agy-a@example.com"], codex: ["codex-a@example.com"] };
      s.excluded = { antigravity: ["agy-excluded@example.com"] };
    });
    addTombstone(dataDir, "antigravity", "agy-tomb@example.com");

    // The Lenny turn reads the enabled catalog. Never contact the developer's live gateway here.
    const isolatedGateway = await startGateway({
      dataDir, stateDir: path.join(dataDir, "account-gateway"), configHome: dataDir, lennyHome: dataDir,
      port: 0, mcpPort: 0, onLog() {},
    });
    cleanupFns.push(() => isolatedGateway.close());
    const gw = new GatewayService({
      ownGatewayUrl: `http://127.0.0.1:${isolatedGateway.port}`,
      dataDir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      execFileImpl: async () => {
        throw Error("no gw");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    vi.spyOn(gw, "getQuotas").mockResolvedValue({
      at: new Date().toISOString(),
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      sources: [
        {
          id: "antigravity",
          name: "AGY",
          health: "ok",
          remainingPct: 80,
          accounts: [
            { id: "agy-a@example.com", available: true, windows: [] },
            { id: "agy-b@example.com", available: true, windows: [] },
            { id: "agy-excluded@example.com", available: false, windows: [] },
            { id: "agy-tomb@example.com", available: false, windows: [] },
          ],
        },
        {
          id: "codex",
          name: "Codex",
          health: "ok",
          remainingPct: 80,
          accounts: [
            { id: "codex-a@example.com", available: true, windows: [] },
            { id: "codex-b@example.com", available: true, windows: [] },
          ],
        },
        {
          id: "cursor",
          name: "Cursor",
          health: "ok",
          remainingPct: 90,
          accounts: [
            { id: "cur-a@example.com", available: true, windows: [] },
            { id: "cur-b@example.com", available: true, windows: [] },
          ],
        },
      ],
    } as unknown as Awaited<ReturnType<GatewayService["getQuotas"]>>);

    const kernel = await startKernel({
      dataDir,
      authToken: token,
      port: 0,
      disableAutoMagpie: true,
      gatewayService: gw,
      entries: mockEntries,
    });
    cleanupFns.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const project = await client.createProject({ name: "switch-proj", cwd: repo });

    // 1) Reject claude (400) and mismatched provider account on devin (400)
    const claudeThread = await client.createThread({ projectId: project.projectId, entryId: "claude" });
    const devinThread = await client.createThread({ projectId: project.projectId, entryId: "devin" });
    await expect(client.switchThreadAccount(claudeThread.threadId, { account: "agy-b@example.com" })).rejects.toMatchObject({ status: 400 });
    await expect(client.switchThreadAccount(devinThread.threadId, { account: "agy-b@example.com" })).rejects.toMatchObject({ status: 400 });

    // 2) AGY switch flow
    const agyThread = await client.createThread({ projectId: project.projectId, entryId: "agy" });
    await client.sendMessage(agyThread.threadId, { text: "AGY 第一轮目标", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(agyThread.threadId)).thread.status).toBe("idle");
    const beforeSwitch = await client.getThreadDetail(agyThread.threadId);
    const oldSessionId = beforeSwitch.thread.acpSessionId;
    expect(oldSessionId).toBe("sess-1");

    // Manual switch supreme authority allows pool-excluded account with valid credentials, while rejecting tombstoned or missing accounts
    const excludedSwitch = await client.switchThreadAccount(agyThread.threadId, { account: "agy-excluded@example.com" });
    expect(excludedSwitch.account).toBe("agy-excluded@example.com");
    await expect(client.switchThreadAccount(agyThread.threadId, { account: "agy-tomb@example.com" })).rejects.toMatchObject({ status: 400 });
    await expect(client.switchThreadAccount(agyThread.threadId, { account: "unknown@example.com" })).rejects.toMatchObject({ status: 400 });

    const agySwitchRes = await client.switchThreadAccount(agyThread.threadId, { account: "agy-b@example.com" });
    expect(agySwitchRes.mode).toBe("clean_session_bootstrap");
    expect(agySwitchRes.account).toBe("agy-b@example.com");
    expect(agySwitchRes.bootstrapChars).toBeGreaterThan(20);
    expect(agySwitchRes.thread.threadId).toBe(agyThread.threadId);
    expect(agySwitchRes.thread.acpSessionId).toBeNull();
    expect(agySwitchRes.thread.lastRouteAttribution).toMatchObject({
      source: "antigravity",
      account: "agy-b@example.com",
      why: "手动换号",
    });

    // Global selector-overrides.json MUST remain untouched!
    const globalSelector = readSelector(dataDir);
    expect(globalSelector.order.antigravity).toEqual(["agy-a@example.com"]);
    expect(globalSelector.locked).toBeUndefined();

    // Thread-level selector file MUST exist and lock agy-b@example.com
    const perThreadSelFile = threadSelectorPath(dataDir, agyThread.threadId);
    expect(fs.existsSync(perThreadSelFile)).toBe(true);
    const perThreadSel = JSON.parse(fs.readFileSync(perThreadSelFile, "utf8"));
    expect(perThreadSel.order.antigravity).toEqual(["agy-b@example.com"]);
    expect(perThreadSel.locked.antigravity).toBe("agy-b@example.com");

    // Next turn on AGY thread must start a NEW session (not session/load), use per-thread SYN_SELECTOR_OVERRIDES,
    // and inject bootstrapContext containing previous user/thought/assistant items, then consume pendingBootstrap!
    await client.sendMessage(agyThread.threadId, { text: "AGY 第二轮继续", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(agyThread.threadId)).thread.status).toBe("idle");

    const allCalls = fs
      .readFileSync(path.join(dir, "acp-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const newSessionCallsForB = allCalls.filter((c) => c.selectorOverrides === perThreadSelFile);
    expect(newSessionCallsForB.some((c) => c.method === "session/load")).toBe(false);
    expect(newSessionCallsForB.some((c) => c.method === "session/new")).toBe(true);
    const promptWithBootstrap = newSessionCallsForB.find((c) => c.method === "session/prompt");
    expect(promptWithBootstrap?.params?.prompt?.[0]?.text).toContain("AGY 第一轮目标");
    expect(promptWithBootstrap?.params?.prompt?.[0]?.text).toContain("thinking step");
    expect(promptWithBootstrap?.params?.prompt?.[0]?.text).toContain("AGY 第二轮继续");

    // After successful turn, pendingBootstrap is consumed while accountOverride stays bound
    const persistedOverride = new ConversationMeta(dataDir).getAccountOverride(agyThread.threadId);
    expect(persistedOverride?.pendingBootstrap).toBeUndefined();
    expect(persistedOverride?.account).toBe("agy-b@example.com");

    // 3) Codex switch flow
    const codexThread = await client.createThread({ projectId: project.projectId, entryId: "codex" });
    await client.sendMessage(codexThread.threadId, { text: "Codex 首轮", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(codexThread.threadId)).thread.status).toBe("idle");
    const codexSwitch = await client.switchThreadAccount(codexThread.threadId, { account: "codex-b@example.com" });
    expect(codexSwitch.mode).toBe("clean_session_bootstrap");
    expect(codexSwitch.thread.acpSessionId).toBeNull();
    const codexSel = JSON.parse(fs.readFileSync(threadSelectorPath(dataDir, codexThread.threadId), "utf8"));
    expect(codexSel.locked.codex).toBe("codex-b@example.com");
    expect(readSelector(dataDir).order.codex).toEqual(["codex-a@example.com"]);

    // 4) Lenny switch flow
    const lennyThread = await client.createThread({ projectId: project.projectId, entryId: "lenny" });
    const lennySwitch = await client.switchThreadAccount(lennyThread.threadId, { account: "cursor:cur-b@example.com" });
    expect(lennySwitch.mode).toBe("lenny_thread_override");
    expect(lennySwitch.account).toBe("cur-b@example.com");
    expect(lennySwitch.thread.lastRouteAttribution).toMatchObject({
      source: "cursor",
      account: "cur-b@example.com",
      why: "手动换号",
    });
    await client.sendMessage(lennyThread.threadId, { text: "Lenny 换号测试", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(lennyThread.threadId)).thread.status).toBe("idle");
    const callsAfterLenny = fs
      .readFileSync(path.join(dir, "acp-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(callsAfterLenny.some((c) => c.threadAccount === "cursor:cur-b@example.com")).toBe(true);

    // 5) Busy thread returns 409
    await client.sendMessage(lennyThread.threadId, { text: "WAIT_BUSY", requestId: randomUUID() });
    await expect(client.switchThreadAccount(lennyThread.threadId, { account: "cur-a@example.com" })).rejects.toMatchObject({ status: 409 });
    await expect.poll(async () => (await client.getThreadDetail(lennyThread.threadId)).thread.status).toBe("idle");
  });

  it("gateway proxyHandler honors X-Syn-Thread-Account and disables cross-account silent failover", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dataDir = tempDir("syn-b17-gw-");
    const stateDir = path.join(dataDir, "account-gateway");
    const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
    const vault = new AccountVault(paths);
    vault.upsert({ provider: "cursor", accountId: "a@example.com" }, { access: "tok-a", expires: Date.now() + 300_000 });
    vault.upsert({ provider: "cursor", accountId: "b@example.com" }, { access: "tok-b", expires: Date.now() + 300_000 });

    const seenAccounts: string[] = [];
    let failTargetB = false;
    const gw = await startGateway({
      ...paths,
      port: 0,
      mcpPort: 0,
      onLog() {},
      plugins: {
        cursor: () => ({
          provider: {
            async models() {
              return { "gpt-4o": { displayId: "gpt-4o", modelId: "gpt-4o", name: "GPT-4o" } };
            },
          },
          auth: {
            loader: async (getAuth) => ({
              fetch: async () => {
                const auth = await getAuth();
                const accountId = typeof auth.accountId === "string" ? auth.accountId : "none";
                seenAccounts.push(accountId);
                if (failTargetB && accountId === "b@example.com") {
                  return new Response(JSON.stringify({ error: { message: "rate limit", code: "rate_limit_exceeded" } }), {
                    status: 429,
                    headers: { "content-type": "application/json" },
                  });
                }
                return new Response(JSON.stringify({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "ok" } }] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              },
            }),
          },
        }),
      },
    });
    cleanupFns.push(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;

    // Explicit provider:account header hits b@example.com directly
    const r1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:b@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Syn-Account")).toBe("b%40example.com");
    expect(r1.headers.get("X-Syn-Account-Why")).toBe("thread-account-override");

    // Account-only header (without provider:) also hits b@example.com
    const r2 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "b@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Syn-Account")).toBe("b%40example.com");

    // When target account fails, proxy MUST NOT silently fail over to a@example.com
    seenAccounts.length = 0;
    failTargetB = true;
    const r3 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:b@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r3.status).toBe(429);
    expect(seenAccounts).toEqual(["b@example.com"]);

    // Unknown/missing target account returns explicit error without touching a@example.com
    seenAccounts.length = 0;
    const r4 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:missing@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r4.status).toBe(503);
    expect(seenAccounts).toEqual([]);
  });

  it("E2E: Lenny manual switch spawns loopback proxy injecting X-Syn-Thread-Account to real startGateway and blocks 429 failover", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dir = tempDir("syn-b17-lenny-e2e-");
    const dataDir = path.join(dir, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
    const vault = new AccountVault(paths);
    vault.upsert({ provider: "cursor", accountId: "a@example.com" }, { access: "tok-a", expires: Date.now() + 300_000 });
    vault.upsert({ provider: "cursor", accountId: "b@example.com" }, { access: "tok-b", expires: Date.now() + 300_000 });

    const seenAccounts: string[] = [];
    let failTargetB = false;
    const gwServer = await startGateway({
      ...paths,
      port: 0,
      mcpPort: 0,
      onLog() {},
      plugins: {
        cursor: () => ({
          provider: {
            async models() {
              return { "gpt-4o": { displayId: "gpt-4o", modelId: "gpt-4o", name: "GPT-4o" } };
            },
          },
          auth: {
            loader: async (getAuth) => ({
              fetch: async () => {
                const auth = await getAuth();
                const accountId = typeof auth.accountId === "string" ? auth.accountId : "none";
                seenAccounts.push(accountId);
                if (failTargetB && accountId === "b@example.com") {
                  return new Response(JSON.stringify({ error: { message: "rate limit", code: "rate_limit_exceeded" } }), {
                    status: 429,
                    headers: { "content-type": "application/json" },
                  });
                }
                return new Response(JSON.stringify({ id: "cmpl-e2e", choices: [{ message: { role: "assistant", content: `ok:${accountId}` } }] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              },
            }),
          },
        }),
      },
    });
    cleanupFns.push(() => gwServer.close());
    const gwUrl = `http://127.0.0.1:${gwServer.port}`;

    const repo = initGitRepo(dir);
    const token = randomUUID();
    const mockLenny = path.join(dir, "mock-lenny-e2e.mjs");
    fs.writeFileSync(
      mockLenny,
      `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const logFile = ${JSON.stringify(path.join(dir, "lenny-http.jsonl"))};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let sidCount = 0;
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({ id, result: { sessionId: "lenny-sess-" + (++sidCount) } });
  if (method === "session/load") return send({ id, result: {} });
  if (method === "session/prompt") {
    const gatewayBase = process.env.LENNY_GATEWAY;
    const res = await fetch(gatewayBase + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: params?.prompt?.[0]?.text ?? "hi" }] }),
    });
    const bodyText = await res.text();
    fs.appendFileSync(logFile, JSON.stringify({
      lennyGateway: gatewayBase ?? null,
      synGatewayUrl: process.env.SYN_GATEWAY_URL ?? null,
      trustedOrigin: process.env.SYN_PI_TRUSTED_GATEWAY_ORIGIN ?? null,
      status: res.status,
      xSynAccount: res.headers.get("X-Syn-Account"),
      xSynAccountWhy: res.headers.get("X-Syn-Account-Why"),
      bodyText,
    }) + "\\n");
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "status=" + res.status } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (id !== undefined) send({ id, result: {} });
});
      `,
      "utf8",
    );

    updateSelector(dataDir, (s) => {
      s.order = { cursor: ["a@example.com", "b@example.com"] };
    });

    const gwService = new GatewayService({
      dataDir,
      magpieConfigDir: dir,
      lennyDir: dir,
      ownGatewayUrl: gwUrl,
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      execFileImpl: async () => {
        throw Error("no gw");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    vi.spyOn(gwService, "getQuotas").mockResolvedValue({
      at: new Date().toISOString(),
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      sources: [
        {
          id: "cursor",
          name: "Cursor",
          health: "ok",
          remainingPct: 90,
          accounts: [
            { id: "a@example.com", available: true, windows: [] },
            { id: "b@example.com", available: true, windows: [] },
          ],
        },
      ],
    } as unknown as Awaited<ReturnType<GatewayService["getQuotas"]>>);

    const kernel = await startKernel({
      dataDir,
      authToken: token,
      port: 0,
      disableAutoMagpie: true,
      gatewayService: gwService,
      entries: [
        {
          id: "lenny",
          label: "Lenny",
          installed: true,
          command: process.execPath,
          args: [mockLenny],
          capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
          models: [],
        },
      ],
    });
    cleanupFns.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const project = await client.createProject({ name: "lenny-e2e", cwd: repo });
    const thread = await client.createThread({ projectId: project.projectId, entryId: "lenny" });

    // Switch Lenny thread manually to cursor:b@example.com (no X-Syn-Thread-Account sent by child!)
    const sw = await client.switchThreadAccount(thread.threadId, { account: "cursor:b@example.com" });
    expect(sw.mode).toBe("lenny_thread_override");
    expect(sw.account).toBe("b@example.com");

    // Turn 1 after switch: loopback proxy forwards /v1/chat/completions to gwUrl with X-Syn-Thread-Account: cursor:b@example.com
    seenAccounts.length = 0;
    await client.sendMessage(thread.threadId, { text: "第一轮命中B", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    // Turn 2 with B returning 429: gateway MUST NOT fail over to a@example.com
    failTargetB = true;
    await client.sendMessage(thread.threadId, { text: "第二轮429不切回A", requestId: randomUUID() });
    await expect.poll(async () => (await client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    const httpLogs = fs
      .readFileSync(path.join(dir, "lenny-http.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as {
        lennyGateway: string | null;
        synGatewayUrl: string | null;
        trustedOrigin: string | null;
        status: number;
        xSynAccount: string | null;
        xSynAccountWhy: string | null;
      });
    expect(httpLogs).toHaveLength(2);
    expect(httpLogs[0]!.synGatewayUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(httpLogs[0]!.synGatewayUrl).not.toBe(gwUrl);
    expect(httpLogs[0]!.trustedOrigin).toBe(httpLogs[0]!.synGatewayUrl);
    expect(httpLogs[0]!.lennyGateway).toBe(`${httpLogs[0]!.synGatewayUrl}/v1`);
    expect(httpLogs[0]!.status).toBe(200);
    expect(httpLogs[0]!.xSynAccount).toBe("b%40example.com");
    expect(httpLogs[0]!.xSynAccountWhy).toBe("thread-account-override");

    expect(httpLogs[1]!.status).toBe(429);
    expect(seenAccounts).toEqual(["b@example.com", "b@example.com"]);
  });
});
