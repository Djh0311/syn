import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stampMessageInvocationInput } from "../src/cli/workbench";
import {
  collectMondayEvolutionPromptLines,
  listReworkEvolution,
  markMondayEvolutionProposalsDelivered,
  recordReworkOccurrence,
  resolveEvolutionDecision,
  revertMorningDecisionOnEvolution,
} from "../src/kernel/evolution/reworkEvolution";
import conversationsDomain from "../src/kernel/modules/conversations";
import type { KernelContext } from "../src/kernel/modules/context";
import { initialDispatchHint } from "../src/shared/capabilitySpecs";
import { fixture } from "./kernelFixture";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("W1-1 Dispatch: 5,000/5,001 boundary, pure-labor vs ordinary hint, no repeat on send_message", () => {
  it("enforces exact 5,000 vs 5,001 Unicode code-point boundary and separates ordinary vs isolated pure-labor guidance", () => {
    expect(initialDispatchHint("甲".repeat(5000), false)).toEqual({});
    expect(initialDispatchHint("甲".repeat(5000), true)).toEqual({});
    // N4: 4,999 CJK + 1 emoji = 5,000 code points (UTF-16 length 5,001) -> no hint; 5,001 code points -> hint
    expect(initialDispatchHint("甲".repeat(4999) + "😀", false)).toEqual({});
    expect(initialDispatchHint("甲".repeat(4999) + "😀", true)).toEqual({});
    expect(initialDispatchHint("甲".repeat(5000) + "😀", false).dispatchHint).toContain("read_thread");

    const ordinary = initialDispatchHint("乙".repeat(5001), false).dispatchHint ?? "";
    expect(ordinary).toContain("read_thread");
    expect(ordinary).toContain("原对话编号");

    const pureLabor = initialDispatchHint("乙".repeat(5001), true).dispatchHint ?? "";
    expect(pureLabor).toContain("相对路径");
    expect(pureLabor).toContain("脱敏");
    expect(pureLabor).not.toContain("read_thread");
  });

  it("delivers 5,000 & 5,001 char prompts untruncated via spawn_subagent and create_thread(firstMessage), and never repeats hint on send_message", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const project = await f.project();
    const parent = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "主管" });
    const invokeCap = async (id: string, input: Record<string, unknown>) => {
      const resp = await fetch(`${f.url}/api/capabilities/${id}/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ input }),
      });
      expect(resp.status).toBe(200);
      return ((await resp.json()) as { result: Record<string, unknown> }).result;
    };
    const exact5000 = "A".repeat(5000);
    const over5001 = "B".repeat(5000) + "Z";

    // 1. spawn_subagent at 5,000 chars -> no dispatchHint, full text delivered
    const spawn5000 = await invokeCap("spawn_subagent", {
      projectId: project.projectId,
      parentThreadId: parent.threadId,
      entryId: "mock",
      title: "子代理-5000",
      task: exact5000,
    });
    expect(spawn5000.dispatchHint).toBeUndefined();
    const d5000 = await f.done(String(spawn5000.threadId));
    expect(d5000.items.find((i) => i.type === "user")?.text).toBe(exact5000);

    // 2. spawn_subagent at 5,001 chars -> untruncated, ordinary dispatchHint attached
    const spawn5001 = await invokeCap("spawn_subagent", {
      projectId: project.projectId,
      parentThreadId: parent.threadId,
      entryId: "mock",
      title: "子代理-5001",
      task: over5001,
    });
    expect(String(spawn5001.dispatchHint ?? "")).toContain("read_thread");
    expect(String(spawn5001.dispatchHint ?? "")).toContain("原对话编号");
    const subThreadId = String(spawn5001.threadId);
    expect((await f.done(subThreadId)).items.find((i) => i.type === "user")?.text).toBe(over5001);

    // 3. Subsequent send_message > 5,000 chars -> NEVER repeats dispatchHint
    const followUp = await invokeCap("send_message", { threadId: subThreadId, text: "C".repeat(5500) });
    expect(followUp.dispatchHint).toBeUndefined();
    await f.done(subThreadId);

    // 4. create_thread(firstMessage) at 5,000 vs 5,001 chars via capability registry
    const ct5000 = await invokeCap("create_thread", {
      projectId: project.projectId,
      parentThreadId: parent.threadId,
      entryId: "mock",
      title: "建窗-5000",
      firstMessage: { text: exact5000, requestId: randomUUID() },
    });
    expect(ct5000.dispatchHint).toBeUndefined();
    expect((await f.done(String(ct5000.threadId))).items.find((i) => i.type === "user")?.text).toBe(exact5000);

    const ct5001 = await invokeCap("create_thread", {
      projectId: project.projectId,
      parentThreadId: parent.threadId,
      entryId: "mock",
      title: "建窗-5001",
      firstMessage: { text: over5001, requestId: randomUUID() },
    });
    expect(String(ct5001.dispatchHint ?? "")).toContain("read_thread");
    expect(String(ct5001.dispatchHint ?? "")).toContain("原对话编号");
    expect((await f.done(String(ct5001.threadId))).items.find((i) => i.type === "user")?.text).toBe(over5001);
  });

  it("attaches pure-labor hint (without read_thread) in conversations domain wrapper for spawn_subagent and create_thread(firstMessage)", async () => {
    const dir = makeTempDir("syn-w1-1-domain-");
    const over5001 = "P".repeat(5001);
    const definitions = [
      {
        id: "spawn_subagent",
        handler: vi.fn(async () => ({
          threadId: "th-pl-1",
          entryId: "lenny",
          modelId: "lenny/apikey/pure-labor/auto",
          pureLabor: true,
        })),
      },
      {
        id: "create_thread",
        handler: vi.fn(async () => ({
          threadId: "th-pl-2",
          entryId: "lenny",
          modelId: "lenny/apikey/pure-labor/auto",
        })),
      },
      { id: "send_message", handler: vi.fn(async () => ({ runId: "r-1" })) },
    ];
    const fakeCtx = {
      dir,
      definitions,
      store: { append: vi.fn() },
      bus: { emit: vi.fn() },
      events: { on: vi.fn() },
      entry: (id: string) => ({ id, label: id, command: "node", args: [], installed: true, capabilities: {}, models: [] }),
      engine: { meta: { thread: (t: unknown) => t, project: (p: unknown) => p, prune: vi.fn() }, sendMessage: vi.fn() },
      db: { projects: () => [], threads: () => [] },
    } as unknown as KernelContext;

    conversationsDomain.init?.(fakeCtx);

    const callHandler = (idx: number, input: Record<string, unknown>) =>
      (definitions[idx].handler as (arg: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>)(input, {});

    const rSpawn = await callHandler(0, { task: over5001 });
    expect(String(rSpawn.dispatchHint ?? "")).toContain("相对路径");
    expect(String(rSpawn.dispatchHint ?? "")).toContain("脱敏");
    expect(String(rSpawn.dispatchHint ?? "")).not.toContain("read_thread");

    const rEmoji5000 = await callHandler(0, { task: "甲".repeat(4999) + "😀" });
    expect(rEmoji5000.dispatchHint).toBeUndefined();

    const rCreate = await callHandler(1, { firstMessage: { text: over5001 } });
    expect(String(rCreate.dispatchHint ?? "")).toContain("相对路径");
    expect(String(rCreate.dispatchHint ?? "")).toContain("脱敏");
    expect(String(rCreate.dispatchHint ?? "")).not.toContain("read_thread");

    const rSend = await callHandler(2, { text: over5001 });
    expect(rSend.dispatchHint).toBeUndefined();
  });

  it("stamps parentThreadId, projectId, and firstMessage origin in workbench stampMessageInvocationInput", () => {
    vi.stubEnv("SYN_V2_THREAD_ID", "th-host-99");
    vi.stubEnv("SYN_V2_PROJECT_ID", "proj-host-7");

    const stampedSpawn = stampMessageInvocationInput(
      "spawn_subagent",
      { task: "do work", creationSource: "user" },
      "mcp",
    );
    expect(stampedSpawn.parentThreadId).toBe("th-host-99");
    expect(stampedSpawn.projectId).toBe("proj-host-7");
    expect(stampedSpawn.creationSource).toBeUndefined();
    expect(stampedSpawn.createdBy).toBe("agent:th-host-99");

    const stampedCreate = stampMessageInvocationInput(
      "create_thread",
      { entryId: "mock", firstMessage: { text: "hello", creationSource: "user" } },
      "mcp",
    );
    expect(stampedCreate.parentThreadId).toBe("th-host-99");
    expect(stampedCreate.projectId).toBe("proj-host-7");
    const firstMsg = stampedCreate.firstMessage as Record<string, unknown>;
    expect(firstMsg.creationSource).toBeUndefined();
    expect(firstMsg.createdBy).toBe("agent:th-host-99");

    const stampedNested = stampMessageInvocationInput(
      "invoke_command",
      {
        commandId: "create_thread",
        input: {
          parentThreadId: "th-explicit",
          projectId: "proj-explicit",
          firstMessage: { text: "nested", creationSource: "user" },
        },
      },
      "mcp",
    );
    const nestedIn = stampedNested.input as Record<string, unknown>;
    expect(nestedIn.parentThreadId).toBe("th-explicit");
    expect(nestedIn.projectId).toBe("proj-explicit");
    expect((nestedIn.firstMessage as Record<string, unknown>).creationSource).toBeUndefined();
    expect((nestedIn.firstMessage as Record<string, unknown>).createdBy).toBe("agent:th-host-99");
  });
});

describe("W1-1 Evolution: Monday cross-project owner_quote aggregation, exclusions, and no auto-global-rules", () => {
  const MONDAY = "2027-01-04";
  const TUESDAY = "2027-01-05";
  const NOW_MS = Date.parse("2027-01-04T09:00:00+08:00");

  function seedQuote(
    dir: string,
    opts: {
      projectId: string;
      projectName: string;
      issueKey: string;
      threadId: string;
      itemId: string;
      quote: string;
      sourceKind?: "owner_quote" | "ai_inference" | "verified_receipt";
      at?: string;
    },
  ) {
    return recordReworkOccurrence(dir, {
      issueKey: opts.issueKey,
      projectId: opts.projectId,
      projectName: opts.projectName,
      title: `规范-${opts.issueKey}`,
      summary: "汇总前先核对真实返回字段",
      threadId: opts.threadId,
      itemId: opts.itemId,
      ownerQuote: opts.quote,
      sourceKind: opts.sourceKind ?? "owner_quote",
      at: opts.at ?? "2027-01-03T10:00:00.000Z",
    });
  }

  it("promotes same base issueKey across >=2 projects with independent verified owner_quote on Monday only", () => {
    const dir = makeTempDir("syn-w1-1-evo-ok-");
    seedQuote(dir, {
      projectId: "proj-a", projectName: "项目甲", issueKey: "proj-a:verify-real-field",
      threadId: "th-a1", itemId: "item-a1", quote: "别猜字段，先看真实返回再汇报",
    });
    seedQuote(dir, {
      projectId: "proj-b", projectName: "项目乙", issueKey: "proj-b:verify-real-field",
      threadId: "th-b1", itemId: "item-b1", quote: "这里又没核对真实返回就直接写了",
    });

    const tue = collectMondayEvolutionPromptLines(dir, { day: TUESDAY, nowMs: NOW_MS, readOnly: true });
    expect(tue.isMonday).toBe(false);
    expect(tue.candidateLines).toEqual([]);

    const mon = collectMondayEvolutionPromptLines(dir, { day: MONDAY, nowMs: NOW_MS, readOnly: false, markDelivered: true });
    expect(mon.isMonday).toBe(true);
    expect(mon.candidateLines).toHaveLength(1);
    expect(mon.candidateLines[0]).toContain("跨项目同类纠错候选 [verify-real-field]");
    expect(mon.candidateLines[0]).toContain("项目甲、项目乙");
    expect(mon.candidateLines[0]).toContain("仅提议，批准前不写入全局规则或修改配置");
    expect(mon.deliveredIssueKeys).toEqual(["proj-a:verify-real-field"]);
  });

  it("excludes ai_inference, reposted same (threadId,itemId), single-project already-qualified duplicates, and closed entries", () => {
    const dir = makeTempDir("syn-w1-1-evo-excl-");

    // 1. ai_inference across 2 projects -> excluded
    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:ai-only",
      threadId: "t-ai-1", itemId: "i-ai-1", quote: "AI猜测的返工", sourceKind: "ai_inference",
    });
    seedQuote(dir, {
      projectId: "p2", projectName: "乙", issueKey: "p2:ai-only",
      threadId: "t-ai-2", itemId: "i-ai-2", quote: "AI猜测的返工2", sourceKind: "ai_inference",
    });

    // 2. Same (threadId, itemId) reposted across 2 projects -> excluded
    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:reposted-quote",
      threadId: "t-shared", itemId: "i-shared", quote: "同一句原话重贴",
    });
    seedQuote(dir, {
      projectId: "p2", projectName: "乙", issueKey: "p2:reposted-quote",
      threadId: "t-shared", itemId: "i-shared", quote: "同一句原话重贴",
    });

    // 3. Single project already qualified (>=2 occurrences) + another project has 1 -> single card only, no duplicate cross-project card
    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:single-ready",
      threadId: "t-s1", itemId: "i-s1", quote: "单项目第一次纠偏",
    });
    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:single-ready",
      threadId: "t-s2", itemId: "i-s2", quote: "单项目第二次纠偏",
    });
    seedQuote(dir, {
      projectId: "p2", projectName: "乙", issueKey: "p2:single-ready",
      threadId: "t-s3", itemId: "i-s3", quote: "另一项目也有一条",
    });

    // 4. Closed (archived & expired) entries -> excluded
    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:closed-case",
      threadId: "t-c1", itemId: "i-c1", quote: "将要归档的条目1",
    });
    seedQuote(dir, {
      projectId: "p2", projectName: "乙", issueKey: "p2:closed-case",
      threadId: "t-c2", itemId: "i-c2", quote: "将要归档的条目2",
    });
    markMondayEvolutionProposalsDelivered(dir, ["p1:closed-case"], MONDAY, NOW_MS);
    resolveEvolutionDecision(dir, { issueKey: "p1:closed-case", action: "reject", nowMs: NOW_MS });

    seedQuote(dir, {
      projectId: "p1", projectName: "甲", issueKey: "p1:expired-case",
      threadId: "t-e1", itemId: "i-e1", quote: "过期候选1",
    });
    seedQuote(dir, {
      projectId: "p2", projectName: "乙", issueKey: "p2:expired-case",
      threadId: "t-e2", itemId: "i-e2", quote: "过期候选2",
    });
    markMondayEvolutionProposalsDelivered(dir, ["p1:expired-case"], MONDAY, NOW_MS - 8 * 86_400_000);

    const mon = collectMondayEvolutionPromptLines(dir, { day: MONDAY, nowMs: NOW_MS, readOnly: true });
    expect(mon.candidateLines).toHaveLength(1);
    expect(mon.candidateLines[0]).toContain("[p1:single-ready]");
    const joined = mon.candidateLines.join("\n");
    expect(joined).not.toContain("跨项目同类纠错候选");
    expect(joined).not.toContain("ai-only");
    expect(joined).not.toContain("reposted-quote");
    expect(joined).not.toContain("closed-case");
    expect(joined).not.toContain("expired-case");
  });

  it("supports approve, reject, and revoke across member entries without ever writing global rules", () => {
    const dir = makeTempDir("syn-w1-1-evo-act-");
    seedQuote(dir, {
      projectId: "pA", projectName: "电商", issueKey: "pA:no-guess-status",
      threadId: "th-1", itemId: "it-1", quote: "不要猜状态，跑完真命令再报",
    });
    seedQuote(dir, {
      projectId: "pB", projectName: "工具", issueKey: "pB:no-guess-status",
      threadId: "th-2", itemId: "it-2", quote: "同样的问题，别口头猜状态",
    });

    const delivered = collectMondayEvolutionPromptLines(dir, { day: MONDAY, nowMs: NOW_MS, markDelivered: true });
    const repKey = delivered.deliveredIssueKeys[0];
    expect(repKey).toBe("pA:no-guess-status");

    // Approve -> fans out to both members, generates applied artifact, never writes global rules
    const approved = resolveEvolutionDecision(dir, {
      issueKey: repKey, action: "approve", decisionText: "批准形成补丁建议", nowMs: NOW_MS,
    });
    expect(approved.status).toBe("approved");
    expect(approved.appliedAction?.receiptMessage).toContain("未修改运行配置");
    expect(approved.appliedAction?.receiptMessage).toContain("未覆盖 Obsidian 正式决定文档");
    const appliedJsonPath = path.join(dir, "modules/evolution", approved.appliedAction!.artifactRelPath);
    const appliedMdPath = path.join(dir, "modules/evolution", approved.appliedAction!.markdownRelPath);
    expect(fs.existsSync(appliedJsonPath)).toBe(true);
    expect(fs.existsSync(appliedMdPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, "unified-config.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "global-rules.md"))).toBe(false);
    expect(listReworkEvolution(dir, NOW_MS, true).entries.map((e) => e.status)).toEqual(["approved", "approved"]);

    // Revoke approval -> restores BOTH member entries to candidate and marks applied artifacts revoked
    revertMorningDecisionOnEvolution(dir, `evo:${repKey}`);
    expect(listReworkEvolution(dir, NOW_MS, true).entries.map((e) => e.status)).toEqual(["candidate", "candidate"]);
    const revokedJson = JSON.parse(fs.readFileSync(appliedJsonPath, "utf8")) as { status?: string; revokedAt?: string };
    expect(revokedJson.status).toBe("revoked");
    expect(revokedJson.revokedAt).toBeTruthy();
    expect(fs.readFileSync(appliedMdPath, "utf8")).toContain("状态：已撤回");

    // Reject -> archives BOTH members, revoke restores them again
    resolveEvolutionDecision(dir, { issueKey: repKey, action: "reject", nowMs: NOW_MS });
    const afterReject = listReworkEvolution(dir, NOW_MS, true).entries;
    expect(afterReject.map((e) => e.status)).toEqual(["archived", "archived"]);
    expect(afterReject.every((e) => e.archivedReason === "本人驳回")).toBe(true);

    revertMorningDecisionOnEvolution(dir, `evo:${repKey}`);
    expect(listReworkEvolution(dir, NOW_MS, true).entries.map((e) => e.status)).toEqual(["candidate", "candidate"]);
  });

  it("B8: freezes delivered memberRecordIds so approve/reject/revoke/expire never touch later project C records", () => {
    const dir = makeTempDir("syn-w1-1-evo-freeze-");
    const recA = seedQuote(dir, {
      projectId: "pA", projectName: "甲项目", issueKey: "pA:freeze-key",
      threadId: "th-fa", itemId: "it-fa", quote: "甲项目返工原话",
    });
    const recB = seedQuote(dir, {
      projectId: "pB", projectName: "乙项目", issueKey: "pB:freeze-key",
      threadId: "th-fb", itemId: "it-fb", quote: "乙项目返工原话",
    });

    const delivered = collectMondayEvolutionPromptLines(dir, { day: MONDAY, nowMs: NOW_MS, markDelivered: true });
    const repKey = delivered.deliveredIssueKeys[0]!;
    expect(repKey).toBe("pA:freeze-key");

    const ledgerRaw = JSON.parse(fs.readFileSync(path.join(dir, "modules/evolution/rework-evolution.json"), "utf8")) as {
      crossProjectProposals: Array<{ issueKey: string; memberRecordIds: string[]; status: string }>;
    };
    expect(ledgerRaw.crossProjectProposals).toHaveLength(1);
    expect(ledgerRaw.crossProjectProposals[0]?.memberRecordIds).toEqual([recA.id, recB.id]);

    // Add project C AFTER card delivery -> must stay untouched through approve, revoke, reject, revoke, expire
    const recC = seedQuote(dir, {
      projectId: "pC", projectName: "丙项目", issueKey: "pC:freeze-key",
      threadId: "th-fc", itemId: "it-fc", quote: "丙项目后续新增原话",
    });
    const statusOf = (id: string, ms = NOW_MS) => listReworkEvolution(dir, ms, true).entries.find((e) => e.id === id)?.status;
    expect(collectMondayEvolutionPromptLines(dir, { day: MONDAY, nowMs: NOW_MS, readOnly: true }).candidateLines[0]).not.toContain("丙项目");

    resolveEvolutionDecision(dir, { issueKey: repKey, action: "approve", nowMs: NOW_MS });
    expect([statusOf(recA.id), statusOf(recB.id), statusOf(recC.id)]).toEqual(["approved", "approved", "active"]);

    revertMorningDecisionOnEvolution(dir, `evo:${repKey}`);
    expect([statusOf(recA.id), statusOf(recB.id), statusOf(recC.id)]).toEqual(["candidate", "candidate", "active"]);

    resolveEvolutionDecision(dir, { issueKey: repKey, action: "reject", nowMs: NOW_MS });
    expect([statusOf(recA.id), statusOf(recB.id), statusOf(recC.id)]).toEqual(["archived", "archived", "active"]);

    revertMorningDecisionOnEvolution(dir, `evo:${repKey}`);
    expect([statusOf(recA.id), statusOf(recB.id), statusOf(recC.id)]).toEqual(["candidate", "candidate", "active"]);

    const after8d = NOW_MS + 8 * 86_400_000;
    listReworkEvolution(dir, after8d, false);
    expect([statusOf(recA.id, after8d), statusOf(recB.id, after8d), statusOf(recC.id, after8d)]).toEqual(["expired", "expired", "active"]);
  });
});
