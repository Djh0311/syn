// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { Entry } from "../src/kernel/acpEntries";
import { BotManager } from "../src/kernel/botManager";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import {
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantRecipe,
} from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleRoomsModule } from "../src/kernel/modules/rooms";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type { RoomSubchannelExecutor } from "../src/kernel/rooms/roomSubchannelTypes";
import { startKernel } from "../src/kernel/server";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { RoomConclusionExportModal } from "../src/renderer/features/bots/rooms/RoomConclusionExportModal";
import {
  DiscussionRoomSchema,
  ExportRoomConclusionResponseSchema,
  RoomRoundResponseSchema,
  type RoomMessage,
} from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const STAMP = "2026-12-16T08:00:00.000Z";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeSubchannels(
  handler: (input: { memberId: string; prompt: string }) => Promise<{ ok: boolean; content: string }>,
): RoomSubchannelExecutor {
  let seq = 0;
  return {
    async ensureSubchannel(input) {
      const now = new Date().toISOString();
      return {
        thread: {
          threadId: input.existingThreadId ?? `sub-${input.member.memberId}-${++seq}`,
          projectId: input.targetProjectId ?? "room-sys",
          entryId: input.member.entryId,
          title: input.member.label,
          status: "idle",
          archived: false,
          queuedCount: 0,
          originKind: "room",
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        } satisfies P.ThreadRecord,
        recreated: !input.existingThreadId,
        previousThreadId: null,
      };
    },
    async executeTurn(input) {
      const res = await handler({ memberId: input.ledger.memberId, prompt: input.prompt });
      return { ok: res.ok, content: res.content, account: null, latencyMs: 5, threadId: input.threadId };
    },
    async cancelTurn() {},
    async switchAccount(_tid, account) {
      return { account };
    },
  };
}

function makeRoomReq(id: string, action: string, method: string, data?: Record<string, unknown>) {
  return {
    section: "rooms",
    id,
    action,
    sub: "",
    rest: [],
    url: new URL(`http://localhost/api/rooms/${id}${action ? `/${action}` : ""}`),
    method,
    data,
    headers: {},
    auth: { caller: "desktop", tokenId: "tok" },
    setUndo: () => {},
    versions: () => {},
    recoverModule: async () => { throw new Error("unused"); },
    recordConfigHash: () => {},
    createdProject: () => {},
    cursor: { epoch: "e", seq: 1 },
    dispatch: async () => { throw new Error("unused"); },
    current: () => ({ options: {} }),
  } as never;
}

const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") respHeaders.set(k, v);
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

