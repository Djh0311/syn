import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { isCapabilityEligibleForSynLocal } from "../src/account-gateway/synHubLocalBridge";
import { resolveMentionTargets } from "../src/kernel/rooms/roomSteward";
import { deliverBotMessageTurn } from "../src/kernel/bots/botMessageDelivery";
import { SwitchGuard } from "../src/kernel/upgrade/switchGuard";
import { assertSafeRelativePath } from "../src/kernel/upgrade/releaseFeed";
import { buildWinUpdaterPs1Script } from "../src/main/winUpdaterHandoff";
import { writeDesktopRecoveryLaunchersInDir } from "../src/shared/desktopUpgrade/recoveryLaunchers";
import { SHARED_CAPABILITY_SPEC_MAP } from "../src/shared/capabilitySpecs";
import { requestDetails } from "../src/kernel/usage/requestProjection";
import { extractThreadImages } from "../src/renderer/widgets/ChatCore/threadImageGallery";
import { createSkillCatalog } from "../src/kernel/skills/skillCatalog";
import { parseInboxDeepLink, parseRoomDeepLink } from "../src/shared/evolutionProtocol";
import { redactImageData, redactSecrets, redactValue } from "../src/shared/redaction";
import { classifyArtifactVerdict, classifyAuthorizeOnceFreeText } from "../src/kernel/memory/decisionHelpers";
import * as overviewDecisions from "../src/kernel/memory/overviewDecisions";
import type { AssignedRecord } from "../src/kernel/usage/aggregate";
import type { RoomMember } from "../src/shared/contracts/rooms";
import type { TranscriptItem } from "../src/shared/protocol";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-w2-p56-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/**
 * 16 条历史自由输入反例（原题出自 docs/harness/reports/syn-code-audit-2026-12-15-evidence.md#L83-L174
 * 与 docs/harness/MISTAKES.md 2026-12-15 教训）。
 * 严禁删除或替换！口径 3A 下及任何重构前后都必须全部保守保持非放行（不得触发 authorize_once confirmed）。
 */
const HISTORICAL_16_AUTHORIZE_COUNTEREXAMPLES = [
  "同意推送延期至下月",
  "同意推送延迟至另行通知",
  "确认放行以测试通过为准",
  "同意推送前先运行测试脚本",
  "同意推送。仅限周五晚上推送代码",
  "同意推送。周五晚上再提交代码",
  "同意推送。仅周五可推送代码",
  "同意推送. 仅周五可推送代码",
  "同意执行周五凌晨重启服务",
  "同意推送具体时间听我通知",
  "同意推送代码具体时间听我通知",
  "同意推送时间看群消息",
  "同意推送听主管命令",
  "同意执行两小时后发送通知",
  "同意执行次日发送通知",
  "同意推送改为定时发送通知",
] as const;

