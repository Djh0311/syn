import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  buildIsolatedProjectToolsOpeningPrefix,
  buildProjectToolsOpeningPointer,
  openingContext,
} from "../src/kernel/agent/openingContext";
import type { EngineHost } from "../src/kernel/agent/types";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { queryCrossProjectOverview, type CrossProjectReadContext } from "../src/kernel/crossProjectRead";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { computeProjectBusinessFingerprint } from "../src/kernel/harness/businessFingerprint";
import { getProjectHarnessVerifyState } from "../src/kernel/harness/projectVerifyStore";
import {
  isBusinessFileForCloseout,
  isNonBusinessForVerifyFingerprint,
} from "../src/kernel/harness/harnessPathClassifier";
import { screenMorningProject, morningActivityWindow } from "../src/kernel/memory/morningActivity";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import {
  MANAGED_TOOLS_END_MARKER,
  MANAGED_TOOLS_START_MARKER,
  deduplicateCatalogEntriesByOriginKey,
  listProjectDeclaredAutomations,
  listProjectExternalTools,
  maybeBackfillProjectToolsOnChange,
  normalizeStableToolId,
  resolveProjectToolsConfig,
  saveProjectToolsConfig,
  syncProjectToolsDoc,
} from "../src/kernel/harness/projectHarnessTools";
import { ToolboxManager } from "../src/kernel/toolbox";
import { createModuleStorage } from "../src/infra/gateway/moduleStorage";
import { ScheduleClaimStore } from "../src/kernel/scheduleClaims";
import { collectProjectErrorThreads, deriveProjectPanelItems } from "../src/renderer/widgets/ProjectPanel/ProjectPanel";
import type { ThreadWithActivity } from "../src/renderer/store/threadActivityState";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  const env = {
    PATH: process.env.PATH,
    HOME: path.dirname(repoDir),
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  execFileSync("git", ["init", "-b", "main", repoDir], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Wave2 QA"], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "qa@example.invalid"], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "add", "."], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { env, stdio: "ignore" });
}

async function startPeerHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void,
) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handler(req, res, url);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  );
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("Wave 2-A · External Tool Discovery, Independent Backfill & OriginKey Promotion", () => {
  it("resolves per-project config priority (unified config > Harness/legacy defaults), rejects escaping symlinks & AGENTS.md, and enforces default excludes", () => {
    const root = tempDir("w2a-cfg-");
    const dataDir = path.join(root, "data");
    const proj = path.join(root, "project");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(path.join(proj, "tools"), { recursive: true });
    fs.mkdirSync(path.join(proj, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(proj, "custom-bin"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.sh"), "#!/bin/sh\necho secret\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "outside-doc.md"), "# outside\n", "utf8");

    // Create escaping symlinks inside project
    fs.symlinkSync(outsideDir, path.join(proj, "escape-root"));
    fs.symlinkSync(path.join(outsideDir, "outside-doc.md"), path.join(proj, "escape-doc.md"));

    // 1. Default detection: tools/README.md detected when TOOLS.md absent
    fs.writeFileSync(path.join(proj, "tools", "README.md"), "# Tools Readme\n", "utf8");
    const cfgDefault1 = resolveProjectToolsConfig(proj);
    expect(cfgDefault1.explicit).toBe(false);
    expect(cfgDefault1.docRelPath).toBe("tools/README.md");
    expect(cfgDefault1.docExists).toBe(true);
    expect(cfgDefault1.roots).toEqual(["tools", "scripts"]);
    for (const ex of ["node_modules", "tmp", ".cache", "dist", ".git"]) {
      expect(cfgDefault1.exclude).toContain(ex);
    }

    // TOOLS.md takes precedence over tools/README.md when present
    fs.writeFileSync(path.join(proj, "TOOLS.md"), "# TOOLS\n", "utf8");
    const cfgDefault2 = resolveProjectToolsConfig(proj);
    expect(cfgDefault2.docRelPath).toBe("TOOLS.md");

    // 2. Unified config overrides defaults, rejects escaping symlink root/doc & forbidden AGENTS.md
    saveProjectToolsConfig(dataDir, "proj-bad", {
      docRelPath: "AGENTS.md",
      roots: ["custom-bin", "escape-root", "../outside"],
      exclude: ["scratch-dir"],
    });
    const cfgBadDoc = resolveProjectToolsConfig(proj, dataDir, "proj-bad");
    expect(cfgBadDoc.explicit).toBe(true);
    expect(cfgBadDoc.docRelPathInvalid).toBe(true);
    expect(cfgBadDoc.docRelPath).toBe("TOOLS.md"); // AGENTS.md rejected -> fallback
    expect(cfgBadDoc.roots).toEqual(["custom-bin"]); // escaping symlink & ../ rejected
    expect(cfgBadDoc.exclude).toContain("scratch-dir");
    expect(cfgBadDoc.exclude).toContain("node_modules");

    // Escaping symlink docRelPath is also rejected
    saveProjectToolsConfig(dataDir, "proj-escape", {
      docRelPath: "escape-doc.md",
      roots: ["custom-bin"],
    });
    const cfgEscapeDoc = resolveProjectToolsConfig(proj, dataDir, "proj-escape");
    expect(cfgEscapeDoc.docRelPathInvalid).toBe(true);
    expect(cfgEscapeDoc.docRelPath).toBe("TOOLS.md");

    // 3. Valid explicit unified config (saveProjectToolsConfig) overrides defaults
    fs.writeFileSync(path.join(proj, "MY_TOOLS.md"), "# My Tools\n", "utf8");
    saveProjectToolsConfig(dataDir, "proj-1", {
      docRelPath: "MY_TOOLS.md",
      roots: ["tools"],
      exclude: ["vendor-custom"],
    });
    const cfgModule = resolveProjectToolsConfig(proj, dataDir, "proj-1");
    expect(cfgModule.explicit).toBe(true);
    expect(cfgModule.docRelPath).toBe("MY_TOOLS.md");
    expect(cfgModule.docExists).toBe(true);
    expect(cfgModule.roots).toEqual(["tools"]);
    expect(cfgModule.exclude).toContain("vendor-custom");
    expect(cfgModule.exclude).toContain(".cache");
  });

  it("syncProjectToolsDoc updates ONLY managed block, preserves human prose, routes undocumented scripts to 待核候选, skips excluded dirs, and does 0 writes on unchanged second run", () => {
    const root = tempDir("w2a-sync-");
    const dataDir = path.join(root, "data");
    const proj = path.join(root, "proj");
    fs.mkdirSync(path.join(proj, "tools", "node_modules"), { recursive: true });
    fs.mkdirSync(path.join(proj, "tools", "tmp"), { recursive: true });
    fs.mkdirSync(path.join(proj, "tools", ".cache"), { recursive: true });
    fs.mkdirSync(path.join(proj, "tools", "dist"), { recursive: true });

    const agentsBefore = "# AGENTS\nDo not touch this file.\n";
    fs.writeFileSync(path.join(proj, "AGENTS.md"), agentsBefore, "utf8");

    const documentedScript = "#!/usr/bin/env bash\n# 导出当日运营统计报表\necho ok\n";
    const undocumentedScript = "#!/usr/bin/env bash\necho raw\n";
    fs.writeFileSync(path.join(proj, "tools", "export-report.sh"), documentedScript, "utf8");
    fs.writeFileSync(path.join(proj, "tools", "mystery.sh"), undocumentedScript, "utf8");
    // Files inside default excluded dirs must NOT be scanned
    fs.writeFileSync(path.join(proj, "tools", "node_modules", "ignored.js"), "// ignore\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "tmp", "temp.sh"), "# ignore\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", ".cache", "cached.py"), "# ignore\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "dist", "bundle.js"), "// ignore\n", "utf8");

    const humanTop = "# 项目工具手册\n\n人类顶部说明：请保留此段落。\n";
    const humanBottom = "\n人类底部补充：严禁覆盖此段。\n";
    fs.writeFileSync(
      path.join(proj, "TOOLS.md"),
      `${humanTop}\n${MANAGED_TOOLS_START_MARKER}\nold content\n${MANAGED_TOOLS_END_MARKER}${humanBottom}`,
      "utf8",
    );

    const first = syncProjectToolsDoc({
      projectCwd: proj,
      projectId: "proj-alpha",
      machineId: "mach-01",
      dataDir,
    });
    expect(first.changed).toBe(true);
    expect(first.updated).toBe(true);
    expect(first.docRelPath).toBe("TOOLS.md");
    expect(first.addedCount).toBe(2);
    expect(first.removedCount).toBe(0);

    const contentAfterFirst = fs.readFileSync(path.join(proj, "TOOLS.md"), "utf8");
    expect(contentAfterFirst.startsWith(humanTop)).toBe(true);
    expect(contentAfterFirst.endsWith(humanBottom)).toBe(true);
    expect(contentAfterFirst).toContain("导出当日运营统计报表");
    const expectedDocOrigin = `mach-01/proj-alpha/${normalizeStableToolId("tools/export-report.sh")}`;
    const expectedCandOrigin = `mach-01/proj-alpha/${normalizeStableToolId("tools/mystery.sh")}`;
    expect(contentAfterFirst).toContain(`originKey=${expectedDocOrigin}`);
    expect(contentAfterFirst).toContain("### 待核候选");
    expect(contentAfterFirst).toContain(`originKey=${expectedCandOrigin}`);
    expect(contentAfterFirst).toContain("candidate=true");
    // Excluded directories never appear
    expect(contentAfterFirst).not.toContain("ignored.js");
    expect(contentAfterFirst).not.toContain("temp.sh");
    expect(contentAfterFirst).not.toContain("cached.py");
    expect(contentAfterFirst).not.toContain("bundle.js");
    // AGENTS.md and business scripts untouched
    expect(fs.readFileSync(path.join(proj, "AGENTS.md"), "utf8")).toBe(agentsBefore);
    expect(fs.readFileSync(path.join(proj, "tools", "export-report.sh"), "utf8")).toBe(documentedScript);
    expect(fs.readFileSync(path.join(proj, "tools", "mystery.sh"), "utf8")).toBe(undocumentedScript);

    // Second run with no changes -> changed: false, updated: false, 0 disk writes (inode & mtime preserved)
    const statBeforeSecond = fs.statSync(path.join(proj, "TOOLS.md"));
    const second = syncProjectToolsDoc({
      projectCwd: proj,
      projectId: "proj-alpha",
      machineId: "mach-01",
      dataDir,
    });
    expect(second).toEqual({
      changed: false,
      updated: false,
      docRelPath: "TOOLS.md",
      addedCount: 0,
      removedCount: 0,
    });
    const statAfterSecond = fs.statSync(path.join(proj, "TOOLS.md"));
    expect(statAfterSecond.ino).toBe(statBeforeSecond.ino);
    expect(statAfterSecond.mtimeMs).toBe(statBeforeSecond.mtimeMs);
  });

  it("maybeBackfillProjectToolsOnChange executes independently of Harness closeout when a declared tool dir is touched", async () => {
    const f = await fixture();
    const repoDir = path.join(f.root, "repo-independent");
    initGitRepo(repoDir);
    fs.mkdirSync(path.join(repoDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "tools"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "tools", "check.sh"), "#!/bin/sh\n# 健康检查脚本\necho ok\n", "utf8");

    const project = await f.client.createProject({ name: "IndependentBackfill", cwd: repoDir });
    const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "Turn1" });
    const directDb = new IndexDb(f.dataDir);
    onTestFinished(() => directDb.sql.close());
    directDb.sql
      .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
      .run(thread.threadId, "tools/check.sh", "modified", new Date().toISOString());

    await f.message(thread.threadId, "plain");
    await f.done(thread.threadId);
    // Allow async settlement hook to complete
    await new Promise((r) => setTimeout(r, 200));

    // docs/harness/TOOLS.md was backfilled on turn settlement because tools/check.sh was touched
    const toolsMd = path.join(repoDir, "docs", "harness", "TOOLS.md");
    expect(fs.existsSync(toolsMd)).toBe(true);
    expect(fs.readFileSync(toolsMd, "utf8")).toContain("tools/check.sh");
    // Independent of harness closeout: only 1 prompt turn ran (no auto-closeout follow-up triggered)
    const promptCalls = f.calls().filter((c: { method?: string }) => c.method === "session/prompt");
    expect(promptCalls).toHaveLength(1);
    const detail = await f.client.getThreadDetail(thread.threadId);
    expect(detail.thread.status).toBe("idle");
  });

  it("excludes managed project tools doc & legacy .syn/tools.json from closeout classifier, verify fingerprint, and morning activity screening", async () => {
    const root = tempDir("w2a-excl-");
    const dataDir = path.join(root, "data");
    const repo = path.join(root, "repo");
    initGitRepo(repo);

    // Custom managed doc path declared via unified config (saveProjectToolsConfig)
    saveProjectToolsConfig(dataDir, "p-excl", { docRelPath: "CUSTOM_TOOLS.md", roots: ["tools"] });

    // 1. Closeout & verify fingerprint path classifiers
    for (const nonBiz of ["docs/harness/TOOLS.md", "TOOLS.md", "tools/README.md", "scripts/README.md", ".syn/tools.json", "CUSTOM_TOOLS.md"]) {
      expect(isBusinessFileForCloseout(nonBiz, repo, dataDir, "p-excl")).toBe(false);
      expect(isNonBusinessForVerifyFingerprint(nonBiz, repo, dataDir, "p-excl")).toBe(true);
    }
    expect(isBusinessFileForCloseout("src/index.ts", repo, dataDir, "p-excl")).toBe(true);
    expect(isBusinessFileForCloseout("tools/deploy.sh", repo, dataDir, "p-excl")).toBe(true);
    expect(isNonBusinessForVerifyFingerprint("src/index.ts", repo, dataDir, "p-excl")).toBe(false);

    // 2. Real git business fingerprint ignores TOOLS.md, .syn/tools.json, and CUSTOM_TOOLS.md
    const fpBase = computeProjectBusinessFingerprint(repo, dataDir, "p-excl");
    expect(fpBase.available).toBe(true);
    expect(fpBase.worktreeFingerprint).toBeTruthy();

    fs.mkdirSync(path.join(repo, ".syn"), { recursive: true });
    fs.writeFileSync(path.join(repo, "TOOLS.md"), "# updated tools\n", "utf8");
    fs.writeFileSync(path.join(repo, "CUSTOM_TOOLS.md"), "# custom managed tools\n", "utf8");
    fs.writeFileSync(
      path.join(repo, ".syn", "tools.json"),
      JSON.stringify({ docRelPath: "CUSTOM_TOOLS.md", roots: ["tools"], exclude: ["extra"] }),
      "utf8",
    );
    const fpAfterToolsDocEdit = computeProjectBusinessFingerprint(repo, dataDir, "p-excl");
    expect(fpAfterToolsDocEdit.worktreeFingerprint).toBe(fpBase.worktreeFingerprint);

    // Changing actual business code MUST change fingerprint
    fs.writeFileSync(path.join(repo, "src", "index.ts"), "export const v = 2;\n", "utf8");
    const fpAfterCodeEdit = computeProjectBusinessFingerprint(repo, dataDir, "p-excl");
    expect(fpAfterCodeEdit.worktreeFingerprint).not.toBe(fpBase.worktreeFingerprint);

    // 3. screenMorningProject ignores TOOLS.md / tools/README.md / .syn/tools.json edits inside activity window
    const screenProj = path.join(root, "screen-proj");
    fs.mkdirSync(path.join(screenProj, "tools"), { recursive: true });
    fs.mkdirSync(path.join(screenProj, ".syn"), { recursive: true });
    const window = morningActivityWindow("2026-12-25"); // yesterday = 2026-12-24 Asia/Shanghai
    const insideWindowTime = new Date(window.startMs + 3_600_000);
    for (const rel of ["TOOLS.md", "tools/README.md", ".syn/tools.json"]) {
      const abs = path.join(screenProj, rel);
      fs.writeFileSync(abs, "updated yesterday\n", "utf8");
      fs.utimesSync(abs, insideWindowTime, insideWindowTime);
    }

    const screenResult1 = await screenMorningProject(
      {
        window,
        missingSources: [],
        decisions: { schemaVersion: 1, updatedAt: new Date().toISOString(), receipts: {} },
        readLocal: () => [],
      },
      "node-1",
      { projectId: "p-screen", name: "ScreenProj", cwd: screenProj, machineId: "mach-1" },
      [],
    );
    expect(screenResult1.files.changed).toBe(false);
    expect(screenResult1.files.recentPaths).toEqual([]);

    // Adding a real delivery file inside window triggers files.changed === true
    fs.mkdirSync(path.join(screenProj, "src"), { recursive: true });
    const realDelivery = path.join(screenProj, "src", "feature.ts");
    fs.writeFileSync(realDelivery, "export const ok = true;\n", "utf8");
    fs.utimesSync(realDelivery, insideWindowTime, insideWindowTime);
    const screenResult2 = await screenMorningProject(
      {
        window,
        missingSources: [],
        decisions: { schemaVersion: 1, updatedAt: new Date().toISOString(), receipts: {} },
        readLocal: () => [],
      },
      "node-1",
      { projectId: "p-screen", name: "ScreenProj", cwd: screenProj, machineId: "mach-1" },
      [],
    );
    expect(screenResult2.files.changed).toBe(true);
    expect(screenResult2.files.recentPaths).toContain("src/feature.ts");
  });

  it("openingContext injects 1-line external tools pointer on first turn for main & normal subagent (no body, independent of plan), and pure-labor helper only uses isolated copy", async () => {
    const root = tempDir("w2a-open-");
    const dataDir = path.join(root, "data");
    const hostProj = path.join(root, "host-project");
    fs.mkdirSync(hostProj, { recursive: true });
    fs.writeFileSync(
      path.join(hostProj, "TOOLS.md"),
      "# Secret Body\nDO_NOT_INJECT_THIS_BODY_CONTENT\n- `tools/a.sh` — helper\n",
      "utf8",
    );

    const nowIso = new Date().toISOString();
    const projectRecord: P.ProjectRecord = {
      projectId: "proj-open",
      machineId: "mach-open",
      name: "OpenProj",
      cwd: hostProj,
      archived: false,
      isSystem: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const mainThread: P.ThreadRecord = {
      threadId: "t-main",
      projectId: projectRecord.projectId,
      title: "Main",
      entryId: "mock",
      acpSessionId: null,
      status: "idle",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      lastActivityAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const subThread: P.ThreadRecord = {
      ...mainThread,
      threadId: "t-sub",
      title: "Subagent",
      parentThreadId: "t-main",
    };

    const transcripts = new Map<string, P.TranscriptItem[]>([
      ["t-main", []],
      ["t-sub", []],
      ["t-labor-yes", []],
      ["t-labor-no", []],
    ]);

    const fakeHost = {
      dir: dataDir,
      db: {
        project: (id: string) => {
          if (id === projectRecord.projectId) return projectRecord;
          throw Object.assign(new Error("not found"), { status: 404 });
        },
        getThreadBootstrapContext: () => undefined,
      },
      store: {
        read: (tid: string) => transcripts.get(tid) ?? [],
      },
      meta: {
        hasHarnessOpeningApplied: () => false,
        getAccountOverride: () => undefined,
        read: () => ({
          projects: {},
          threads: {
            "t-sub": { parentThreadId: "t-main" },
          },
        }),
      },
      getStartupContextProvider: () => undefined,
    } as unknown as EngineHost;

    // 1. Main thread first turn: gets 1-line pointer, no doc body, even without docs/harness/plan.md
    const mainCtx = await openingContext(fakeHost, mainThread, { id: "mock", capabilities: {} } as never, false);
    expect(mainCtx.harnessOpening).toBeNull();
    const mainPointer = mainCtx.prefixParts.find((p) => p.includes("Syn 项目工具索引"));
    expect(mainPointer).toBe("[Syn 项目工具索引（仅首轮只读定位提示，需要时按需读取，勿预展开）] TOOLS.md");
    expect(mainCtx.prefixParts.join("\n")).not.toContain("DO_NOT_INJECT_THIS_BODY_CONTENT");

    // 2. Normal subagent first turn: ALSO gets 1-line pointer (unlike harness plan which skips subagents)
    const subCtx = await openingContext(fakeHost, subThread, { id: "mock", capabilities: {} } as never, false);
    expect(subCtx.harnessOpening).toBeNull();
    const subPointer = subCtx.prefixParts.find((p) => p.includes("Syn 项目工具索引"));
    expect(subPointer).toBe("[Syn 项目工具索引（仅首轮只读定位提示，需要时按需读取，勿预展开）] TOOLS.md");
    expect(subCtx.prefixParts.join("\n")).not.toContain("DO_NOT_INJECT_THIS_BODY_CONTENT");

    // 3. Second turn (after assistant reply): no pointer
    transcripts.set("t-main", [
      { type: "assistant", itemId: "a1", threadId: "t-main", createdAt: nowIso, text: "done" },
    ]);
    expect(buildProjectToolsOpeningPointer(fakeHost, mainThread)).toBeNull();

    // 4. Pure-labor isolated worktree helper:
    // Case A: isolated worktree HAS tools/README.md -> returns ONLY relative path, no host path or body
    const laborRoot = path.join(dataDir, "runtime", "labor");
    const laborWorkYes = path.join(laborRoot, "ws-yes", "work");
    fs.mkdirSync(path.join(laborWorkYes, "tools"), { recursive: true });
    fs.writeFileSync(path.join(laborWorkYes, "tools", "README.md"), "ISOLATED_BODY_SECRET\n", "utf8");
    fs.writeFileSync(
      path.join(laborRoot, `${createHash("sha256").update("t-labor-yes").digest("hex")}.json`),
      JSON.stringify({ workspace: { folder: "ws-yes" } }),
      "utf8",
    );
    const laborYesPrefix = buildIsolatedProjectToolsOpeningPrefix(
      fakeHost,
      { ...mainThread, threadId: "t-labor-yes" },
      {},
      false,
    );
    expect(laborYesPrefix).toEqual(["[Syn 项目工具索引（仅首轮只读定位提示，需要时按需读取，勿预展开）] tools/README.md"]);
    expect(laborYesPrefix[0]).not.toContain(hostProj);
    expect(laborYesPrefix[0]).not.toContain(laborWorkYes);
    expect(laborYesPrefix[0]).not.toContain("ISOLATED_BODY_SECRET");

    // Case B: isolated worktree does NOT have any tools doc (even though hostProj has TOOLS.md) -> returns []
    const laborWorkNo = path.join(laborRoot, "ws-no", "work");
    fs.mkdirSync(laborWorkNo, { recursive: true });
    fs.writeFileSync(
      path.join(laborRoot, `${createHash("sha256").update("t-labor-no").digest("hex")}.json`),
      JSON.stringify({ workspace: { folder: "ws-no" } }),
      "utf8",
    );
    const laborNoPrefix = buildIsolatedProjectToolsOpeningPrefix(
      fakeHost,
      { ...mainThread, threadId: "t-labor-no" },
      {},
      false,
    );
    expect(laborNoPrefix).toEqual([]);
  });

  it("originKey promotion & deduplication: formal toolbox wins over project_doc even when faulty/error; missing promotedTo marks doc unavailable", async () => {
    const root = tempDir("w2a-dedup-");
    const dbDir = path.join(root, "db");
    const projDir = path.join(root, "proj");
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const db = new IndexDb(dbDir);
    onTestFinished(() => db.sql.close());

    const proj = db.createProject("mach-x", "DedupProj", projDir);
    const okOrigin = `mach-x/${proj.projectId}/tools-good-sh`;
    const faultyOrigin = `mach-x/${proj.projectId}/tools-faulty-sh`;
    const missingPromotedOrigin = `mach-x/${proj.projectId}/tools-missing-formal-sh`;

    // Write project TOOLS.md declaring 3 scripts
    fs.writeFileSync(
      path.join(projDir, "TOOLS.md"),
      [
        "# 工具清单",
        `- \`tools/good.sh\` — 旧脚本 good <!-- syn-tool originKey=${okOrigin} entry=tools/good.sh -->`,
        `- \`tools/faulty.sh\` — 旧脚本 faulty <!-- syn-tool originKey=${faultyOrigin} entry=tools/faulty.sh -->`,
        `- \`tools/missing-formal.sh\` — 已晋升但正式入口丢失 <!-- syn-tool originKey=${missingPromotedOrigin} entry=tools/missing-formal.sh promotedTo=tool-vanished -->`,
      ].join("\n"),
      "utf8",
    );

    // Persist real SQLite toolbox_items with origin_key
    const goodTool = db.createTool({
      name: "Formal Good Tool",
      purpose: "正式版 good",
      kind: "oneshot",
      command: "echo good",
      cwd: projDir,
      projectId: proj.projectId,
      originKey: okOrigin,
      status: "stopped",
    });
    const faultyTool = db.createTool({
      name: "Formal Faulty Tool",
      purpose: "正式版 faulty",
      kind: "oneshot",
      command: "exit 1",
      cwd: projDir,
      projectId: proj.projectId,
      originKey: faultyOrigin,
      status: "error",
      errorMessage: "dependency binary missing",
    });

    // Verify SQLite roundtrip of originKey
    const storedTools = db.tools();
    expect(storedTools.find((t) => t.toolId === goodTool.toolId)?.originKey).toBe(okOrigin);
    expect(storedTools.find((t) => t.toolId === faultyTool.toolId)?.originKey).toBe(faultyOrigin);

    // Build unified capability catalog
    const catalog = await buildCapabilityCatalog(
      {
        localNodeId: "local",
        localMachine: "mach-x",
        localMachineId: "mach-x",
        dataDir: dbDir,
        listCapabilities: () => [],
        listTools: () => db.tools(),
        listProjects: () => db.projects(),
      },
      { kind: "tool" },
    );

    // 1. Good formal tool wins over project_doc
    const goodMatches = catalog.items.filter((i) => i.originKey === okOrigin);
    expect(goodMatches).toHaveLength(1);
    expect(goodMatches[0]!.source).toBe("toolbox");
    expect(goodMatches[0]!.available).toBe(true);

    // 2. Faulty formal tool STILL wins and stays unavailable (never falls back to project_doc!)
    const faultyMatches = catalog.items.filter((i) => i.originKey === faultyOrigin);
    expect(faultyMatches).toHaveLength(1);
    expect(faultyMatches[0]!.source).toBe("toolbox");
    expect(faultyMatches[0]!.available).toBe(false);
    expect(faultyMatches[0]!.unavailableReason).toContain("dependency binary missing");

    // 3. project_doc with promotedTo pointing to missing formal entry is marked available: false
    const missingMatches = catalog.items.filter((i) => i.originKey === missingPromotedOrigin);
    expect(missingMatches).toHaveLength(1);
    expect(missingMatches[0]!.source).toBe("project_doc");
    expect(missingMatches[0]!.available).toBe(false);
    expect(missingMatches[0]!.callable).toBe(false);
    expect(missingMatches[0]!.unavailableReason).toContain("tool-vanished");

    // Direct unit check on deduplicateCatalogEntriesByOriginKey with synthetic promotedTo pointing to faulty formal tool
    const directDedup = deduplicateCatalogEntriesByOriginKey([
      {
        id: "tool:formal-err",
        invokeCapabilityId: "run_tool",
        node: "local",
        machine: "mach-x",
        toolKey: "formal-err",
        kind: "tool",
        moduleId: "toolbox",
        title: "Formal Err",
        description: "broken",
        mutating: true,
        permission: "normal",
        available: false,
        unavailableReason: "crashed",
        source: "toolbox",
        tags: [],
      },
      {
        id: "project-tool:p1:old-script",
        invokeCapabilityId: "list_capability_catalog",
        node: "local",
        machine: "mach-x",
        projectId: "p1",
        toolKey: "old-script",
        originKey: "mach-x/p1/old-script",
        promotedTo: "formal-err",
        kind: "tool",
        moduleId: "toolbox",
        title: "old-script",
        description: "legacy",
        mutating: false,
        permission: "normal",
        available: true,
        callable: false,
        source: "project_doc",
        tags: [],
      },
    ]);
    expect(directDedup).toHaveLength(1);
    expect(directDedup[0]!.id).toBe("tool:formal-err");
    expect(directDedup[0]!.available).toBe(false);
  });

  it("P0-01: intra-project symlinks TOOLS.md -> AGENTS.md and TOOLS.md -> tools/run.sh cause 0 writes on backfill", () => {
    const root = tempDir("w2a-p0-01-");
    const dataDir = path.join(root, "data");

    // Case 1: TOOLS.md -> AGENTS.md
    const projAgents = path.join(root, "proj-agents-sym");
    fs.mkdirSync(path.join(projAgents, "tools"), { recursive: true });
    const agentsText = "# AGENTS\nSacred rule file — must never be overwritten.\n";
    fs.writeFileSync(path.join(projAgents, "AGENTS.md"), agentsText, "utf8");
    fs.writeFileSync(path.join(projAgents, "tools", "run.sh"), "#!/bin/sh\n# Run task\necho ok\n", "utf8");
    fs.symlinkSync("AGENTS.md", path.join(projAgents, "TOOLS.md"));
    const agentsStatBefore = fs.statSync(path.join(projAgents, "AGENTS.md"));

    const res1 = syncProjectToolsDoc({
      projectCwd: projAgents,
      projectId: "proj-agents-sym",
      machineId: "mach-01",
      dataDir,
    });
    expect(res1).toEqual({ changed: false, updated: false, addedCount: 0, removedCount: 0 });
    expect(fs.lstatSync(path.join(projAgents, "TOOLS.md")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(projAgents, "AGENTS.md"), "utf8")).toBe(agentsText);
    const agentsStatAfter = fs.statSync(path.join(projAgents, "AGENTS.md"));
    expect(agentsStatAfter.ino).toBe(agentsStatBefore.ino);
    expect(agentsStatAfter.mtimeMs).toBe(agentsStatBefore.mtimeMs);

    // Case 2: TOOLS.md -> tools/run.sh
    const projScript = path.join(root, "proj-script-sym");
    fs.mkdirSync(path.join(projScript, "tools"), { recursive: true });
    const scriptText = "#!/bin/sh\n# Critical executable script\necho run\n";
    fs.writeFileSync(path.join(projScript, "tools", "run.sh"), scriptText, "utf8");
    fs.symlinkSync("tools/run.sh", path.join(projScript, "TOOLS.md"));
    const scriptStatBefore = fs.statSync(path.join(projScript, "tools", "run.sh"));

    const res2 = syncProjectToolsDoc({
      projectCwd: projScript,
      projectId: "proj-script-sym",
      machineId: "mach-01",
      dataDir,
    });
    expect(res2).toEqual({ changed: false, updated: false, addedCount: 0, removedCount: 0 });
    expect(fs.lstatSync(path.join(projScript, "TOOLS.md")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(projScript, "tools", "run.sh"), "utf8")).toBe(scriptText);
    const scriptStatAfter = fs.statSync(path.join(projScript, "tools", "run.sh"));
    expect(scriptStatAfter.ino).toBe(scriptStatBefore.ino);
    expect(scriptStatAfter.mtimeMs).toBe(scriptStatBefore.mtimeMs);
  });

  it("P1-01: maybeBackfillProjectToolsOnChange skips read-only/plan turns, isolated pure-labor turns, worktree turns, and untouched turns (0 writes to main project.cwd)", () => {
    const root = tempDir("w2a-p1-01-");
    const dataDir = path.join(root, "data");
    const mainProjDir = path.join(root, "main-proj");
    const worktreeDir = path.join(root, "wt-proj");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(mainProjDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(mainProjDir, "tools"), { recursive: true });
    fs.mkdirSync(path.join(worktreeDir, "tools"), { recursive: true });
    fs.writeFileSync(path.join(mainProjDir, "tools", "build.sh"), "#!/bin/sh\n# Build app\necho ok\n", "utf8");

    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("mach-01", "GuardProj", mainProjDir);
    const nowIso = new Date().toISOString();

    const makeThread = (threadId: string, touchTool = true): P.ThreadRecord => {
      const th = db.createThread(proj.projectId, "mock", threadId);
      if (touchTool) {
        db.sql
          .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
          .run(th.threadId, "tools/build.sh", "modified", nowIso);
      }
      return th;
    };

    const tPlan = makeThread("t-plan");
    const tLaborFlag = makeThread("t-labor-flag");
    const tWorktree = makeThread("t-worktree");
    const tUntouched = makeThread("t-untouched", false);
    const tNormal = makeThread("t-normal");

    const metaThreads: Record<string, Record<string, unknown>> = {
      [tWorktree.threadId]: { worktree: { path: worktreeDir, branch: "feat/x" } },
    };

    const fakeHost = {
      dir: dataDir,
      db,
      meta: { read: () => ({ threads: metaThreads, projects: {} }) },
      sessions: new Map(),
    } as unknown as EngineHost;

    // 1. Plan / read-only turns
    const rPlan = maybeBackfillProjectToolsOnChange(fakeHost, tPlan, "ok", { isReadOnlyOrPlan: true });
    expect(rPlan.updated).toBe(false);

    // 2. Isolated pure-labor turns
    const rLaborFlag = maybeBackfillProjectToolsOnChange(fakeHost, tLaborFlag, "ok", { isIsolatedOrPureLabor: true });
    expect(rLaborFlag.updated).toBe(false);

    // 3. Worktree turns
    const rWorktreeMeta = maybeBackfillProjectToolsOnChange(fakeHost, tWorktree, "ok");
    expect(rWorktreeMeta.updated).toBe(false);

    // 4. Turn that did not touch any declared tool root
    const rUntouched = maybeBackfillProjectToolsOnChange(fakeHost, tUntouched, "ok");
    expect(rUntouched.updated).toBe(false);

    // Zero writes to main project.cwd
    const harnessToolsMd = path.join(mainProjDir, "docs", "harness", "TOOLS.md");
    expect(fs.existsSync(harnessToolsMd)).toBe(false);
    expect(fs.existsSync(path.join(mainProjDir, "TOOLS.md"))).toBe(false);

    // Control: normal writable turn touching tools/ DOES backfill docs/harness/TOOLS.md
    const rNormal = maybeBackfillProjectToolsOnChange(fakeHost, tNormal, "ok");
    expect(rNormal.updated).toBe(true);
    expect(fs.existsSync(harnessToolsMd)).toBe(true);
  });

  it("P1-02: custom indexes/tools.md is excluded across closeout, businessFingerprint & morningActivity, while invalid non-.md src/main.ts is NOT excluded", async () => {
    const root = tempDir("w2a-p1-02-");
    const dataDir = path.join(root, "data");
    const window = morningActivityWindow("2026-12-25");
    const insideWindowTime = new Date(window.startMs + 3_600_000);

    // Repo A: valid custom nested markdown doc indexes/tools.md via unified config
    const repoValid = path.join(root, "repo-valid");
    initGitRepo(repoValid);
    fs.mkdirSync(path.join(repoValid, "indexes"), { recursive: true });
    saveProjectToolsConfig(dataDir, "p-valid", { docRelPath: "indexes/tools.md", roots: ["tools"] });

    expect(isBusinessFileForCloseout("indexes/tools.md", repoValid, dataDir, "p-valid")).toBe(false);
    expect(isNonBusinessForVerifyFingerprint("indexes/tools.md", repoValid, dataDir, "p-valid")).toBe(true);

    const fpValidBefore = computeProjectBusinessFingerprint(repoValid, dataDir, "p-valid");
    const customDocAbs = path.join(repoValid, "indexes", "tools.md");
    fs.writeFileSync(customDocAbs, "# Nested custom tools index\n", "utf8");
    fs.utimesSync(customDocAbs, insideWindowTime, insideWindowTime);
    const fpValidAfter = computeProjectBusinessFingerprint(repoValid, dataDir, "p-valid");
    expect(fpValidAfter.worktreeFingerprint).toBe(fpValidBefore.worktreeFingerprint);

    const screenValid = await screenMorningProject(
      {
        window,
        missingSources: [],
        decisions: { schemaVersion: 1, updatedAt: new Date().toISOString(), receipts: {} },
        readLocal: () => [],
        dataDir,
      },
      "node-1",
      { projectId: "p-valid", name: "ValidCustom", cwd: repoValid, machineId: "mach-1" },
      [],
    );
    expect(screenValid.files.changed).toBe(false);
    expect(screenValid.files.recentPaths).not.toContain("indexes/tools.md");

    // Repo B: invalid non-.md docRelPath "src/main.ts" MUST NOT be excluded!
    const repoInvalid = path.join(root, "repo-invalid");
    initGitRepo(repoInvalid);
    saveProjectToolsConfig(dataDir, "p-invalid", { docRelPath: "src/main.ts", roots: ["tools"] });
    const cfgInvalid = resolveProjectToolsConfig(repoInvalid, dataDir, "p-invalid");
    expect(cfgInvalid.docRelPathInvalid).toBe(true);

    expect(isBusinessFileForCloseout("src/main.ts", repoInvalid, dataDir, "p-invalid")).toBe(true);
    expect(isNonBusinessForVerifyFingerprint("src/main.ts", repoInvalid, dataDir, "p-invalid")).toBe(false);

    const fpInvalidBefore = computeProjectBusinessFingerprint(repoInvalid, dataDir, "p-invalid");
    const mainTsAbs = path.join(repoInvalid, "src", "main.ts");
    fs.writeFileSync(mainTsAbs, "export const app = 42;\n", "utf8");
    fs.utimesSync(mainTsAbs, insideWindowTime, insideWindowTime);
    const fpInvalidAfter = computeProjectBusinessFingerprint(repoInvalid, dataDir, "p-invalid");
    expect(fpInvalidAfter.worktreeFingerprint).not.toBe(fpInvalidBefore.worktreeFingerprint);

    const screenInvalid = await screenMorningProject(
      {
        window,
        missingSources: [],
        decisions: { schemaVersion: 1, updatedAt: new Date().toISOString(), receipts: {} },
        readLocal: () => [],
        dataDir,
      },
      "node-1",
      { projectId: "p-invalid", name: "InvalidCustom", cwd: repoInvalid, machineId: "mach-1" },
      [],
    );
    expect(screenInvalid.files.changed).toBe(true);
    expect(screenInvalid.files.recentPaths).toContain("src/main.ts");

    // Repo C: module-level saveProjectToolsConfig(dataDir, projectId, { docRelPath: "indexes/tools.md" })
    // is respected by computeProjectBusinessFingerprint & getProjectHarnessVerifyState
    const modDataDir = path.join(root, "mod-data");
    const repoMod = path.join(root, "repo-mod");
    initGitRepo(repoMod);
    fs.mkdirSync(path.join(repoMod, "indexes"), { recursive: true });
    saveProjectToolsConfig(modDataDir, "p-mod-verify", {
      docRelPath: "indexes/tools.md",
      roots: ["tools"],
    });
    const fpModBefore = computeProjectBusinessFingerprint(repoMod, modDataDir, "p-mod-verify");
    const verifyStateBefore = getProjectHarnessVerifyState(modDataDir, "p-mod-verify", repoMod);
    expect(verifyStateBefore.currentWorktreeFingerprint).toBe(fpModBefore.worktreeFingerprint);

    fs.writeFileSync(path.join(repoMod, "indexes", "tools.md"), "# Module-configured tools doc\n", "utf8");
    const fpModAfter = computeProjectBusinessFingerprint(repoMod, modDataDir, "p-mod-verify");
    const verifyStateAfter = getProjectHarnessVerifyState(modDataDir, "p-mod-verify", repoMod);
    expect(fpModAfter.worktreeFingerprint).toBe(fpModBefore.worktreeFingerprint);
    expect(verifyStateAfter.currentWorktreeFingerprint).toBe(verifyStateBefore.currentWorktreeFingerprint);
  });

  it("P1-04: tools/a-b.sh, tools/a_b.sh, tools/a/b.sh, and case-variant tools/Run.sh vs tools/run.sh produce distinct originKeys", () => {
    const root = tempDir("w2a-p1-04-");
    const dataDir = path.join(root, "data");
    const proj = path.join(root, "proj");
    fs.mkdirSync(path.join(proj, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(proj, "tools", "a"), { recursive: true });
    fs.writeFileSync(path.join(proj, "tools", "a-b.sh"), "#!/bin/sh\n# Script hyphen\necho 1\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "a_b.sh"), "#!/bin/sh\n# Script underscore\necho 2\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "a", "b.sh"), "#!/bin/sh\n# Script nested\necho 3\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "Run.sh"), "#!/bin/sh\n# Uppercase run\necho 4\n", "utf8");
    fs.writeFileSync(path.join(proj, "tools", "run.sh"), "#!/bin/sh\n# Lowercase run\necho 5\n", "utf8");

    expect(normalizeStableToolId("tools/export-report.sh")).toBe("tools--export-report.sh");
    const ids = [
      normalizeStableToolId("tools/a-b.sh"),
      normalizeStableToolId("tools/a_b.sh"),
      normalizeStableToolId("tools/a/b.sh"),
      normalizeStableToolId("tools/Run.sh"),
      normalizeStableToolId("tools/run.sh"),
    ];
    expect(new Set(ids).size).toBe(5);

    const syncRes = syncProjectToolsDoc({
      projectCwd: proj,
      projectId: "proj-distinct",
      machineId: "mach-01",
      dataDir,
    });
    expect(syncRes.updated).toBe(true);

    const parsed = listProjectExternalTools({
      machineId: "mach-01",
      projects: [{ projectId: "proj-distinct", name: "DistinctProj", cwd: proj }],
      dataDir,
    });
    expect(parsed.map((t) => t.entryRelPath).sort()).toEqual([
      "tools/Run.sh",
      "tools/a-b.sh",
      "tools/a/b.sh",
      "tools/a_b.sh",
      "tools/run.sh",
    ]);
    expect(new Set(parsed.map((t) => t.originKey)).size).toBe(5);
  });

  it("P1-03: real ToolboxManager.create with originKey writes promotedTo into managed docs/harness/TOOLS.md, and Q3 with projectId filter keeps global promoted item shadowing old script even when faulty or deleted", async () => {
    const root = tempDir("w2a-p1-03-");
    const dataDir = path.join(root, "data");
    const projDir = path.join(root, "proj");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "tools"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "tools", "deploy.sh"), "#!/bin/sh\n# 部署工具脚本\necho deploy\n", "utf8");

    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("mach-p103", "PromoteProj", projDir);

    // Backfill docs/harness/TOOLS.md with NO pre-filled promotedTo
    const syncRes = syncProjectToolsDoc({
      projectCwd: projDir,
      projectId: proj.projectId,
      machineId: "mach-p103",
      dataDir,
    });
    expect(syncRes.updated).toBe(true);
    const toolsMdPath = path.join(projDir, "docs", "harness", "TOOLS.md");
    expect(fs.readFileSync(toolsMdPath, "utf8")).not.toContain("promotedTo=");

    const originKey = `mach-p103/${proj.projectId}/${normalizeStableToolId("tools/deploy.sh")}`;

    // Real ToolboxManager.create as a GLOBAL tool (projectId: null) carrying originKey
    const bus = new EventBus(() => {});
    const registry = new ModuleRegistry();
    const toolbox = new ToolboxManager(db, bus, dataDir, registry, true);
    onTestFinished(() => toolbox.dispose());

    const created = toolbox.create({
      name: "Global Promoted Deploy",
      purpose: "全局正式部署入口",
      kind: "oneshot",
      command: "echo promoted-deploy",
      cwd: projDir,
      projectId: null,
      originKey,
    });

    // Managed TOOLS.md was automatically updated with promotedTo=toolbox:<toolId>
    const docAfterPromote = fs.readFileSync(toolsMdPath, "utf8");
    expect(docAfterPromote).toContain(`promotedTo=toolbox:${created.toolId}`);

    const readCtx: CrossProjectReadContext = {
      dir: dataDir,
      machine: { machineId: "mach-p103", hostname: "host", displayName: "Host", osKind: "linux" },
      db,
      engine: { meta: { read: () => ({}), project: (p) => p, thread: (t) => t } },
      nodeConfigs: () => [{ nodeId: "local", label: "Host", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      lastNodeStatus: [],
    };

    // Case 1: Promoted global toolbox item is FAULTY -> Q3 filtered by projectId STILL shadows old script!
    db.updateTool(created.toolId, { status: "error", errorMessage: "missing deploy key" });
    const resFaulty = await queryCrossProjectOverview(readCtx, {
      questions: ["tools"],
      projectId: proj.projectId,
      includeRemoteNodes: false,
    });
    const faultyMatches = resFaulty.tools!.items.filter((t) => t.originKey === originKey);
    expect(faultyMatches).toHaveLength(1);
    expect(faultyMatches[0]!.source).toBe("toolbox");
    expect(faultyMatches[0]!.available).toBe(false);
    expect(faultyMatches[0]!.unavailableReason).toContain("missing deploy key");

    // Case 2: Promoted global toolbox item is DELETED -> old project_doc entry STILL cannot resurrect as available!
    await toolbox.delete(created.toolId);
    const resDeleted = await queryCrossProjectOverview(readCtx, {
      questions: ["tools"],
      projectId: proj.projectId,
      includeRemoteNodes: false,
    });
    const deletedMatches = resDeleted.tools!.items.filter((t) => t.originKey === originKey);
    expect(deletedMatches).toHaveLength(1);
    expect(deletedMatches[0]!.source).toBe("project_doc");
    expect(deletedMatches[0]!.available).toBe(false);
    expect(deletedMatches[0]!.callable).toBe(false);
    expect(deletedMatches[0]!.unavailableReason).toContain(created.toolId);

    // Case 3: Human-written bullet above managed block + promotedTo inside managed block preserves promotedTo & keeps available: false
    const currentToolsDoc = fs.readFileSync(toolsMdPath, "utf8");
    fs.writeFileSync(
      toolsMdPath,
      `# 人工工具列表\n\n- \`tools/deploy.sh\` — 人工手写部署说明\n\n${currentToolsDoc}`,
      "utf8",
    );
    const parsedMerged = listProjectExternalTools({
      machineId: "mach-p103",
      projects: [{ projectId: proj.projectId, name: proj.name, cwd: projDir }],
      dataDir,
    });
    const mergedDeploy = parsedMerged.find((t) => t.originKey === originKey);
    expect(mergedDeploy?.promotedTo).toBe(`toolbox:${created.toolId}`);

    const resHumanPlusManaged = await queryCrossProjectOverview(readCtx, {
      questions: ["tools"],
      projectId: proj.projectId,
      includeRemoteNodes: false,
    });
    const mergedMatches = resHumanPlusManaged.tools!.items.filter((t) => t.originKey === originKey);
    expect(mergedMatches).toHaveLength(1);
    expect(mergedMatches[0]!.source).toBe("project_doc");
    expect(mergedMatches[0]!.available).toBe(false);
    expect(mergedMatches[0]!.callable).toBe(false);
    expect(mergedMatches[0]!.unavailableReason).toContain(created.toolId);
  });

  it("P1-05: doc mtime alone never yields recentEvidenceStatus='observed' (lastRunAt=null, status='unknown') and ### 待核候选 items have available=false", async () => {
    const root = tempDir("w2a-p1-05-");
    const dataDir = path.join(root, "data");
    const projDir = path.join(root, "proj");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "tools"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "tools", "documented.sh"), "#!/bin/sh\n# 有文档但无运行证据\necho ok\n", "utf8");
    fs.writeFileSync(path.join(projDir, "tools", "unverified.sh"), "#!/bin/sh\necho raw\n", "utf8");

    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("mach-p105", "EvidenceProj", projDir);

    syncProjectToolsDoc({
      projectCwd: projDir,
      projectId: proj.projectId,
      machineId: "mach-p105",
      dataDir,
    });
    // Touch docs/harness/TOOLS.md to a fresh mtime right now
    const now = new Date();
    fs.utimesSync(path.join(projDir, "docs", "harness", "TOOLS.md"), now, now);

    // 1. Cross-project Q3 check
    const overview = await queryCrossProjectOverview(
      {
        dir: dataDir,
        machine: { machineId: "mach-p105", hostname: "host", displayName: "Host", osKind: "linux" },
        db,
        engine: { meta: { read: () => ({}), project: (p) => p, thread: (t) => t } },
        nodeConfigs: () => [{ nodeId: "local", label: "Host", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
        lastNodeStatus: [],
      },
      { questions: ["tools"], includeRemoteNodes: false },
    );

    const docItem = overview.tools!.items.find((t) => t.entryRelPath === "tools/documented.sh")!;
    expect(docItem).toBeTruthy();
    expect(docItem.available).toBe(true);
    expect(docItem.recentEvidenceStatus).toBe("unknown");
    expect(docItem.lastRunAt).toBeNull();

    const candItem = overview.tools!.items.find((t) => t.entryRelPath === "tools/unverified.sh")!;
    expect(candItem).toBeTruthy();
    expect(candItem.available).toBe(false);
    expect(candItem.recentEvidenceStatus).toBe("unknown");
    expect(candItem.lastRunAt).toBeNull();

    // 2. Unified capability catalog also marks ### 待核候选 item available: false
    const catalog = await buildCapabilityCatalog(
      {
        localNodeId: "local",
        localMachine: "mach-p105",
        localMachineId: "mach-p105",
        dataDir,
        listCapabilities: () => [],
        listTools: () => db.tools(),
        listProjects: () => db.projects(),
      },
      { kind: "tool" },
    );
    const catCand = catalog.items.find((i) => i.entryRelPath === "tools/unverified.sh")!;
    expect(catCand).toBeTruthy();
    expect(catCand.available).toBe(false);
  });
});

describe("Wave 2-B · Cross-Project 4-Question Layered Read API & ProjectPanel Error Visibility", () => {
  it("serves Q1–Q4 via real HTTP & get_cross_project_overview capability (L1 summary vs L2 detail, archive filter, artifact health, originKey dedup)", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const machineId = (await f.client.health()).machine.machineId;
    const directDb = new IndexDb(f.dataDir);
    onTestFinished(() => directDb.sql.close());

    // Project 1: Software project (with docs/harness/plan.md, TOOLS.md, declared automations, fresh/stale/missing/unknown artifacts)
    const swDir = path.join(f.root, "proj-sw");
    fs.mkdirSync(path.join(swDir, "docs", "harness"), { recursive: true });
    fs.mkdirSync(path.join(swDir, "reports"), { recursive: true });
    fs.writeFileSync(path.join(swDir, "package.json"), JSON.stringify({ name: "sw-app" }), "utf8");
    fs.writeFileSync(
      path.join(swDir, "docs", "harness", "plan.md"),
      "# Plan\n\n## 当前阶段\n\nWave 2 QA\n\n## 待办清单\n\n- [在做] 联调验收\n",
      "utf8",
    );
    // Fresh artifact (ok) & old artifact (stale)
    fs.writeFileSync(path.join(swDir, "reports", "daily.md"), "fresh\n", "utf8");
    const staleArtifact = path.join(swDir, "reports", "old.md");
    fs.writeFileSync(staleArtifact, "stale\n", "utf8");
    const oldTime = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(staleArtifact, oldTime, oldTime);

    const swProj = await f.client.createProject({ name: "SoftwareProj", cwd: swDir });

    const promotedOrigin = `${machineId}/${swProj.projectId}/tools-sync-sh`;
    fs.writeFileSync(
      path.join(swDir, "TOOLS.md"),
      [
        "# Tools",
        `- \`tools/sync.sh\` — 已被正式工具取代 <!-- syn-tool originKey=${promotedOrigin} entry=tools/sync.sh -->`,
        `- \`tools/check-health.sh\` — 检查本地服务 <!-- syn-tool entry=tools/check-health.sh evidence=thread:t-ev -->`,
        "",
        "## 自动化",
        "- daily-report 日报生成 <!-- SYN:AUTOMATION cron=\"0 8 * * *\" artifact=reports/daily.md maxAgeHours=24 -->",
        "- missing-artifact 缺失产物任务 <!-- SYN:AUTOMATION cron=\"0 9 * * *\" artifact=reports/missing.md maxAgeHours=24 -->",
        "- stale-artifact 过期产物任务 <!-- SYN:AUTOMATION cron=\"0 10 * * *\" artifact=reports/old.md maxAgeHours=12 -->",
        "- unknown-artifact 未知产物任务 <!-- SYN:AUTOMATION cron=\"0 11 * * *\" -->",
      ].join("\n"),
      "utf8",
    );

    // Project 2: Non-software project (deliverables/ + manifest.json, NO plan.md, NO package.json)
    const nonSwDir = path.join(f.root, "proj-nonsw");
    fs.mkdirSync(path.join(nonSwDir, "deliverables"), { recursive: true });
    fs.writeFileSync(path.join(nonSwDir, "manifest.json"), JSON.stringify({ title: "Pitch Deck" }), "utf8");
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(nonSwDir, "deliverables", `slide-${i}.pdf`), `pdf-${i}`, "utf8");
    }
    const nonSwProj = await f.client.createProject({ name: "DesignDeck", cwd: nonSwDir });

    // Project 3: Archived project (excluded by default, included when includeArchived: true)
    const archDir = path.join(f.root, "proj-archived");
    fs.mkdirSync(archDir, { recursive: true });
    const archProj = await f.client.createProject({ name: "ArchivedProj", cwd: archDir });
    await f.client.updateProject(archProj.projectId, { archived: true });

    // Q1 Active work: main thread (running) + child subagent (error with errorMessage)
    const longMainTitle = "主线程标题-" + "甲".repeat(150);
    const mainThread = await f.client.createThread({ projectId: swProj.projectId, entryId: "mock", title: longMainTitle });
    directDb.update(mainThread.threadId, { status: "running" });

    const errSub = await f.client.createThread({ projectId: swProj.projectId, entryId: "mock", title: "失败子代理" });
    directDb.update(errSub.threadId, { status: "error", errorMessage: "upstream rate limit exceeded" });
    // Bind parentThreadId in real conversation preferences.json
    const metaPath = path.join(f.dataDir, "modules", "conversations", "preferences.json");
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    const metaDoc = fs.existsSync(metaPath)
      ? (JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>)
      : { projects: {}, threads: {} };
    const metaThreads = (metaDoc.threads as Record<string, Record<string, unknown>> | undefined) ?? {};
    metaThreads[errSub.threadId] = { ...(metaThreads[errSub.threadId] ?? {}), parentThreadId: mainThread.threadId };
    fs.writeFileSync(metaPath, JSON.stringify({ ...metaDoc, threads: metaThreads }, null, 2), "utf8");

    // Q3 Tools: formal faulty toolbox entry matching promotedOrigin (wins over project_doc) + normal tool without lastRunAt (unknown evidence)
    directDb.createTool({
      name: "FormalSyncBroken",
      purpose: "正式同步工具",
      kind: "oneshot",
      command: "echo sync",
      cwd: swDir,
      projectId: swProj.projectId,
      originKey: promotedOrigin,
      status: "error",
      errorMessage: "token expired",
      lastRunAt: new Date().toISOString(),
    });
    directDb.createTool({
      name: "UnobservedCli",
      purpose: "从未跑过的工具",
      kind: "oneshot",
      command: "echo hi",
      cwd: swDir,
      projectId: swProj.projectId,
      status: "stopped",
    });

    // Q4 Schedule + open issue in scheduleClaims
    const sched = await f.client.createSchedule({
      name: "NightlyCheck",
      projectId: swProj.projectId,
      entryId: "mock",
      cron: "0 3 * * *",
      prompt: "run nightly",
      enabled: true,
    });
    const claims = new ScheduleClaimStore(createModuleStorage(f.dataDir, "automation"));
    claims.recordIssue({
      machineId,
      scheduleId: sched.scheduleId,
      projectId: swProj.projectId,
      kind: "missed",
      message: "cron trigger missed window",
    });

    // Query L1 summary via real HTTP (RemoteKernelClient.getCrossProjectOverview)
    const summaryRes = await f.client.getCrossProjectOverview({
      depth: "summary",
      includeRemoteNodes: false,
    });
    expect(summaryRes.depth).toBe("summary");
    expect(summaryRes.questions).toEqual(["active_work", "projects", "tools", "automations"]);

    // Verify Q1 active_work
    expect(summaryRes.activeWork?.totalActiveMain).toBe(1);
    expect(summaryRes.activeWork?.totalSubagents).toBe(1);
    expect(summaryRes.activeWork?.totalErrorSubagents).toBe(1);
    const workItem = summaryRes.activeWork!.items[0]!;
    expect(workItem.threadId).toBe(mainThread.threadId);
    expect(workItem.title.length).toBeLessThanOrEqual(120); // L1 summary caps long title
    expect(workItem.subagents[0]).toMatchObject({
      threadId: errSub.threadId,
      parentThreadId: mainThread.threadId,
      status: "error",
      errorMessage: "upstream rate limit exceeded",
    });
    expect(workItem.subagents[0]!.entryId).toBeUndefined(); // summary omits entryId/modelId

    // Verify Q2 projects
    expect(summaryRes.projects!.items.map((p) => p.projectId)).not.toContain(archProj.projectId);
    const swItem = summaryRes.projects!.items.find((p) => p.projectId === swProj.projectId)!;
    expect(swItem.projectKind).toBe("software");
    expect(swItem.planRelPath).toBe("docs/harness/plan.md");
    expect(swItem.toolsDocRelPath).toBe("TOOLS.md");

    const nonSwItem = summaryRes.projects!.items.find((p) => p.projectId === nonSwProj.projectId)!;
    expect(nonSwItem.projectKind).toBe("non_software");
    expect(nonSwItem.planRelPath).toBeUndefined();
    expect(nonSwItem.deliverableEntryRelPath).toBe("manifest.json");
    expect(nonSwItem.deliverableCandidates!.length).toBeLessThanOrEqual(3); // L1 caps at 3

    // Verify Q3 tools (originKey dedup + recentEvidenceStatus)
    const syncTools = summaryRes.tools!.items.filter((t) => t.originKey === promotedOrigin);
    expect(syncTools).toHaveLength(1);
    expect(syncTools[0]!.source).toBe("toolbox");
    expect(syncTools[0]!.available).toBe(false);
    expect(syncTools[0]!.unavailableReason).toContain("token expired");
    expect(syncTools[0]!.recentEvidenceStatus).toBe("observed");

    const unobserved = summaryRes.tools!.items.find((t) => t.title === "UnobservedCli")!;
    expect(unobserved.recentEvidenceStatus).toBe("unknown");

    const docTool = summaryRes.tools!.items.find((t) => t.source === "project_doc" && t.entryRelPath === "tools/check-health.sh")!;
    expect(docTool.recentEvidenceStatus).toBe("observed");

    // Verify Q4 automations (schedule + open issue + declared doc artifact healths)
    const schedAuto = summaryRes.automations!.items.find((a) => a.source === "schedule" && a.automationId === sched.scheduleId)!;
    expect(schedAuto.openIssueCount).toBe(1);
    expect(schedAuto.openIssueSummary).toContain("cron trigger missed window");
    expect(schedAuto.artifactHealth).toBe("stale");

    const byName = new Map(
      summaryRes.automations!.items.filter((a) => a.source === "declared_doc").map((a) => [a.name, a]),
    );
    expect(byName.get("daily-report 日报生成")?.artifactHealth).toBe("ok");
    expect(byName.get("missing-artifact 缺失产物任务")?.artifactHealth).toBe("missing");
    expect(byName.get("stale-artifact 过期产物任务")?.artifactHealth).toBe("stale");
    expect(byName.get("unknown-artifact 未知产物任务")?.artifactHealth).toBe("unknown");

    // Query L2 detail + includeArchived: true via capability seam (`invokeCapability("get_cross_project_overview")`)
    const capRes = await f.client.invokeCapability("get_cross_project_overview", {
      depth: "detail",
      includeArchived: true,
      includeRemoteNodes: false,
    });
    const detail = P.CrossProjectOverviewResponse.parse(capRes.result);
    expect(detail.depth).toBe("detail");
    expect(detail.projects!.items.map((p) => p.projectId)).toContain(archProj.projectId);
    expect(detail.activeWork!.items[0]!.title).toBe(longMainTitle);
    expect(detail.activeWork!.items[0]!.subagents[0]!.entryId).toBe("mock");
    const nonSwDetail = detail.projects!.items.find((p) => p.projectId === nonSwProj.projectId)!;
    expect(nonSwDetail.deliverableCandidates!.length).toBeGreaterThan(3);
  });

  it("BUG REPRO: multiple pure-Chinese declared automations & Chinese script names must produce distinct stable IDs without colliding", () => {
    const root = tempDir("w2ab-cjk-id-");
    fs.writeFileSync(
      path.join(root, "TOOLS.md"),
      [
        "# 工具",
        "- `tools/日报.sh` — 生成日报",
        "- `tools/周报.sh` — 生成周报",
        "",
        "## 自动化",
        "- 日报生成 <!-- SYN:AUTOMATION cron=\"0 8 * * *\" artifact=reports/daily.md -->",
        "- 周报生成 <!-- SYN:AUTOMATION cron=\"0 9 * * 1\" artifact=reports/weekly.md -->",
      ].join("\n"),
      "utf8",
    );

    const tools = listProjectExternalTools({
      machineId: "mach-1",
      projects: [{ projectId: "p-cjk", name: "中文项目", cwd: root }],
    });
    expect(tools.map((t) => t.entryRelPath)).toEqual(["tools/日报.sh", "tools/周报.sh"]);
    expect(new Set(tools.map((t) => t.originKey)).size).toBe(2);

    const automations = listProjectDeclaredAutomations({
      projects: [{ projectId: "p-cjk", name: "中文项目", cwd: root }],
    });
    expect(automations.map((a) => a.name)).toEqual(["日报生成", "周报生成"]);
    expect(new Set(automations.map((a) => a.automationId)).size).toBe(2);
  });

  it("degrades offline, timed-out, and self-loop remote nodes into degradedSources without failing local response", async () => {
    const root = tempDir("w2b-remote-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());

    const projDir = path.join(root, "local-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "package.json"), "{}", "utf8");
    db.createProject("mach-local", "LocalOnlyProj", projDir);

    // 1. Slow server that triggers timeout
    const slowPeer = await startPeerHttpServer((_req, _res) => {
      // intentionally never responds until aborted
    });
    // 2. Self-loop server that returns same machineId as local
    const selfLoopPeer = await startPeerHttpServer((_req, res, url) => {
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
            machine: { machineId: "mach-local", hostname: "loop", displayName: "Loop", osKind: "linux" },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ctx: CrossProjectReadContext = {
      dir: root,
      machine: { machineId: "mach-local", hostname: "local-host", displayName: "Local", osKind: "linux" },
      db,
      engine: {
        meta: {
          read: () => ({}),
          project: (p) => p,
          thread: (t) => t,
        },
      },
      nodeConfigs: () => [
        { nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" },
        { nodeId: "node-offline", label: "Offline", baseUrl: "http://127.0.0.1:2", isLocal: false, token: "t" },
        { nodeId: "node-timeout", label: "Timeout", baseUrl: slowPeer.baseUrl, isLocal: false, token: "t" },
        { nodeId: "node-loop", label: "Loop", baseUrl: selfLoopPeer.baseUrl, isLocal: false, token: "t" },
      ],
      lastNodeStatus: [
        {
          nodeId: "node-offline",
          label: "Offline",
          baseUrl: "http://127.0.0.1:2",
          isLocal: false,
          online: false,
          reachable: false,
          machineId: "mach-offline",
        } as P.KernelNodeStatus,
      ],
      createRemoteClient: (node) => new RemoteKernelClient(node.baseUrl, { token: node.token, defaultTimeoutMs: 300 }),
      remoteTimeoutMs: 200,
    };

    const res = await queryCrossProjectOverview(ctx, { includeRemoteNodes: true });
    // Local project still returned intact
    expect(res.projects?.items.map((p) => p.projectName)).toContain("LocalOnlyProj");
    // All 3 degraded remote nodes recorded with exact reasons
    const byNode = new Map(res.degradedSources.map((d) => [d.nodeId, d]));
    expect(byNode.get("node-offline")?.reason).toBe("offline");
    expect(byNode.get("node-timeout")?.reason).toBe("timeout");
    expect(byNode.get("node-loop")?.reason).toBe("self_loop");
  });

  it("ProjectPanel helpers surface errored subagents via collectProjectErrorThreads while keeping running subagents out of doingItems", () => {
    const nowIso = new Date().toISOString();
    const base = {
      projectId: "p-panel",
      entryId: "mock",
      acpSessionId: null,
      archived: false,
      originKind: "user" as const,
      queuedCount: 0,
      lastActivityAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const threads: ThreadWithActivity[] = [
      { ...base, threadId: "t-main-run", title: "主对话在跑", status: "running" },
      { ...base, threadId: "t-sub-run", parentThreadId: "t-main-run", title: "运行中子代理", status: "running" },
      {
        ...base,
        threadId: "t-sub-err",
        parentThreadId: "t-main-run",
        title: "出错子代理",
        status: "error",
        errorMessage: "tool crashed",
      },
      { ...base, threadId: "t-sub-arch-err", parentThreadId: "t-main-run", title: "已归档出错子代理", status: "error", archived: true },
    ];

    const errors = collectProjectErrorThreads(threads, "p-panel");
    expect(errors.erroredSubagents.map((t) => t.threadId)).toEqual(["t-sub-err"]);
    expect(errors.erroredMainThreads).toEqual([]);
    expect(errors.all.map((t) => t.threadId)).toEqual(["t-sub-err"]);

    const derived = deriveProjectPanelItems(null, threads, "p-panel", null);
    const doingIds = derived.doingItems.map((i) => i.itemId);
    expect(doingIds).toContain("active-thread:t-main-run");
    expect(doingIds).not.toContain("active-thread:t-sub-run");
    expect(doingIds).not.toContain("active-thread:t-sub-err");
  });

  it("P1-06 & P1-07 & P2-02: schedule lastOutcome='ok' without artifact reports artifactHealth='unknown', throwing db.tools() degrades locally into degradedSources without aborting Q1/Q2/Q4, and grandchild subagent error surfaces in Q1", async () => {
    const root = tempDir("w2b-p106-07-p202-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());

    const projDir = path.join(root, "proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "package.json"), "{}", "utf8");
    const proj = db.createProject("mach-local", "ResilientProj", projDir);

    // P1-06: Schedule with lastOutcome === "ok" and 0 open issues, no verified declared artifact
    const sched = db.createSchedule({
      name: "HealthyNoArtifact",
      projectId: proj.projectId,
      entryId: "mock",
      cron: "0 6 * * *",
      cronText: "0 6 * * *",
      prompt: "check",
      enabled: true,
      autoArchiveOnSuccess: false,
    });
    db.updateSchedule(sched.scheduleId, {
      lastOutcome: "ok",
      lastRunAt: new Date().toISOString(),
    });

    // P2-02: Main -> Child (idle) -> Grandchild (error)
    const mainT = db.createThread(proj.projectId, "mock", "Root Main");
    const childT = db.createThread(proj.projectId, "mock", "Middle Child");
    const grandT = db.createThread(proj.projectId, "mock", "Grandchild Worker");
    db.update(mainT.threadId, { status: "idle" });
    db.update(childT.threadId, { status: "idle" });
    db.update(grandT.threadId, { status: "error", errorMessage: "grandchild boom" });

    const parentLinks: Record<string, string> = {
      [childT.threadId]: mainT.threadId,
      [grandT.threadId]: childT.threadId,
    };

    // P1-07: Wrap db so db.tools() throws while projects/threads/schedules succeed
    const faultyToolsDb: CrossProjectReadContext["db"] = {
      projects: () => db.projects(),
      threads: () => db.threads(),
      schedules: () => db.schedules(),
      tools: () => {
        throw new Error("sqlite tools table locked");
      },
    };

    const res = await queryCrossProjectOverview(
      {
        dir: root,
        machine: { machineId: "mach-local", hostname: "local", displayName: "Local", osKind: "linux" },
        db: faultyToolsDb,
        engine: {
          meta: {
            read: () => ({}),
            project: (p) => p,
            thread: (t) => (parentLinks[t.threadId] ? { ...t, parentThreadId: parentLinks[t.threadId] } : t),
          },
        },
        nodeConfigs: () => [{ nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
        lastNodeStatus: [],
      },
      { includeRemoteNodes: false },
    );

    // P1-07: db_tools recorded in degradedSources, while Q1/Q2/Q4 still succeed intact
    expect(res.degradedSources.some((d) => d.source === "db_tools" && d.reason.includes("sqlite tools table locked"))).toBe(true);
    expect(res.projects?.items.map((p) => p.projectId)).toContain(proj.projectId);

    // P1-06: schedule with lastOutcome === "ok" without declared artifact reports artifactHealth: "unknown"
    const okSched = res.automations?.items.find((a) => a.automationId === sched.scheduleId);
    expect(okSched).toBeTruthy();
    expect(okSched!.lastOutcome).toBe("ok");
    expect(okSched!.artifactHealth).toBe("unknown");

    // P2-02: Grandchild error surfaces under Root Main in Q1 active_work
    expect(res.activeWork?.totalActiveMain).toBe(1);
    expect(res.activeWork?.totalErrorSubagents).toBe(1);
    const activeMain = res.activeWork!.items[0]!;
    expect(activeMain.threadId).toBe(mainT.threadId);
    expect(activeMain.subagents).toHaveLength(1);
    expect(activeMain.subagents[0]).toMatchObject({
      threadId: grandT.threadId,
      parentThreadId: childT.threadId,
      status: "error",
      errorMessage: "grandchild boom",
    });
  });
});
