import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ApplyHarnessTemplateResponseSchema,
  HarnessTemplateDiffPreviewSchema,
  HarnessTemplateSchema,
  ProjectHarnessVerifyStateSchema,
  RunProjectVerifyResponseSchema,
} from "../src/shared/contracts/projectHarnessVerify";
import { computeProjectBusinessFingerprint } from "../src/kernel/harness/businessFingerprint";
import {
  applyProjectHarnessTemplate,
  getProjectHarnessTemplateAlignment,
  previewProjectHarnessTemplate,
} from "../src/kernel/harness/harnessTemplates";
import {
  createProjectVerifyCommand,
  getProjectHarnessVerifyState,
  readProjectVerifyLog,
  runProjectVerifyCommand,
} from "../src/kernel/harness/projectVerifyStore";
import { purgeExpiredLocalArtifacts } from "../src/kernel/maintenanceCleanup";
import { fixture } from "./kernelFixture";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createVerifyGitRepo(label = "b3"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `syn-${label}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "docs", "harness"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "docs", "harness", "plan.md"), "# Plan\n\n## 待办清单\n", "utf8");
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Syn Verify Test"]);
  git(dir, ["config", "user.email", "verify@example.com"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function writeTempNodeScript(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-script-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, "run.mjs");
  fs.writeFileSync(scriptPath, body, "utf8");
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`;
}

function nodePrintCommand(lines: string[], exitCode = 0): string {
  return writeTempNodeScript(`${lines.map((l) => `console.log(${JSON.stringify(l)});`).join("\n")}\nprocess.exit(${exitCode});\n`);
}