function setTextarea(el: HTMLTextAreaElement, val: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, val);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Astra R2 Final Regressions · Item 3 Rooms (#4–#9)", () => {
  it("#4: plain '方案没问题' WITHOUT seenSummaryMessageId/seenSummaryHash never approves summary B (0 memory writes)", async () => {
    const dir = makeTempDir("r3-4-noseen-");
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const memWrites: string[] = [];
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async ({ memberId }) => ({
        ok: true,
        content: memberId === "__steward__" ? "## 共识\n- 新总结B方案\n## 待拍板\n- 暂无" : "reply",
      })),
      botMemory: {
        async appendApprovedRoomConclusion(botId) {
          memWrites.push(botId);
        },
      },
    });

    const room = service.createRoom({
      title: "缺seen字段防误拍板组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-b" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u1", kind: "user", roundId: "r1", mode: "mention", content: "讨论", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a1", kind: "mention_reply", roundId: "r1", mode: "mention", memberId: "m1", botId: "bot-a", content: "建议B", status: "ok", createdAt: STAMP },
    ]);
    await runner.summarizeRound(room.roomId, { roundId: "r1" });

    // Send "方案没问题" WITHOUT seenSummaryMessageId / seenSummaryHash
    await runner.runMentionRound(room.roomId, { prompt: "方案没问题", targetMemberIds: ["m1"] });
    expect(memWrites).toHaveLength(0);
    expect(service.getRoom(room.roomId).approvals ?? []).toHaveLength(0);
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);
  });

  it("#5: RoomConclusionExportModal blocks fabricated/edited/empty sections without ever sending approveAll=true (0 approvals, 0 memory writes)", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const dir = makeTempDir("r3-5-modal-");
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const memWrites: string[] = [];
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async () => ({
        ok: true,
        content: "## 共识\n- 选蓝色\n## 待拍板\n- 保留旧版",
      })),
      botMemory: {
        async appendApprovedRoomConclusion(botId) {
          memWrites.push(botId);
        },
      },
    });
    const room = service.createRoom({
      title: "弹窗严检组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u5", kind: "user", roundId: "r5", mode: "mention", content: "方案", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a5", kind: "mention_reply", roundId: "r5", mode: "mention", memberId: "m1", botId: "bot-a", content: "选蓝色/保留旧版", status: "ok", createdAt: STAMP },
    ]);
    const sumRes = await runner.summarizeRound(room.roomId, { roundId: "r5" });
    const sumMsg = sumRes.newMessages[0] as RoomMessage;
    const sumHash = sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => { root.unmount(); });
      host.remove();
      vi.unstubAllGlobals();
    });

    const receivedPayloads: Array<{ approveAll?: boolean; approvedItems?: string[] }> = [];
    const approveStatuses: number[] = [];
    await act(async () => {
      root.render(
        h(RoomConclusionExportModal, {
          open: true,
          roomId: room.roomId,
          roundId: "r5",
          projects: [{ projectId: "p5", name: "P5", cwd: "/tmp/p5", archived: false, isSystem: false } as never],
          defaultProjectId: "p5",
          steward: sumMsg.steward,
          summaryMessageId: sumMsg.messageId,
          summaryHash: sumHash,
          onApproveAll: async (opts) => {
            receivedPayloads.push({ approveAll: opts.approveAll, approvedItems: opts.approvedItems });
            try {
              const out = await runner.approveConclusion(room.roomId, {
                roundId: opts.roundId,
                summaryMessageId: opts.summaryMessageId ?? sumMsg.messageId,
                summaryHash: opts.summaryHash ?? sumHash,
                approveAll: opts.approveAll,
                approvedItems: opts.approvedItems,
              });
              return { approvedItems: out.approvedItems, remainingPending: out.remainingPending };
            } catch (err: unknown) {
              const st = (err as { status?: number })?.status;
              if (typeof st === "number") approveStatuses.push(st);
              throw err;
            }
          },
          onSubmit: vi.fn().mockResolvedValue(undefined),
          onClose: vi.fn(),
        }),
      );
    });

    const approvedArea = document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-approved"]')!;
    const pendingArea = document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-pending"]')!;
    const approveBtn = document.querySelector<HTMLButtonElement>('[data-testid="export-approve-all-btn"]')!;

    // Case 1: approved="换服务器", pending="" -> must NOT send approveAll=true; backend returns 400
    await act(async () => { setTextarea(approvedArea, "换服务器"); setTextarea(pendingArea, ""); });
    await act(async () => { approveBtn.click(); });
    expect(receivedPayloads.at(-1)?.approveAll).not.toBe(true);
    expect(approveStatuses.at(-1)).toBe(400);

    // Case 2: approved="", pending="选蓝色！" -> must NOT send approveAll=true; backend returns 400
    await act(async () => { setTextarea(approvedArea, ""); setTextarea(pendingArea, "选蓝色！"); });
    await act(async () => { approveBtn.click(); });
    expect(receivedPayloads.at(-1)?.approveAll).not.toBe(true);
    expect(approveStatuses.at(-1)).toBe(400);

    // Case 3: both empty -> blocked locally without calling onApproveAll
    const callsBeforeEmpty = receivedPayloads.length;
    await act(async () => { setTextarea(approvedArea, ""); setTextarea(pendingArea, ""); });
    await act(async () => { approveBtn.click(); });
    expect(receivedPayloads).toHaveLength(callsBeforeEmpty);
    expect(document.body.textContent).toMatch(/请至少|暂无|不能为空|没有/);

    expect(service.getRoom(room.roomId).approvals ?? []).toHaveLength(0);
    expect(memWrites).toHaveLength(0);
  });

  it("#6: approve [A] -> re-approve [B] -> re-approve [A] updates latest approval, BotMemory block, and dispatch scope back to [A] (never B)", async () => {
    const dir = makeTempDir("r3-6-aba-");
    const projDir = makeTempDir("r3-6-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const memoryStore = new BotMemoryStore(dir);
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async () => ({
        ok: true,
        content: "## 共识\n- 方案A\n## 待拍板\n- 方案B",
      })),
      botMemory: memoryStore,
    });

    const room = service.createRoom({
      title: "ABA改口拍板组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-aba" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u6", kind: "user", roundId: "r6", mode: "mention", content: "A或B", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a6", kind: "mention_reply", roundId: "r6", mode: "mention", memberId: "m1", botId: "bot-aba", content: "A或B", status: "ok", createdAt: STAMP },
    ]);
    const sumRes = await runner.summarizeRound(room.roomId, { roundId: "r6" });
    const sumMsg = sumRes.newMessages[0] as RoomMessage;
    const sumHash = sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg);

    await runner.approveConclusion(room.roomId, { roundId: "r6", summaryMessageId: sumMsg.messageId, summaryHash: sumHash, approvedItems: ["方案A"] });
    await runner.approveConclusion(room.roomId, { roundId: "r6", summaryMessageId: sumMsg.messageId, summaryHash: sumHash, approvedItems: ["方案B"] });
    const finalApprove = await runner.approveConclusion(room.roomId, { roundId: "r6", summaryMessageId: sumMsg.messageId, summaryHash: sumHash, approvedItems: ["方案A"] });

    expect(finalApprove.approvedItems).toEqual(["方案A"]);
    expect(service.getRoom(room.roomId).approvals?.at(-1)?.approvedItems).toEqual(["方案A"]);

    const memContent = memoryStore.readMemory("bot-aba").content;
    expect(memContent).toContain("[已拍板] 方案A");
    expect(memContent).not.toContain("[已拍板] 方案B");

    const dispatchedPrompts: string[] = [];
    const dispatched = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p6",
        roundId: "r6",
        mode: "dispatch_supervisor",
        sections: { approved: ["方案A"], pending: ["方案B"], suggestions: [] },
      },
      {
        service,
        getProject: () => ({ projectId: "p6", name: "P6", cwd: projDir }),
        listBots: () => [{ botId: "bot-sup", name: "主管", enabled: true, projectId: "p6", isProjectAssistant: true }],
        sendBotMessage: async (_botId, prompt) => {
          dispatchedPrompts.push(prompt);
          return { threadId: "t-sup-6" };
        },
        createThreadAndSend: async () => ({ threadId: "t-unused" }),
      },
    );
    expect(dispatched.exportReceipt.approvedSnapshot).toEqual(["方案A"]);
    expect(dispatchedPrompts).toHaveLength(1);
    expect(dispatchedPrompts[0]).toContain("方案A");
    expect(dispatchedPrompts[0]).not.toContain("方案B");
  });

  it("#7: (1) Promise.all concurrent dispatch deduplicates to 1 dispatchId & 1 send; (2) reusing Round-1 dispatchId on Round-2 throws 409; (3) reusing failed dispatchId after re-approval throws 409", async () => {
    const dir = makeTempDir("r3-7-conc-");
    const projDir = makeTempDir("r3-7-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const transcriptStore = new TranscriptStore(dir);
    const memoryStore = new BotMemoryStore(dir);
    const project = db.createProject("node-local", "并发派发项目", projDir);

    let sendCount = 0;
    let shouldFailSend = false;
    const entryStub = (id: string) => ({
      id, label: id, command: process.execPath, installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [],
    });
    const bots = new BotManager(
      db, bus, transcriptStore, dir,
      {
        machineId: "node-local",
        getEntry: (id) => entryStub(id) as never,
        pickDefaultEntry: () => ({ entryId: "codex", modelId: "gpt-5" }),
        isThreadBusy: () => false,
        startThreadTurn: async ({ requestId }) => {
          await new Promise((r) => setTimeout(r, 40));
          if (shouldFailSend) throw new Error("injected send failure");
          sendCount += 1;
          return { runId: `run-${requestId}` };
        },
        enqueueThreadTurn: async ({ requestId }) => ({ runId: `q-${requestId}` }),
        archiveThread: async (tid) => { db.update(tid, { archived: true }); },
        setThreadPermission: () => {},
        setDisabledMcpNames: () => {},
        setThreadEffort: () => {},
        getAccountOverride: () => undefined,
        setAccountOverride: () => {},
        switchThreadAccount: async (_tid, account) => ({ account }),
        runNativeCompact: async () => ({ ok: false }),
        summarizeHandoff: async () => "handoff",
        botMemory: memoryStore,
        subscribeAssistantDelta: () => () => {},
        subscribeThreadSettled: () => () => {},
      },
      { botMemoryStore: memoryStore },
    );
    bots.create({
      name: "并发主管",
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
      projectId: project.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(project),
    });

    const ctx = {
      dir, db, bus, bots,
      engine: { sendMessage: async () => ({ thread: null, runId: "r", queued: false, deduplicated: false }) },
      config: { machine: { machineId: "node-local" } },
      shutdown: new AbortController(),
      descriptors: () => [entryStub("codex")],
      entry: (id: string) => entryStub(id),
    };

    const created = (await handleRoomsModule(ctx as never, makeRoomReq("", "", "POST", {
      title: "并发防重与跨轮防复用组",
      mode: "mention",
      stewardEnabled: true,
      members: [{ memberId: "m1", label: "甲", entryId: "codex" }, { memberId: "m2", label: "乙", entryId: "codex" }],
    }))) as { roomId: string };
    const store = new RoomStore(dir);
    const sum1: RoomMessage = {
      messageId: "s-r1", kind: "steward_summary", roundId: "r1", mode: "mention",
      content: "## 共识\n- 轮1方案",
      steward: { consensus: ["轮1方案"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
      status: "ok", createdAt: STAMP,
    };
    const sum2: RoomMessage = {
      messageId: "s-r2", kind: "steward_summary", roundId: "r2", mode: "mention",
      content: "## 共识\n- 轮2方案A\n## 待拍板\n- 轮2方案B",
      steward: { consensus: ["轮2方案A"], divergences: [], pendingDecisions: ["轮2方案B"], suggestions: [], suggestedFollowUps: [] },
      status: "ok", createdAt: STAMP,
    };
    await store.appendMessagesAtomic(created.roomId, [
      { messageId: "u-r1", kind: "user", roundId: "r1", mode: "mention", content: "Q1", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-r1", kind: "mention_reply", roundId: "r1", mode: "mention", memberId: "m1", content: "A1", status: "ok", createdAt: STAMP },
      sum1,
      { messageId: "u-r2", kind: "user", roundId: "r2", mode: "mention", content: "Q2", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-r2", kind: "mention_reply", roundId: "r2", mode: "mention", memberId: "m1", content: "A2", status: "ok", createdAt: STAMP },
      sum2,
    ]);
    await handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "approve", "POST", {
      roundId: "r1", summaryMessageId: sum1.messageId, summaryHash: computeRoomSummaryHash(sum1), approveAll: true,
    }));
    await handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "approve", "POST", {
      roundId: "r2", summaryMessageId: sum2.messageId, summaryHash: computeRoomSummaryHash(sum2), approvedItems: ["轮2方案A"],
    }));

    // (1) Concurrent Promise.all on same approval without explicit dispatchId -> 1 dispatchId, 1 send, 1 receipt
    const [c1, c2] = (await Promise.all([
      handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: project.projectId, roundId: "r1", mode: "dispatch_supervisor",
        sections: { approved: ["轮1方案"], pending: [], suggestions: [] },
      })),
      handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: project.projectId, roundId: "r1", mode: "dispatch_supervisor",
        sections: { approved: ["轮1方案"], pending: [], suggestions: [] },
      })),
    ])) as Array<{ exportReceipt: { dispatchId?: string; dispatchStatus?: string } }>;
    expect(c1.exportReceipt.dispatchStatus).toBe("accepted");
    expect(c2.exportReceipt.dispatchId).toBe(c1.exportReceipt.dispatchId);
    expect(sendCount).toBe(1);
    const r1Receipts = (store.get(created.roomId).exports ?? []).filter((e) => e.roundId === "r1");
    expect(r1Receipts).toHaveLength(1);

    // (2) Passing Round 1's dispatchId when dispatching Round 2 -> MUST reject 409!
    await expect(
      handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: project.projectId, roundId: "r2", mode: "dispatch_supervisor",
        dispatchId: c1.exportReceipt.dispatchId,
        sections: { approved: ["轮2方案A"], pending: [], suggestions: [] },
      })),
    ).rejects.toMatchObject({ status: 409 });

    // (3) Round 2 fails dispatch -> re-approve Round 2 with new approvalId -> retrying with old failed dispatchId MUST reject 409!
    shouldFailSend = true;
    const failedDispatchId = randomUUID();
    const failR2 = (await handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "export-conclusion", "POST", {
      targetProjectId: project.projectId, roundId: "r2", mode: "dispatch_supervisor",
      dispatchId: failedDispatchId,
      sections: { approved: ["轮2方案A"], pending: [], suggestions: [] },
    }))) as { exportReceipt: { dispatchStatus?: string } };
    expect(failR2.exportReceipt.dispatchStatus).toBe("failed");

    shouldFailSend = false;
    await handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "approve", "POST", {
      roundId: "r2", summaryMessageId: sum2.messageId, summaryHash: computeRoomSummaryHash(sum2), approvedItems: ["轮2方案A", "轮2方案B"],
    }));
    await expect(
      handleRoomsModule(ctx as never, makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: project.projectId, roundId: "r2", mode: "dispatch_supervisor",
        dispatchId: failedDispatchId,
        sections: { approved: ["轮2方案A", "轮2方案B"], pending: [], suggestions: [] },
      })),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("#8: real AcpEngine/TurnRunner + BotManager queued item removed via mutateQueue OR cleared by prior turn error transitions verifyOnly from queued -> failed, then retry executes cleanly once", async () => {
    const dir = makeTempDir("r3-8-qfail-");
    const projDir = makeTempDir("r3-8-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const gateA = path.join(dir, "gate-a");
    const gateB = path.join(dir, "gate-b");
    const promptLog = path.join(dir, "prompts.log");
    const acpScript = path.join(dir, "queue-fail-acp.mjs");

    fs.writeFileSync(
      acpScript,
      `
import fs from "node:fs";
import { createInterface } from "node:readline";
let seq = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return send({ id, result: { sessionId: "qf-" + (++seq) } });
  if (method === "session/load") return send({ id, result: {} });
  if (method === "session/set_model" || method === "session/set_config_option") return send({ id, result: {} });
  if (method === "session/prompt") {
    const text = (params.prompt || []).map((p) => p.text || "").join("\\n");
    fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ text }) + "\\n");
    if (text.includes("HOLD_OK_TURN")) {
      while (!fs.existsSync(${JSON.stringify(gateA)})) await new Promise((r) => setTimeout(r, 25));
    }
    if (text.includes("HOLD_FAIL_TURN")) {
      while (!fs.existsSync(${JSON.stringify(gateB)})) await new Promise((r) => setTimeout(r, 25));
      return send({ id, error: { code: -32000, message: "simulated turn1 failure" } });
    }
    const isSteward = text.includes("## 共识") && text.includes("## 待拍板");
    const out = isSteward ? "## 共识\\n- 队列异常恢复方案\\n## 待拍板\\n- 暂无" : "OK";
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const mockEntry: Entry = {
      id: "qf-acp", label: "Queue Fail ACP", command: process.execPath, args: [acpScript], installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "qf-v1", name: "QF v1" }], defaultModelId: "qf-v1",
    };
    const gw = new GatewayService({
      dataDir: dir, magpieConfigDir: dir, lennyDir: dir,
      machine: { machineId: "r3-qf", displayName: "QF", hostname: "localhost", osKind: "linux" },
      execFileImpl: async () => { throw new Error("offline"); },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gw.modelCatalog = async () => null;
    const authToken = "r3-8-tok";
    const kernel = await startKernel({
      dataDir: dir, entries: [mockEntry], entriesFile: path.join(dir, "entries.json"),
      port: 0, disableAutoMagpie: true, gatewayService: gw, authToken,
    });
    onTestFinished(async () => { await kernel.dispose(); });

    const client = new RemoteKernelClient(kernel.baseUrl, { token: authToken, fetch: nodeFetch });
    const targetProj = await client.createProject({ name: "QFailTarget", cwd: projDir });
    const supBot = await client.createBot({
      name: "排队恢复主管", entryId: "qf-acp", mode: "persistent", projectId: targetProj.projectId,
      recipeContent: `${PROJECT_ASSISTANT_RECIPE_MARKER}\n负责排队异常测试。`,
    });
    const room = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "排队撤销与清空自愈组", mode: "blind", stewardEnabled: true, targetProjectId: targetProj.projectId,
        members: [
          { memberId: "m1", label: "甲", entryId: "qf-acp", modelId: "qf-v1" },
          { memberId: "m2", label: "乙", entryId: "qf-acp", modelId: "qf-v1" },
        ],
      }),
    });

    // Scenario 1: Queued item removed via mutateQueue -> verifyOnly returns failed -> retry executes cleanly once
    const r1 = await client.request(`/api/rooms/${room.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ prompt: "场景1讨论" }),
    });
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r1.room.messages.filter((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)).toHaveLength(0);
    const s1 = await client.request(`/api/rooms/${room.roomId}/summarize`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ roundId: r1.roundId }),
    });
    const sum1 = s1.room.messages.findLast((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)!;
    await client.request(`/api/rooms/${room.roomId}/approve`, z.object({ ok: z.literal(true) }), {
      method: "POST",
      body: JSON.stringify({ roundId: r1.roundId, summaryMessageId: sum1.messageId, summaryHash: sum1.summaryHash ?? computeRoomSummaryHash(sum1), approveAll: true }),
    });

    const t1 = await client.request(`/api/bots/${supBot.botId}/messages`, z.object({ thread: z.object({ threadId: z.string() }) }), {
      method: "POST", body: JSON.stringify({ requestId: randomUUID(), text: "HOLD_OK_TURN" }),
    });
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).toBe("running");

    const disp1 = randomUUID();
    const q1 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r1.roundId, mode: "dispatch_supervisor", dispatchId: disp1,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    expect(q1.exportReceipt.dispatchStatus).toBe("queued");

    // Manually remove queued item via PATCH /api/threads/:id/queue
    await client.request(`/api/threads/${t1.thread.threadId}/queue`, z.object({ queuedMessages: z.array(z.unknown()) }), {
      method: "PATCH", body: JSON.stringify({ op: "remove", requestId: disp1 }),
    });
    const ver1 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r1.roundId, mode: "dispatch_supervisor", dispatchId: disp1, verifyOnly: true,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    expect(ver1.exportReceipt.dispatchStatus).toBe("failed");

    // Release blocking turn 1, then retry disp1 -> executes cleanly once!
    fs.writeFileSync(gateA, "go", "utf8");
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).toBe("idle");
    const retry1 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r1.roundId, mode: "dispatch_supervisor", dispatchId: disp1,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    expect(retry1.exportReceipt.dispatchStatus).toBe("running");
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).toBe("idle");

    // Scenario 2: Prior turn errors -> clearQueue wipes queued dispatch -> verifyOnly returns failed -> retry executes cleanly once
    const r2 = await client.request(`/api/rooms/${room.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ prompt: "场景2讨论" }),
    });
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r2.room.messages.filter((m) => m.kind === "steward_summary" && m.roundId === r2.roundId)).toHaveLength(0);
    const s2 = await client.request(`/api/rooms/${room.roomId}/summarize`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ roundId: r2.roundId }),
    });
    const sum2 = s2.room.messages.findLast((m) => m.kind === "steward_summary" && m.roundId === r2.roundId)!;
    await client.request(`/api/rooms/${room.roomId}/approve`, z.object({ ok: z.literal(true) }), {
      method: "POST",
      body: JSON.stringify({ roundId: r2.roundId, summaryMessageId: sum2.messageId, summaryHash: sum2.summaryHash ?? computeRoomSummaryHash(sum2), approveAll: true }),
    });

    await client.request(`/api/bots/${supBot.botId}/messages`, z.object({ thread: z.object({ threadId: z.string() }) }), {
      method: "POST", body: JSON.stringify({ requestId: randomUUID(), text: "HOLD_FAIL_TURN" }),
    });
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).toBe("running");

    const disp2 = randomUUID();
    const q2 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r2.roundId, mode: "dispatch_supervisor", dispatchId: disp2,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    expect(q2.exportReceipt.dispatchStatus).toBe("queued");

    // Trigger turn 1 failure -> TurnRunner clearQueue clears disp2
    fs.writeFileSync(gateB, "fail", "utf8");
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).not.toBe("running");

    const ver2 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r2.roundId, mode: "dispatch_supervisor", dispatchId: disp2, verifyOnly: true,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    expect(ver2.exportReceipt.dispatchStatus).toBe("failed");

    const retry2 = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId, roundId: r2.roundId, mode: "dispatch_supervisor", dispatchId: disp2,
        sections: { approved: ["队列异常恢复方案"], pending: [], suggestions: [] },
      }),
    });
    // v0.3.13: active dispatch transitions immediately to "running" instead of "accepted"
    expect(retry2.exportReceipt.dispatchStatus).toBe("running");
    await expect.poll(async () => (await client.getThreadDetail(t1.thread.threadId)).thread.status).toBe("idle");

    const executedPrompts = fs
      .readFileSync(promptLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { text: string }).text);
    const kickoffTurns = executedPrompts.filter((text) => text.includes("【执行授权红线】"));
    expect(kickoffTurns).toHaveLength(2);
    expect(kickoffTurns.filter((text) => text.includes(`dispatchId=\`${disp1}\``))).toHaveLength(1);
    expect(kickoffTurns.filter((text) => text.includes(`dispatchId=\`${disp2}\``))).toHaveLength(1);
  }, 25_000);

  it("#9: legacy round messages lacking botId/memberBotId do NOT write memory to newly rebound bot-C after updateRoom", async () => {
    const dir = makeTempDir("r3-9-legacy-rebind-");
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const writtenBots: string[] = [];
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async () => ({ ok: true, content: "## 共识\n- 历史轮结论" })),
      botMemory: {
        async appendApprovedRoomConclusion(botId) {
          writtenBots.push(botId);
        },
      },
    });

    const room = service.createRoom({
      title: "历史无botId防错写组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-A" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    // Legacy message WITHOUT botId / memberBotId fields
    await service.appendMessages(room.roomId, [
      { messageId: "u-leg", kind: "user", roundId: "r-leg", mode: "mention", content: "旧轮问题", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-leg", kind: "mention_reply", roundId: "r-leg", mode: "mention", memberId: "m1", content: "旧轮甲回答", status: "ok", createdAt: STAMP },
    ]);
    const sumRes = await runner.summarizeRound(room.roomId, { roundId: "r-leg" });
    const sumMsg = sumRes.newMessages[0] as RoomMessage;

    // Rebind seat m1 from bot-A to bot-C before approving the historical round
    service.updateRoom(room.roomId, {
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-C" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    await runner.approveConclusion(room.roomId, {
      roundId: "r-leg",
      summaryMessageId: sumMsg.messageId,
      summaryHash: sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg),
      approveAll: true,
    });
    expect(writtenBots.filter((b) => b === "bot-C")).toHaveLength(0);
  });
});