describe("Wave 2 · 包 2A · 底座 5（助手/队列/讨论组/升级/syn-local/能力单源）", () => {
  it("synHubLocalBridge excludes send_bot_message, upgrade_rollback, and desktop_upgrade_rollback", () => {
    for (const id of [
      "send_bot_message",
      "upgrade_rollback",
      "desktop_upgrade_rollback",
      "upgrade_apply",
      "desktop_upgrade_apply",
    ]) {
      expect(isCapabilityEligibleForSynLocal(id), id).toBe(false);
    }
    expect(isCapabilityEligibleForSynLocal("list_projects")).toBe(true);
  });

  it("botMessageDelivery does not overwrite modified worktree attachments during retry sync", async () => {
    const dir = tempDir("syn-w2-att-");
    const mainCwd = path.join(dir, "main");
    const wtCwd = path.join(dir, "wt");
    const relPath = `.syn/attachments/${randomUUID()}-spec.txt`;
    putFile(path.join(mainCwd, relPath), "OLD_MAIN_BYTES");
    const wtFile = putFile(path.join(wtCwd, relPath), "MODIFIED_WORKTREE_BYTES");

    const nowIso = new Date().toISOString();
    const project = { projectId: "p1", machineId: "m1", name: "P", cwd: mainCwd, isSystem: false, createdAt: nowIso, updatedAt: nowIso };
    const thread = {
      threadId: "t1",
      projectId: "p1",
      entryId: "mock",
      title: "T",
      status: "idle" as const,
      archived: false,
      queuedCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const bot = {
      botId: "b1",
      name: "Bot",
      projectId: "p1",
      entryId: "mock",
      sessionMode: "persistent" as const,
      status: "idle" as const,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const result = await deliverBotMessageTurn({
      id: "b1",
      bot: bot as never,
      thread: thread as never,
      req: {
        text: "retry",
        requestId: randomUUID(),
        attachments: [{ relPath, name: "spec.txt", mimeType: "text/plain", sizeBytes: 14 }],
      },
      appliedPermission: true,
      db: {
        project: () => project,
        thread: () => thread,
        sql: { prepare: () => ({ run: vi.fn() }) },
      } as never,
      isThreadBusy: () => false,
      startThreadTurn: async () => ({ runId: "r1" }),
      enqueueThreadTurn: async () => ({ runId: "r1" }),
      patchBot: () => bot as never,
      worktree: {
        status: "active",
        path: wtCwd,
        branch: "wt-1",
        baseSha: "0".repeat(40),
        cleanupStatus: "pending",
        createdAt: nowIso,
      } as never,
    }).catch((err: unknown) => err);

    // Either rejects with conflict (409) OR preserves worktree bytes untouched — MUST NEVER overwrite with OLD_MAIN_BYTES!
    expect(fs.readFileSync(wtFile, "utf8")).toBe("MODIFIED_WORKTREE_BYTES");
    if (result instanceof Error) {
      expect((result as { status?: number }).status).toBe(409);
    }
  });

  it("roomSteward.resolveMentionTargets excludes disabled and removed members", () => {
    const members = [
      { memberId: "m-on", label: "启用席位", entryId: "mock", role: "member", enabled: true },
      { memberId: "m-off", label: "停用席位", entryId: "mock", role: "member", enabled: false },
    ] as unknown as RoomMember[];
    const targets = resolveMentionTargets(members, "@启用席位 @已删席位 请回答");
    const ids = targets.map((t) => t.memberId);
    expect(ids).toContain("m-on");
    expect(ids).not.toContain("m-off");
    expect(ids).not.toContain("m-deleted");

    // Directly mentioning a disabled member must throw 409 rather than dispatching to it.
    expect(() => resolveMentionTargets(members, "@停用席位 请回答")).toThrow();
  });

  it("releaseFeed rejects path traversal relative paths", () => {
    for (const bad of ["../escape.tar.gz", "/etc/passwd", "a/../../b", "sub\\..\\evil"]) {
      expect(() => assertSafeRelativePath(bad), bad).toThrow();
    }
    expect(assertSafeRelativePath("0.3.16/syn-wsl.tar.gz")).toBe("0.3.16/syn-wsl.tar.gz");
  });

  it("winUpdaterHandoff & recoveryLaunchers include SessionId -gt 0 guard and reject control chars/smart quotes", () => {
    const ps1 = buildWinUpdaterPs1Script({
      targetPid: 1234,
      packageDir: "C:\\syn\\pkg",
      installDir: "C:\\syn\\app",
      backupId: "bak-1",
      targetVersion: "0.3.16",
      dataDir: "C:\\syn\\data",
      bootGuardPath: "C:\\syn\\data\\guard.json",
      relaunchAfter: true,
    });
    expect(ps1).toMatch(/SessionId\s*-gt\s*0/i);

    for (const badValue of ["C:\\bad\npath", "C:\\bad\rpath", "C:\\bad\u2018quote", "C:\\bad\u2019quote"]) {
      expect(
        () =>
          buildWinUpdaterPs1Script({
            targetPid: 1234,
            packageDir: badValue,
            installDir: "C:\\syn\\app",
            backupId: "bak-1",
            targetVersion: "0.3.16",
            dataDir: "C:\\syn\\data",
            relaunchAfter: true,
          }),
        JSON.stringify(badValue),
      ).toThrow();
    }

    const recDir = tempDir("syn-w2-rec-");
    writeDesktopRecoveryLaunchersInDir(recDir, { portable: false });
    const psFiles = fs.readdirSync(recDir).filter((f) => f.endsWith(".ps1"));
    expect(psFiles.length).toBeGreaterThan(0);
    const recContent = psFiles.map((f) => fs.readFileSync(path.join(recDir, f), "utf8")).join("\n");
    expect(recContent).toMatch(/SessionId\s*-gt\s*0/i);
  });

  it("SwitchGuard reports busy blockers and blocks upgrade_apply / upgrade_rollback while busy", () => {
    const guard = new SwitchGuard(() => ["活跃回合运行中"]);
    expect(() => guard.check()).toThrow(/升级已延后|活跃回合/);
  });

  it("capabilitySpecs defines SSOT schemas for read_thread, gateway_accounts_list, and run_tool", () => {
    expect(SHARED_CAPABILITY_SPEC_MAP.has("read_thread")).toBe(true);
    expect(SHARED_CAPABILITY_SPEC_MAP.has("gateway_accounts_list")).toBe(true);
    expect(SHARED_CAPABILITY_SPEC_MAP.has("run_tool")).toBe(true);
  });

  it("automationDomain forwards trace and validates effective requested modelId", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const proj = await f.project();
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const created = await f.client.createBot({
      name: "TraceBot",
      projectId: proj.projectId,
      entryId: "mock",
      mode: "persistent",
      recipeContent: "按用户任务执行",
    });

    // Invalid requested modelId must be rejected BEFORE creating a thread / mutating activeThreadId.
    const badRes = await fetch(f.url + `/api/bots/${created.botId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "hi", requestId: randomUUID(), modelId: "nonexistent-model-xyz" }),
    });
    expect([400, 404]).toContain(badRes.status);
    const listAfterBad = (await (
      await fetch(f.url + "/api/bots", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as Array<{ botId: string; activeThreadId?: string | null }> | { bots?: Array<{ botId: string; activeThreadId?: string | null }> };
    const botAfterBad = (Array.isArray(listAfterBad) ? listAfterBad : (listAfterBad.bots ?? [])).find(
      (b) => b.botId === created.botId,
    );
    expect(botAfterBad).toBeTruthy();
    expect(botAfterBad?.activeThreadId ?? null).toBeNull();

    // Valid send carrying trace header MUST forward trace to downstream turn (runId preserved).
    const traceRunId = "trace-run-e2e-" + randomUUID().slice(0, 8);
    const traceCallId = "call-e2e-" + randomUUID().slice(0, 8);
    const okRes = await fetch(f.url + `/api/bots/${created.botId}/messages`, {
      method: "POST",
      headers: {
        ...headers,
        "x-syn-run-id": traceRunId,
        "x-syn-call-id": traceCallId,
      },
      body: JSON.stringify({ text: "plain", requestId: randomUUID(), delivery: "queue" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { runId: string; thread: { threadId: string } };
    expect(okBody.runId).toBe(traceRunId);
    await f.done(okBody.thread.threadId);
  });
});

describe("Wave 2 · 包 2B · 底座 6（口径 3A / 核账 5 ID / 画廊灯箱 / Skill 去重 / 深链 / 脱敏）", () => {
  it("口径 3A: keeps ALL 16 historical counterexamples AND unconfirmed free-text affirmations conservative (never confirmed/accept)", () => {
    // [旧预期 → 新预期 → 依据：本人 2026-12-24 拍板口径 3A + MISTAKES.md 2026-12-15 历史 16 条反例教训]
    // 旧预期：部分无条件中文自由文本（如“好的”“可以”）通过脆弱正则触发 authorize_once confirmed 或 artifact accept；
    // 新预期：authorize_once 与 accept_artifact 只认显式按钮/结构化确认，全部自由输入一律保守（非 confirmed / 非 accept）。
    for (const sample of HISTORICAL_16_AUTHORIZE_COUNTEREXAMPLES) {
      expect(classifyAuthorizeOnceFreeText(sample), sample).not.toBe("confirmed");
    }
    for (const bareAffirmation of ["好的", "可以", "行，发吧", "同意执行", "没问题，继续", "OK"]) {
      expect(classifyAuthorizeOnceFreeText(bareAffirmation), bareAffirmation).not.toBe("confirmed");
      expect(classifyArtifactVerdict(bareAffirmation), bareAffirmation).not.toBe("accept");
    }
  });

  it("exports unified resolveEffectiveOverviewTodos arbitrator in overviewDecisions", () => {
    const fn = (overviewDecisions as Record<string, unknown>).resolveEffectiveOverviewTodos;
    expect(typeof fn).toBe("function");
  });

  it("requestProjection preserves all 5 receipt correlation IDs on projected usage rows", () => {
    const rec = {
      provider: "codex",
      sessionId: "s1",
      ts: Date.now(),
      model: "gpt-6.1-sol",
      uncachedInputTokens: 100,
      cachedInputTokens: 20,
      cacheCreationTokens: 0,
      outputTokens: 30,
      reasoningTokens: 0,
      estimatedUsd: 0.01,
      priceKnown: true,
      threadId: "t1",
      projectId: "p1",
      ledgerRow: {
        id: "row-1",
        synCallId: "call-abc",
        requestId: "req-123",
        requestIds: ["req-123", "req-124"],
        upstreamReceiptId: "up-999",
        upstreamReceiptIds: ["up-999", "up-1000"],
      },
    } as unknown as AssignedRecord;
    const projected = requestDetails(rec, 0) as Record<string, unknown>;
    expect(projected.synCallId).toBe("call-abc");
    expect(projected.requestId).toBe("req-123");
    expect(projected.requestIds).toEqual(["req-123", "req-124"]);
    expect(projected.upstreamReceiptId).toBe("up-999");
    expect(projected.upstreamReceiptIds).toEqual(["up-999", "up-1000"]);
  });

  it("threadImageGallery strips fenced code blocks and supports parenthesized paths", () => {
    const item: TranscriptItem = {
      itemId: "i1",
      threadId: "t1",
      type: "assistant",
      createdAt: new Date().toISOString(),
      text: [
        "```md",
        "![fake-in-code](ghost/in-fence.png)",
        "```",
        "![real](assets/screen(1).png)",
      ].join("\n"),
    } as TranscriptItem;
    const imgs = extractThreadImages([item], { nodeId: "n1", projectId: "p1", threadId: "t1" });
    expect(imgs.map((i) => i.src)).not.toContain("ghost/in-fence.png");
    expect(imgs.some((i) => i.src.includes("screen(1).png"))).toBe(true);
  });

  it("skillCatalog deduplicates identical global skills by (skillName, contentSha256), merges sources[], redacts email paths, and rejects hardlinks", () => {
    const dir = tempDir("syn-w2-skill-");
    const home = path.join(dir, "home");
    const isolatedHome = path.join(dir, "official-agy", "homes", "alice_at_example.com");
    const emailHome = path.join(dir, "user@example.com-home");
    const body = "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\nConsistent content.\n";
    putFile(path.join(home, ".agents", "skills", "demo-skill", "SKILL.md"), body);
    putFile(path.join(isolatedHome, ".gemini", "config", "skills", "demo-skill", "SKILL.md"), body);
    putFile(path.join(emailHome, ".claude", "skills", "demo-skill", "SKILL.md"), body);

    // Hardlink attack must be skipped (nlink > 1).
    const secretTarget = putFile(path.join(dir, "outside-secret.md"), "---\nname: evil-link\ndescription: X\n---\nSECRET");
    const hardlinkDir = path.join(home, ".agents", "skills", "evil-link");
    fs.mkdirSync(hardlinkDir, { recursive: true });
    fs.linkSync(secretTarget, path.join(hardlinkDir, "SKILL.md"));

    const catalog = createSkillCatalog({
      machineId: "mach-skill-qa",
      machineName: "QA Box",
      userHome: home,
      homes: [home, isolatedHome, emailHome],
    });
    const list = catalog.listSkills();
    const demo = list.items.filter((s) => s.name === "demo-skill");
    expect(demo).toHaveLength(1);
    const sources = (demo[0] as unknown as { sources?: unknown[] }).sources ?? [];
    expect(sources.length).toBeGreaterThanOrEqual(3);
    expect(list.items.some((s) => s.name === "evil-link")).toBe(false);
    expect(JSON.stringify(demo[0])).not.toContain("user@example.com");
    expect(JSON.stringify(demo[0])).not.toContain("alice_at_example.com");
  });

  it("evolutionProtocol parses syn://rooms/ deep links and inbox itemId", () => {
    expect(parseRoomDeepLink("syn://rooms/room-42?round=r-7")).toEqual({
      roomId: "room-42",
      roundId: "r-7",
    });
    expect(parseInboxDeepLink("syn://inbox?itemId=abc-123")).toMatchObject({
      isInbox: true,
      itemId: "abc-123",
    });
  });

  it("redaction masks AIzaSy, ASIA, URL credentials, and narrows false positives for token usage, loopback ?state=, and /9j/", () => {
    const geminiKey = "AIzaSy" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q";
    const awsTempKey = "ASIA" + "IOSFODNN7EXAMPLE";
    expect(redactSecrets(`key=${geminiKey}`)).not.toContain(geminiKey);
    expect(redactSecrets(`aws=${awsTempKey}`)).not.toContain(awsTempKey);

    const urlObj = new URL("https://user:supersecretpass@example.com/path?token=mysecrettok");
    const redactedUrl = redactValue({ url: urlObj });
    expect(JSON.stringify(redactedUrl)).not.toContain("supersecretpass");

    // Narrowed false positives:
    expect(redactSecrets("token usage: 12k tokens used")).toContain("token usage: 12k");
    expect(redactImageData("path /9j/short is normal text")).toContain("/9j/short");
    const loopbackAuth = "http://127.0.0.1:18940/callback?state=keep-or-check";
    expect(redactSecrets(loopbackAuth)).toContain("127.0.0.1:18940");
  });
});