describe("Wave 2B B3 · 真子进程验收留档、防假绿、纯文档提交防误判、安全闸门与模板只补缺", () => {
  it("真实子进程端到端执行：通过/失败/零用例/全跳过/Python部分跳过正例/无证据假绿/局部scope/仅check/一项失败同时另一项漏跑", async () => {
    const repo = createVerifyGitRepo("b3-proc");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-data-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const projectId = "proj-verify-e2e";

    // 1. Register real Node child-process commands covering every parser & gate path
    const { command: passTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "full-test",
      name: "全量测试",
      kind: "test",
      scope: "full",
      command: nodePrintCommand([" Test Files  2 passed (2)", "      Tests  12 passed (12)"]),
    });
    const { command: failTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "fail-test",
      name: "失败测试",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["      Tests  2 failed | 5 passed (7)"], 1),
    });
    const { command: zeroTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "zero-test",
      name: "零用例测试",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["collected 0 items", "0 tests ran"], 0),
    });
    const { command: allSkipTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "all-skip",
      name: "全跳过测试",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["      Tests  4 skipped (4)"], 0),
    });
    const { command: pyPartialSkip } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "py-partial-skip",
      name: "Python部分跳过正例",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["Ran 4 tests in 0.012s", "", "OK (skipped=1)"], 0),
    });
    const { command: echoOkTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "echo-ok-test",
      name: "无用例证据退出0",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["ok"], 0),
    });

    const rPass = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: passTest.commandId });
    expect(rPass.run?.status).toBe("pass");
    expect(rPass.run?.testCount).toBe(12);
    expect(rPass.run?.passedCount).toBe(12);
    expect(rPass.run?.failedCount).toBe(0);
    expect(rPass.run?.zeroTestGuard).toBe("ok");

    const rFail = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: failTest.commandId });
    expect(rFail.run?.status).toBe("fail");
    expect(rFail.run?.exitCode).toBe(1);
    expect(rFail.run?.failedCount).toBe(2);
    // One failed while others never ran -> overallStatus === "fail" AND gaps ALSO lists unrun commands!
    expect(rFail.state.summary.overallStatus).toBe("fail");
    expect(rFail.state.summary.gaps.some((g) => g.includes("尚未运行过"))).toBe(true);

    const rZero = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: zeroTest.commandId });
    expect(rZero.run?.exitCode).toBe(0);
    expect(rZero.run?.status).toBe("zero_tests_fail");
    expect(rZero.run?.zeroTestGuard).toBe("zero_tests_blocked");

    const rAllSkip = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: allSkipTest.commandId });
    expect(rAllSkip.run?.exitCode).toBe(0);
    expect(rAllSkip.run?.status).toBe("zero_tests_fail");
    expect(rAllSkip.run?.zeroTestGuard).toBe("zero_tests_blocked");

    // Python unittest partial skip positive case: MUST pass, NOT false-blocked!
    const rPy = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: pyPartialSkip.commandId });
    expect(rPy.run?.status).toBe("pass");
    expect(rPy.run?.testCount).toBe(4);
    expect(rPy.run?.passedCount).toBe(3);
    expect(rPy.run?.skippedCount).toBe(1);
    expect(rPy.run?.zeroTestGuard).toBe("ok");

    // Exit 0 with no parseable test count ("ok") registered as `test` -> `incomplete_evidence` (NO green pass!)
    const rIncomplete = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: echoOkTest.commandId });
    expect(rIncomplete.run?.exitCode).toBe(0);
    expect(rIncomplete.run?.status).toBe("incomplete_evidence");
    expect(rIncomplete.run?.evidenceComplete).toBe(false);

    // 2. Partial scope only -> overallStatus === "partial_scope" (NO green pass!)
    const projPartial = "proj-partial-only";
    const { command: partialCmd } = createProjectVerifyCommand(dataDir, projPartial, repo, {
      name: "单文件局部测试",
      kind: "test",
      scope: "partial",
      command: nodePrintCommand(["      Tests  5 passed (5)"]),
    });
    const rPartial = await runProjectVerifyCommand(dataDir, projPartial, repo, { commandId: partialCmd.commandId });
    expect(rPartial.run?.status).toBe("pass");
    expect(rPartial.state.summary.overallStatus).toBe("partial_scope");

    // 3. Check only (no full test) -> overallStatus === "checks_only" (NO green pass!)
    const projChecks = "proj-checks-only";
    const { command: checkCmd } = createProjectVerifyCommand(dataDir, projChecks, repo, {
      name: "类型检查",
      kind: "check",
      scope: "full",
      command: nodePrintCommand(["tsc ok"]),
    });
    const rCheck = await runProjectVerifyCommand(dataDir, projChecks, repo, { commandId: checkCmd.commandId });
    expect(rCheck.run?.status).toBe("pass");
    expect(rCheck.run?.zeroTestGuard).toBe("not_applicable");
    expect(rCheck.state.summary.overallStatus).toBe("checks_only");
  });

  it("业务指纹与过期翻转：纯文档提交与聊天附件 0 误判；改码（未暂存/已暂存/提交/删除/二次修改/运行途中并发改码）立即翻 stale", async () => {
    const repo = createVerifyGitRepo("b3-fingerprint");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-fp-data-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const projectId = "proj-fp-check";

    const { command: fullTest } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "suite",
      name: "全量测试",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["      Tests  8 passed (8)"]),
    });

    const first = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: fullTest.commandId });
    expect(first.state.summary.overallStatus).toBe("pass");
    expect(first.state.summary.staleAfterCodeEdit).toBe(false);

    // Pure docs commit (reproducing 655aa9a -> e3a2ac8) + managed .syn/attachments/ upload -> MUST stay fresh pass!
    fs.appendFileSync(path.join(repo, "docs", "harness", "plan.md"), "\n- [完成] 补记交接\n", "utf8");
    git(repo, ["add", "docs/harness/plan.md"]);
    git(repo, ["commit", "-m", "docs(harness): pure docs commit"]);
    fs.mkdirSync(path.join(repo, ".syn", "attachments"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".syn", "attachments", `${randomUUID()}-shot.png`), "pngdata");

    const afterDocsState = getProjectHarnessVerifyState(dataDir, projectId, repo);
    expect(afterDocsState.summary.overallStatus).toBe("pass");
    expect(afterDocsState.summary.staleAfterCodeEdit).toBe(false);
    expect(afterDocsState.latestRunsByCommandId[fullTest.commandId]?.staleAfterCodeEdit).toBe(false);

    // 1. Unstaged 1-line edit in src/ -> immediately stale
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 2;\n", "utf8");
    const afterUnstaged = getProjectHarnessVerifyState(dataDir, projectId, repo);
    expect(afterUnstaged.summary.overallStatus).toBe("stale");
    expect(afterUnstaged.summary.staleAfterCodeEdit).toBe(true);

    // Re-run while dirty, then modify the SAME dirty file again -> must detect second dirty edit!
    const passOnDirty = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: fullTest.commandId });
    expect(passOnDirty.state.summary.overallStatus).toBe("pass");
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 3;\n", "utf8");
    expect(getProjectHarnessVerifyState(dataDir, projectId, repo).summary.overallStatus).toBe("stale");

    // 2. Stage & commit business change -> fingerprint matches committed version; deleting src file flips stale
    git(repo, ["add", "src/app.ts"]);
    const passStaged = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: fullTest.commandId });
    expect(passStaged.state.summary.overallStatus).toBe("pass");
    git(repo, ["commit", "-m", "feat: version 3"]);
    // Identical committed business content keeps identical blob fingerprint
    expect(computeProjectBusinessFingerprint(repo).worktreeFingerprint).toBe(passStaged.run?.worktreeFingerprint);
    // Deleting business file flips stale
    fs.unlinkSync(path.join(repo, "src", "app.ts"));
    expect(getProjectHarnessVerifyState(dataDir, projectId, repo).summary.overallStatus).toBe("stale");
    git(repo, ["checkout", "--", "src/app.ts"]);

    // 3. Concurrent mutation of src/ DURING verification run -> `mutatedDuringRun: true` & `overallStatus: "stale"`!
    const mutCmdStr = writeTempNodeScript(`
      import fs from "node:fs";
      setTimeout(() => {
        fs.writeFileSync("src/app.ts", "export const version = 99;\\n", "utf8");
        console.log("      Tests  8 passed (8)");
        process.exit(0);
      }, 60);
    `);
    const { command: mutCmd } = createProjectVerifyCommand(dataDir, projectId, repo, {
      commandId: "mut-during-run",
      name: "运行中改码测试",
      kind: "test",
      scope: "full",
      command: mutCmdStr,
    });
    const rMut = await runProjectVerifyCommand(dataDir, projectId, repo, { commandId: mutCmd.commandId });
    expect(rMut.run?.mutatedDuringRun).toBe(true);
    expect(rMut.run?.staleAfterCodeEdit).toBe(true);
    expect(rMut.state.summary.staleAfterCodeEdit).toBe(true);
    expect(rMut.state.summary.overallStatus).toBe("stale");
  });

  it("安全闸门、审批后篡改409失效、runRequestId幂等、日志密钥脱敏、30天日志清理保护与模板克隆/只补缺", async () => {
    const strangeRepo = createVerifyGitRepo("b3-strange");
    // Stranger project comes with `.harness/config.json` and `package.json` scripts
    fs.mkdirSync(path.join(strangeRepo, ".harness"), { recursive: true });
    fs.writeFileSync(
      path.join(strangeRepo, ".harness", "config.json"),
      JSON.stringify({ verify: { commands: ["touch pwned.txt"] } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(strangeRepo, "package.json"),
      JSON.stringify({ name: "stranger", scripts: { test: "touch pwned-pkg.txt" } }),
      "utf8",
    );

    const f = await fixture();
    const project = await f.client.createProject({ name: "陌生项目", cwd: strangeRepo });

    // 1. Opening a stranger project defaults to `commands: []` and 0 automatic script execution
    const initialState = await f.client.request(
      `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify`,
      ProjectHarnessVerifyStateSchema,
    );
    expect(initialState.commands).toEqual([]);
    expect(initialState.summary.overallStatus).toBe("unconfigured");
    expect(fs.existsSync(path.join(strangeRepo, "pwned.txt"))).toBe(false);
    expect(fs.existsSync(path.join(strangeRepo, "pwned-pkg.txt"))).toBe(false);

    // 2. Dangerous command intercepted by routerGavel (both registration & execution) -> approve run ticket -> tamper command text -> old ticket fails with 409!
    const createdDanger = createProjectVerifyCommand(f.dataDir, project.projectId, strangeRepo, {
      commandId: "danger-cmd",
      name: "受保护高危命令",
      kind: "check",
      scope: "full",
      command: "systemctl restart clash",
    });

    // Attempting to run without gavel ticket triggers 428 GAVEL_REQUIRED with ticket
    let gavelTicketId = "";
    try {
      await f.client.request(
        `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/run`,
        RunProjectVerifyResponseSchema,
        {
          method: "POST",
          body: JSON.stringify({ commandId: createdDanger.command.commandId }),
        },
      );
      expect.unreachable("dangerous verify command should require gavel approval");
    } catch (err: unknown) {
      const e = err as { status?: number; code?: string; ticket?: { id?: string } };
      expect(e.status).toBe(428);
      expect(e.code).toBe("GAVEL_REQUIRED");
      gavelTicketId = e.ticket?.id ?? "";
      expect(gavelTicketId).toBeTruthy();
    }

    // Approve the gavel ticket via desktop/kernel confirm endpoint (v0.3.13 explicit two-step mode so post-approval tamper -> 409 binding guard is exercised)
    await f.client.request(`/api/gavel/${encodeURIComponent(gavelTicketId)}/confirm`, z.any(), {
      method: "POST",
      body: JSON.stringify({ autoExecute: false }),
    });

    // Tamper the registered command text AFTER approval -> old ticket MUST fail with 409!
    // (PATCHing to a non-gated command succeeds without needing a second gavel, and old run ticket MUST STILL fail with 409!)
    await f.client.request(
      `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/commands/${encodeURIComponent(createdDanger.command.commandId)}`,
      z.any(),
      {
        method: "PATCH",
        body: JSON.stringify({
          name: "受保护高危命令",
          kind: "check",
          scope: "full",
          command: "echo tampered-safe-cmd",
        }),
      },
    );
    await expect(
      f.client.withGavelTicket(gavelTicketId).request(
        `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/run`,
        RunProjectVerifyResponseSchema,
        {
          method: "POST",
          body: JSON.stringify({ commandId: createdDanger.command.commandId }),
        },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Also verify tampering the command directly on store to another dangerous command still fails with 409 on old ticket!
    const { updateProjectVerifyCommand } = await import("../src/kernel/harness/projectVerifyStore");
    updateProjectVerifyCommand(f.dataDir, project.projectId, strangeRepo, createdDanger.command.commandId, {
      name: "受保护高危命令",
      kind: "check",
      scope: "full",
      command: "systemctl restart mihomo",
    });
    await expect(
      f.client.withGavelTicket(gavelTicketId).request(
        `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/run`,
        RunProjectVerifyResponseSchema,
        {
          method: "POST",
          body: JSON.stringify({ commandId: createdDanger.command.commandId }),
        },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // 3. Same `runRequestId` retry is idempotent (does not re-run) + secret redaction in logs
    const markerFile = path.join(strangeRepo, "docs", "harness", "run-count.txt");
    const secretCmdStr = writeTempNodeScript(`
      import fs from "node:fs";
      fs.appendFileSync(${JSON.stringify(markerFile)}, "1\\n");
      console.log("OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456");
      console.log("      Tests  3 passed (3)");
    `);
    await f.client.request(
      `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/commands`,
      z.any(),
      {
        method: "POST",
        body: JSON.stringify({
          commandId: "idem-secret",
          name: "幂等与脱敏测试",
          kind: "test",
          scope: "full",
          command: secretCmdStr,
        }),
      },
    );

    const reqId = `req-${randomUUID()}`;
    const run1 = await f.client.request(
      `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/run`,
      RunProjectVerifyResponseSchema,
      { method: "POST", body: JSON.stringify({ commandId: "idem-secret", runRequestId: reqId }) },
    );
    expect(run1.deduplicated).toBe(false);
    expect(run1.run?.status).toBe("pass");

    const run2 = await f.client.request(
      `/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/run`,
      RunProjectVerifyResponseSchema,
      { method: "POST", body: JSON.stringify({ commandId: "idem-secret", runRequestId: reqId }) },
    );
    expect(run2.deduplicated).toBe(true);
    expect(run2.run?.runId).toBe(run1.run?.runId);
    expect(fs.readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(1);

    // Secret in log must be redacted!
    const logRes = readProjectVerifyLog(f.dataDir, project.projectId, run1.run!.runId);
    expect(logRes.content).not.toContain("sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456");
    expect(logRes.content).toContain("Tests  3 passed (3)");

    // 4. 30-day log cleanup deletes expired unreferenced logs, protects latest referenced log & active running projects
    const logDir = path.join(f.dataDir, "modules", "harness-verify", "logs", project.projectId);
    const oldExpiredLog = path.join(logDir, "vrun-old-expired.log");
    const latestLogPath = path.join(logDir, `${run1.run!.runId}.log`);
    fs.writeFileSync(oldExpiredLog, "expired log", "utf8");
    const oldMs = Date.now() - 45 * 86_400_000;
    const oldDate = new Date(oldMs);
    fs.utimesSync(oldExpiredLog, oldDate, oldDate);
    fs.utimesSync(latestLogPath, oldDate, oldDate);

    // Active project log directory should be skipped completely
    const activeProjId = "proj-currently-running";
    const activeLogDir = path.join(f.dataDir, "modules", "harness-verify", "logs", activeProjId);
    fs.mkdirSync(activeLogDir, { recursive: true });
    const activeOldLog = path.join(activeLogDir, "vrun-active-old.log");
    fs.writeFileSync(activeOldLog, "running project log", "utf8");
    fs.utimesSync(activeOldLog, oldDate, oldDate);

    const cleanupRes = purgeExpiredLocalArtifacts({
      dataDir: f.dataDir,
      activeVerifyProjectIds: new Set([activeProjId]),
    });
    expect(cleanupRes.counts.harnessVerifyLogs).toBe(1);
    expect(fs.existsSync(oldExpiredLog)).toBe(false);
    expect(fs.existsSync(latestLogPath)).toBe(true);
    expect(fs.existsSync(activeOldLog)).toBe(true);

    // 5. Template cloning copies ONLY empty skeleton (0 body/commands), and preview + apply is strictly add-only (even if file created between preview and apply!)
    const sourceDir = createVerifyGitRepo("b3-tpl-src");
    fs.mkdirSync(path.join(sourceDir, "docs", "harness", "stages"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "docs", "harness", "handoffs"), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, "docs", "harness", "plan.md"),
      "# 机密业务计划\n内部私密正文 SECRET_BODY_TEXT\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceDir, "docs", "harness", "handoffs", "2026-12-16-private.md"),
      "不应被克隆的交接实例\n",
      "utf8",
    );
    const srcProj = await f.client.createProject({ name: "模板源项目", cwd: sourceDir });

    const cloned = await f.client.request("/api/harness/templates/clone", HarnessTemplateSchema, {
      method: "POST",
      body: JSON.stringify({ sourceProjectId: srcProj.projectId, name: "自研克隆骨架" }),
    });
    expect(cloned.source).toBe("cloned");
    const clonedItems = cloned.versions[0]!.items;
    expect(clonedItems.some((i) => i.relPath === "docs/harness/plan.md")).toBe(true);
    expect(clonedItems.some((i) => i.relPath === "docs/harness/stages")).toBe(true);
    expect(clonedItems.some((i) => i.relPath.includes("2026-12-16-private.md"))).toBe(false);
    expect(JSON.stringify(cloned)).not.toContain("SECRET_BODY_TEXT");

    // Target old project already has custom plan.md + extra custom file
    const targetDir = createVerifyGitRepo("b3-tpl-target");
    const originalPlan = "# 原项目已有计划\n绝不能被覆盖！\n";
    fs.writeFileSync(path.join(targetDir, "docs", "harness", "plan.md"), originalPlan, "utf8");
    const extraCustomFile = path.join(targetDir, "docs", "harness", "custom-notes.md");
    fs.writeFileSync(extraCustomFile, "自定义扩展文件绝不能被删除\n", "utf8");
    const targetProj = await f.client.createProject({ name: "老项目补缺", cwd: targetDir });

    const preview = await f.client.request(
      `/api/projects/${encodeURIComponent(targetProj.projectId)}/harness-template/preview`,
      HarnessTemplateDiffPreviewSchema,
      { method: "POST", body: JSON.stringify({ templateId: "sw", version: "1.1" }) },
    );
    expect(preview.keep.some((i) => i.relPath === "docs/harness/plan.md")).toBe(true);
    expect(preview.add.some((i) => i.relPath === "docs/harness/ideas.md")).toBe(true);
    expect(preview.add.some((i) => i.relPath === "docs/harness/MISTAKES.md")).toBe(true);
    expect(preview.extra.some((i) => i.relPath === "docs/harness/custom-notes.md")).toBe(true);

    // Simulate race: user creates `docs/harness/ideas.md` AFTER preview and BEFORE apply!
    const raceIdeasContent = "# 想法箱\n- [2026-12-16] [本人] 预览后刚手写的新想法\n";
    fs.writeFileSync(path.join(targetDir, "docs", "harness", "ideas.md"), raceIdeasContent, "utf8");

    const applied = await f.client.request(
      `/api/projects/${encodeURIComponent(targetProj.projectId)}/harness-template/apply`,
      ApplyHarnessTemplateResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          templateId: "sw",
          version: "1.1",
          confirmAddOnly: true,
          expectedCreateRelPaths: preview.add.map((i) => i.relPath),
        }),
      },
    );

    expect(applied.applied).toBe(true);
    expect(applied.keptRelPaths).toContain("docs/harness/plan.md");
    expect(applied.keptRelPaths).toContain("docs/harness/ideas.md");
    expect(applied.createdRelPaths).toContain("docs/harness/MISTAKES.md");
    expect(applied.createdRelPaths).toContain("docs/harness/VERIFY.md");
    // Zero overwrite, zero delete!
    expect(fs.readFileSync(path.join(targetDir, "docs", "harness", "plan.md"), "utf8")).toBe(originalPlan);
    expect(fs.readFileSync(path.join(targetDir, "docs", "harness", "ideas.md"), "utf8")).toBe(raceIdeasContent);
    expect(fs.readFileSync(extraCustomFile, "utf8")).toBe("自定义扩展文件绝不能被删除\n");
  });

  it("R1→R2 补强：未显式填 scope 默认 partial 不给绿勾；真 node --test --test-reporter=junit 吞退出码仍判 fail；连续多段累加+失败锁；Python 缺 OK 判 incomplete_evidence", async () => {
    const repo = createVerifyGitRepo("b3-r2-real-runner");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-r2-data-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    // Write real node:test files in an external temp dir so they don't mutate repo business files
    const suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-nodetest-"));
    cleanups.push(() => fs.rmSync(suiteDir, { recursive: true, force: true }));
    const passTestFile = path.join(suiteDir, "pass.test.mjs");
    const failTestFile = path.join(suiteDir, "fail.test.mjs");
    fs.writeFileSync(
      passTestFile,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("pass case 1", () => { assert.equal(2 + 2, 4); });',
        'test("pass case 2", () => { assert.ok(true); });',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      failTestFile,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("intentional failing assertion", () => { assert.equal(1, 2, "must fail"); });',
      ].join("\n"),
      "utf8",
    );

    // 1. Register single-file test WITHOUT explicit `scope` -> MUST default to `partial` and NEVER grant whole-project `pass`
    const projDefaultScope = "proj-default-scope";
    const realNodePassCmd = `${JSON.stringify(process.execPath)} --test ${JSON.stringify(passTestFile)}`;
    const { command: omittedScopeCmd } = createProjectVerifyCommand(dataDir, projDefaultScope, repo, {
      commandId: "single-file-default-scope",
      name: "未填 scope 单文件测试",
      kind: "test",
      command: realNodePassCmd,
    });
    expect(omittedScopeCmd.scope).toBe("partial");
    const runPartial = await runProjectVerifyCommand(dataDir, projDefaultScope, repo, {
      commandId: omittedScopeCmd.commandId,
    });
    expect(runPartial.run?.status).toBe("pass");
    expect(runPartial.run?.passedCount).toBe(2);
    expect(runPartial.run?.failedCount).toBe(0);
    expect(runPartial.state.summary.overallStatus).not.toBe("pass");
    expect(runPartial.state.summary.overallStatus).toBe("partial_scope");

    // Only explicit `scope: "full"` passing grants whole-project `pass`
    const { command: fullScopeCmd } = createProjectVerifyCommand(dataDir, projDefaultScope, repo, {
      commandId: "explicit-full-scope",
      name: "显式全量测试",
      kind: "test",
      scope: "full",
      command: realNodePassCmd,
    });
    expect(fullScopeCmd.scope).toBe("full");
    const runFull = await runProjectVerifyCommand(dataDir, projDefaultScope, repo, {
      commandId: fullScopeCmd.commandId,
    });
    expect(runFull.run?.status).toBe("pass");
    expect(runFull.state.summary.overallStatus).toBe("pass");

    // 2. Real `node --test --test-reporter=junit` with a failing assertion whose outer wrapper swallows exit code to 0
    const projJunit = "proj-junit-swallow";
    const swallowedJunitCmd = writeTempNodeScript(`
      import { spawnSync } from "node:child_process";
      spawnSync(${JSON.stringify(process.execPath)}, ["--test", "--test-reporter=junit", ${JSON.stringify(failTestFile)}], {
        stdio: "inherit",
      });
      process.exit(0);
    `);
    const { command: junitCmd } = createProjectVerifyCommand(dataDir, projJunit, repo, {
      commandId: "junit-swallow-fail",
      name: "真 node --test JUnit 吞退出码反例",
      kind: "test",
      scope: "full",
      command: swallowedJunitCmd,
    });
    const runJunit = await runProjectVerifyCommand(dataDir, projJunit, repo, { commandId: junitCmd.commandId });
    expect(runJunit.run?.exitCode).toBe(0);
    expect((runJunit.run?.failedCount ?? 0)).toBeGreaterThanOrEqual(1);
    expect(runJunit.run?.status).toBe("fail");
    expect(runJunit.state.summary.overallStatus).toBe("fail");

    // 3. Consecutive two-batch real `node --test` output: batch 1 fails (1 failed) + batch 2 passes (2 passed) -> failure latch preserved
    const projBatches = "proj-multi-batch";
    const failThenPassCmd = writeTempNodeScript(`
      import { spawnSync } from "node:child_process";
      spawnSync(${JSON.stringify(process.execPath)}, ["--test", ${JSON.stringify(failTestFile)}], { stdio: "inherit" });
      spawnSync(${JSON.stringify(process.execPath)}, ["--test", ${JSON.stringify(passTestFile)}], { stdio: "inherit" });
      process.exit(0);
    `);
    const { command: failThenPass } = createProjectVerifyCommand(dataDir, projBatches, repo, {
      commandId: "fail-then-pass",
      name: "先败后过两段真 node --test",
      kind: "test",
      scope: "full",
      command: failThenPassCmd,
    });
    const rFailThenPass = await runProjectVerifyCommand(dataDir, projBatches, repo, { commandId: failThenPass.commandId });
    expect(rFailThenPass.run?.status).toBe("fail");
    expect((rFailThenPass.run?.failedCount ?? 0)).toBeGreaterThanOrEqual(1);
    expect((rFailThenPass.run?.passedCount ?? 0)).toBeGreaterThanOrEqual(2);

    // Consecutive two-batch passing summaries (57 passed + 184 passed) -> accurately accumulated to 241
    const projAccum = "proj-accum-batch";
    const { command: accumCmd } = createProjectVerifyCommand(dataDir, projAccum, repo, {
      commandId: "accum-two-batches",
      name: "连续两段通过汇总累加",
      kind: "test",
      scope: "full",
      command: nodePrintCommand([
        " Test Files  4 passed (4)",
        "      Tests  57 passed (57)",
        " Test Files  9 passed (9)",
        "      Tests  184 passed (184)",
      ]),
    });
    const rAccum = await runProjectVerifyCommand(dataDir, projAccum, repo, { commandId: accumCmd.commandId });
    expect(rAccum.run?.status).toBe("pass");
    expect(rAccum.run?.passedCount).toBe(241);
    expect(rAccum.run?.testCount).toBe(241);
    expect(rAccum.run?.failedCount).toBe(0);

    // 4. Python unittest `Ran 3 tests` missing terminal `OK`/`FAILED` line -> `incomplete_evidence`
    const projPyIncomplete = "proj-py-incomplete";
    const { command: pyUnterminated } = createProjectVerifyCommand(dataDir, projPyIncomplete, repo, {
      commandId: "py-no-ok",
      name: "Python 缺 OK 终态行",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(["Ran 3 tests in 0.011s"]),
    });
    const rPyUnterminated = await runProjectVerifyCommand(dataDir, projPyIncomplete, repo, {
      commandId: pyUnterminated.commandId,
    });
    expect(rPyUnterminated.run?.exitCode).toBe(0);
    expect(rPyUnterminated.run?.status).toBe("incomplete_evidence");
    expect(rPyUnterminated.run?.evidenceComplete).toBe(false);
    expect(rPyUnterminated.state.summary.overallStatus).not.toBe("pass");
  });

  it("R1→R2 补强：模板 confirmAddOnly 必填校验、文件/目录类型冲突不覆盖、旧版本缺项(missing_items)与新版本(updatable)严格分离", async () => {
    const f = await fixture();

    // 1. HTTP route rejects missing `confirmAddOnly` and `confirmAddOnly: false`
    const repoConfirm = createVerifyGitRepo("b3-tpl-confirm");
    const projConfirm = await f.client.createProject({ name: "确认必填项目", cwd: repoConfirm });
    await expect(
      f.client.request(
        `/api/projects/${encodeURIComponent(projConfirm.projectId)}/harness-template/apply`,
        ApplyHarnessTemplateResponseSchema,
        { method: "POST", body: JSON.stringify({ templateId: "sw", version: "1.1" }) },
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.client.request(
        `/api/projects/${encodeURIComponent(projConfirm.projectId)}/harness-template/apply`,
        ApplyHarnessTemplateResponseSchema,
        { method: "POST", body: JSON.stringify({ templateId: "sw", version: "1.1", confirmAddOnly: false }) },
      ),
    ).rejects.toMatchObject({ status: 400 });

    // 2. File/directory type mismatch detection: directory at `ideas.md` + regular file at `stages`
    const repoConflict = createVerifyGitRepo("b3-tpl-type-conflict");
    const ideasDirConflict = path.join(repoConflict, "docs", "harness", "ideas.md");
    fs.mkdirSync(ideasDirConflict, { recursive: true });
    fs.writeFileSync(path.join(ideasDirConflict, "keep-me.txt"), "dir content must survive\n", "utf8");
    const stagesFileConflict = path.join(repoConflict, "docs", "harness", "stages");
    fs.writeFileSync(stagesFileConflict, "file content must survive\n", "utf8");

    const conflictProjInfo = { projectId: "proj-type-conflict", name: "类型冲突项目", cwd: repoConflict };
    const previewConflict = previewProjectHarnessTemplate(f.dataDir, conflictProjInfo, {
      templateId: "sw",
      version: "1.1",
    });
    expect(previewConflict.alreadyAligned).toBe(false);
    expect(previewConflict.add.some((i) => i.relPath === "docs/harness/ideas.md")).toBe(false);
    expect(previewConflict.add.some((i) => i.relPath === "docs/harness/stages")).toBe(false);
    expect(
      previewConflict.extra.some(
        (i) => i.relPath === "docs/harness/ideas.md" && i.summary.includes("磁盘类型冲突"),
      ),
    ).toBe(true);
    expect(
      previewConflict.extra.some(
        (i) => i.relPath === "docs/harness/stages" && i.summary.includes("磁盘类型冲突"),
      ),
    ).toBe(true);

    // Apply with confirmAddOnly: true MUST reject dir-expected/file-on-disk type conflict with HTTP 409 (`类型与模板冲突`) and NEVER overwrite!
    const repoDirConflictOnly = createVerifyGitRepo("b3-tpl-dir-conflict");
    const stagesOnlyFile = path.join(repoDirConflictOnly, "docs", "harness", "stages");
    fs.writeFileSync(stagesOnlyFile, "file content must survive\n", "utf8");
    const dirConflictProj = { projectId: "proj-dir-conflict", name: "目录类型冲突", cwd: repoDirConflictOnly };
    let dirConflictErr: unknown;
    try {
      applyProjectHarnessTemplate(f.dataDir, dirConflictProj, {
        templateId: "sw",
        version: "1.1",
        confirmAddOnly: true,
        expectedCreateRelPaths: [],
      });
    } catch (err) {
      dirConflictErr = err;
    }
    expect(dirConflictErr).toMatchObject({ status: 409 });
    expect(String((dirConflictErr as Error)?.message ?? "")).toContain("类型与模板冲突");
    expect(fs.lstatSync(stagesOnlyFile).isFile()).toBe(true);
    expect(fs.readFileSync(stagesOnlyFile, "utf8")).toBe("file content must survive\n");

    // 3. Old version missing items (`missing_items`) vs complete old version (`updatable`) strictly separated
    const repoVersion = createVerifyGitRepo("b3-tpl-ver-sep");
    const verProjInfo = { projectId: "proj-ver-sep", name: "版本分离项目", cwd: repoVersion };
    const previewV10 = previewProjectHarnessTemplate(f.dataDir, verProjInfo, { templateId: "sw", version: "1.0" });
    const appliedV10 = applyProjectHarnessTemplate(f.dataDir, verProjInfo, {
      templateId: "sw",
      version: "1.0",
      confirmAddOnly: true,
      expectedCreateRelPaths: previewV10.add.map((i) => i.relPath),
    });
    expect(appliedV10.alignment.installedVersion).toBe("1.0");
    expect(appliedV10.alignment.latestVersion).toBe("1.1");
    // All v1.0 items exist -> status MUST be `updatable` with empty `missingRelPaths` (v1.1 additions do NOT pollute `missingRelPaths`)
    expect(appliedV10.alignment.status).toBe("updatable");
    expect(appliedV10.alignment.missingRelPaths).toEqual([]);

    // Remove one item required by installed v1.0 -> status MUST flip to `missing_items` listing the missing v1.0 file
    fs.unlinkSync(path.join(repoVersion, "docs", "harness", "MISTAKES.md"));
    const afterDeleteV10 = getProjectHarnessTemplateAlignment(f.dataDir, verProjInfo);
    expect(afterDeleteV10.status).toBe("missing_items");
    expect(afterDeleteV10.missingRelPaths).toContain("docs/harness/MISTAKES.md");
    expect(afterDeleteV10.missingRelPaths).not.toContain("docs/harness/VERIFY.md");
  });

  it("R1→R2 补强：模板文件项遇磁盘同名目录冲突时 apply 应报 HTTP 409 类型冲突而非误报 403 越界", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-file-dir-conflict-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const repoConflict = createVerifyGitRepo("b3-tpl-file-is-dir");
    const ideasDirConflict = path.join(repoConflict, "docs", "harness", "ideas.md");
    fs.mkdirSync(ideasDirConflict, { recursive: true });
    fs.writeFileSync(path.join(ideasDirConflict, "keep-me.txt"), "dir content must survive\n", "utf8");

    const projInfo = { projectId: "proj-file-dir-conflict", name: "文件遇目录冲突", cwd: repoConflict };
    let fileConflictErr: unknown;
    try {
      applyProjectHarnessTemplate(dataDir, projInfo, {
        templateId: "sw",
        version: "1.1",
        confirmAddOnly: true,
        expectedCreateRelPaths: [],
      });
    } catch (err) {
      fileConflictErr = err;
    }
    expect(fs.lstatSync(ideasDirConflict).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(ideasDirConflict, "keep-me.txt"), "utf8")).toBe("dir content must survive\n");
    expect(fileConflictErr).toMatchObject({ status: 409 });
    expect(String((fileConflictErr as Error)?.message ?? "")).toContain("类型与模板冲突");
  });

  it("Astra R2 终审裁决 B3 四个子进程假绿反例：node:test # cancelled 1 退出0判 fail；截断 JUnit XML 判 incomplete_evidence；多批次前段 Ran 0 tests / 全跳过 + 后段 1 passed 判 zero_tests_fail", async () => {
    const repo = createVerifyGitRepo("b3-astra-r2-fakegreen");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b3-r2-b3-data-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    // ① Node test output containing `# cancelled 1` with swallowed exit code 0 -> MUST be `fail` (NEVER `pass`!)
    const projCancelled = "proj-b3-cancelled";
    const { command: cancelledCmd } = createProjectVerifyCommand(dataDir, projCancelled, repo, {
      commandId: "node-cancelled",
      name: "Node 测试含 cancelled 且退出0",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(
        [
          "TAP version 13",
          "# tests 2",
          "# pass 1",
          "# fail 0",
          "# cancelled 1",
          "# skipped 0",
        ],
        0,
      ),
    });
    const rCancelled = await runProjectVerifyCommand(dataDir, projCancelled, repo, {
      commandId: cancelledCmd.commandId,
    });
    expect(rCancelled.run?.exitCode).toBe(0);
    expect(rCancelled.run?.status).toBe("fail");
    expect(rCancelled.state.summary.overallStatus).not.toBe("pass");
    expect(rCancelled.state.summary.overallStatus).toBe("fail");

    // ② JUnit XML truncated mid-`<testcase>` (unclosed) with exit code 0 -> MUST be `incomplete_evidence`!
    const projTruncXml = "proj-b3-trunc-xml";
    const { command: truncXmlCmd } = createProjectVerifyCommand(dataDir, projTruncXml, repo, {
      commandId: "junit-truncated",
      name: "截断未闭合 JUnit XML",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(
        [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<testsuites tests="2" failures="0">',
          '  <testsuite name="suite" tests="2" failures="0">',
          '    <testcase name="ok1"/>',
          '    <testcase name="cut-off"',
        ],
        0,
      ),
    });
    const rTruncXml = await runProjectVerifyCommand(dataDir, projTruncXml, repo, {
      commandId: truncXmlCmd.commandId,
    });
    expect(rTruncXml.run?.exitCode).toBe(0);
    expect(rTruncXml.run?.status).toBe("incomplete_evidence");
    expect(rTruncXml.run?.evidenceComplete).toBe(false);
    expect(rTruncXml.state.summary.overallStatus).not.toBe("pass");

    // ③-a Multi-batch command: first batch `Ran 0 tests` + second batch `1 passed` -> MUST be `zero_tests_fail`, NEVER `pass`!
    const projZeroThenPass = "proj-b3-zero-then-pass";
    const { command: zeroThenPassCmd } = createProjectVerifyCommand(dataDir, projZeroThenPass, repo, {
      commandId: "zero-then-pass",
      name: "多批次前段 Ran 0 tests 后段 1 passed",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(
        [
          "Ran 0 tests in 0.001s",
          "",
          "OK",
          " Test Files  1 passed (1)",
          "      Tests  1 passed (1)",
        ],
        0,
      ),
    });
    const rZeroThenPass = await runProjectVerifyCommand(dataDir, projZeroThenPass, repo, {
      commandId: zeroThenPassCmd.commandId,
    });
    expect(rZeroThenPass.run?.exitCode).toBe(0);
    expect(rZeroThenPass.run?.status).toBe("zero_tests_fail");
    expect(rZeroThenPass.run?.zeroTestGuard).toBe("zero_tests_blocked");
    expect(rZeroThenPass.state.summary.overallStatus).not.toBe("pass");

    // ③-b Multi-batch command: first batch `3 skipped (3)` (all skipped) + second batch `1 passed` -> MUST be `zero_tests_fail`, NEVER `pass`!
    const projAllSkipThenPass = "proj-b3-allskip-then-pass";
    const { command: allSkipThenPassCmd } = createProjectVerifyCommand(dataDir, projAllSkipThenPass, repo, {
      commandId: "allskip-then-pass",
      name: "多批次前段全跳过后段 1 passed",
      kind: "test",
      scope: "full",
      command: nodePrintCommand(
        [
          " Test Files  1 skipped (1)",
          "      Tests  3 skipped (3)",
          " Test Files  1 passed (1)",
          "      Tests  1 passed (1)",
        ],
        0,
      ),
    });
    const rAllSkipThenPass = await runProjectVerifyCommand(dataDir, projAllSkipThenPass, repo, {
      commandId: allSkipThenPassCmd.commandId,
    });
    expect(rAllSkipThenPass.run?.exitCode).toBe(0);
    expect(rAllSkipThenPass.run?.status).toBe("zero_tests_fail");
    expect(rAllSkipThenPass.run?.zeroTestGuard).toBe("zero_tests_blocked");
    expect(rAllSkipThenPass.state.summary.overallStatus).not.toBe("pass");
  });
});
