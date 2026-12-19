// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createElement as h, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import WsClient from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startKernel, type KernelOptions } from "../src/kernel/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import type { Entry } from "../src/kernel/acpEntries";
import { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { TRACE_HEADER_NAMES } from "../src/shared/contracts/trace";
import type { KernelSnapshot, PendingQuestionCard, WsEventPayload } from "../src/shared/protocol";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { projectPendingQuestionFromTranscript } from "../src/kernel/agent/replayProjector";
import { clearDraftAttachments, getDraftAttachments, writeDraftEntries } from "../src/renderer/widgets/ChatCore/ContextBadge";
import * as store from "../src/renderer/store/workbenchStore";
import { applyWorkbenchEvent, clearThreadQuestionCards, useQuestionCards } from "../src/renderer/store/chatSessionStore";

const questionMockScript = String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const root = path.dirname(process.argv[1]);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, updatePayload) =>
  send({ method: "session/update", params: { sessionId, update: updatePayload } });

let inFlightPromptId = null;
const pendingLateQuestions = new Map();

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params: p } = JSON.parse(line);
  if (!method) return;
  fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({ method, params: p }) + "\n");
  if (method === "initialize") {
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    return reply(id, { sessionId: "sid-" + crypto.randomUUID(), models: { currentModelId: "agy-model" } });
  }
  if (method === "session/load") {
    return reply(id, { models: { currentModelId: "agy-model" } });
  }
  if (method === "session/cancel") {
    if (inFlightPromptId !== null) {
      reply(inFlightPromptId, { stopReason: "cancelled" });
      inFlightPromptId = null;
    }
    return;
  }
  if (method === "session/prompt") {
    const text = p.prompt?.[0]?.text ?? "";
    if (pendingLateQuestions.has(p.sessionId)) {
      const late = pendingLateQuestions.get(p.sessionId);
      pendingLateQuestions.delete(p.sessionId);
      update(p.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: late.toolCallId,
        title: "ask_question",
        status: "in_progress",
        rawInput: late.rawInput,
      });
      update(p.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: late.toolCallId,
        title: "ask_question",
        status: "completed",
        rawInput: late.rawInput,
      });
    }
    if (text.includes("ask-late-settle")) {
      const rawInput = {
        questions: [
          {
            id: "plan",
            header: "方案",
            question: "需要同步哪条分支？",
            multiSelect: false,
            options: [
              { label: "主干分支", description: "直接合入 main" },
              { label: "隔离分支", description: "保留在 lane" },
            ],
          },
        ],
      };
      pendingLateQuestions.set(p.sessionId, { toolCallId: "q-late-1", rawInput });
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "q-late-1",
        title: "ask_question",
        status: "in_progress",
        rawInput,
      });
      update(p.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "q-late-1",
        title: "ask_question",
        status: "pending",
        rawInput,
      });
      return reply(id, { stopReason: "end_turn" });
    }
    if (text.includes("ask-hold")) {
      inFlightPromptId = id;
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "q-hold-1",
        title: "ask_question",
        status: "in_progress",
        rawInput: {
          questions: [
            {
              id: "choice",
              header: "方式",
              question: "挂起中的问答卡怎么处理？",
              multiSelect: false,
              options: [{ label: "继续执行" }, { label: "稍后确认" }],
            },
          ],
        },
      });
      return;
    }
    if (text.includes("ask-error")) {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "q-err-1",
        title: "ask_question",
        status: "in_progress",
        rawInput: {
          questions: [
            {
              id: "q1",
              question: "出错前的问题？",
              multiSelect: false,
              options: [{ label: "选项 A" }, { label: "选项 B" }],
            },
          ],
        },
      });
      return send({ id, error: { code: -32000, message: "upstream failure after question" } });
    }
    if (text.includes("ask-two")) {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "q-two-1",
        title: "ask_question",
        status: "completed",
        rawInput: {
          questions: [
            {
              id: "scope",
              header: "范围",
              question: "你想先做哪一块？",
              multiSelect: false,
              options: [
                { label: "前端", description: "UI 组件" },
                { label: "后端", description: "Kernel 逻辑" },
              ],
            },
            {
              id: "targets",
              header: "平台",
              question: "覆盖哪些平台？",
              multiSelect: true,
              options: [{ label: "Mac" }, { label: "WSL" }, { label: "Windows" }],
            },
          ],
        },
      });
      for (const chunk of [
        "我需要先确认以下问题：\n",
        "•",
        " [1] 你想先做哪一块？\n",
        "  - 前端\n  - 后端\n",
        "• [2] 覆盖哪些平台？\n",
        "  - Mac\n  - WSL\n  - Windows\n",
      ]) {
        update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
      }
      return reply(id, { stopReason: "end_turn" });
    }
    if (text.includes("fail-trace")) {
      return send({ id, error: { code: -32000, message: "forced trace failure" } });
    }
    update(p.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "收到：" + text },
    });
    update(p.sessionId, { sessionUpdate: "usage_update", used: 12, size: 100 });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id);
});
`;

function nodeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
  const method = init.method ?? (input instanceof Request ? input.method : "GET");
  const reqHeaders = new Headers(input instanceof Request ? input.headers : init.headers);
  if (init.headers) {
    new Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
  }
  const headersObj: Record<string, string> = {};
  reqHeaders.forEach((v, k) => {
    headersObj[k] = v;
  });
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: headersObj, signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else if (v !== undefined) {
            resHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 500;
        resolve(new Response([204, 205, 304].includes(status) ? null : body, { status, headers: resHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init.body === "string") req.write(init.body);
    else if (init.body instanceof Uint8Array) req.write(init.body);
    req.end();
  });
}

async function createQuestionFixture(extra: KernelOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v036-w1b-"));
  const script = path.join(root, "mock-agy.mjs");
  const token = extra.authToken ?? randomUUID();
  fs.writeFileSync(script, questionMockScript);
  const dataDir = path.join(root, "data");
  const entries: Entry[] = [
    {
      id: "agy",
      label: "AGY",
      command: process.execPath,
      args: [script],
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    },
    {
      id: "other",
      label: "Other",
      command: process.execPath,
      args: [script],
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    },
  ];
  const defaultGatewayService = new GatewayService({
    dataDir,
    ownGatewayUrl: "http://127.0.0.1:9",
    magpieConfigDir: root,
    lennyDir: root,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    execFileImpl: async () => {
      throw Error("No gateway process in fixture");
    },
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
  defaultGatewayService.modelCatalog = async () => null;
  defaultGatewayService.getQuotas = async () => { throw new Error("No gateway in question fixture"); };
  let kernel = await startKernel({
    port: 0,
    dataDir,
    authToken: token,
    entries,
    entriesFile: path.join(root, "entries.json"),
    disableAutoMagpie: true,
    gatewayService: defaultGatewayService,
    ...extra,
  });
  const client = new RemoteKernelClient(kernel.baseUrl, {
    token,
    fetch: nodeFetch as typeof fetch,
    WebSocket: WsClient as unknown as typeof WebSocket,
  });
  const events: WsEventPayload[] = [];
  const snap = await client.snapshot();
  const ws = await client.openSocket(snap.epoch, snap.seq, new AbortController().signal);
  ws.onmessage = (msg) => {
    const parsed = JSON.parse(String(msg.data));
    if (parsed.type === "event") events.push(parsed.event);
  };
  await new Promise<void>((resolve) => {
    ws.onopen = () => resolve();
  });
  const cleanup = async () => {
    ws.close();
    await kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  };
  const project = await client.createProject({ name: "q-proj", cwd: root });
  const createThread = (entryId = "agy") => client.createThread({ projectId: project.projectId, entryId });
  const restart = async (unverified = false) => {
    ws.close();
    await kernel.dispose();
    kernel = await startKernel({
      port: 0,
      dataDir,
      authToken: token,
      entries: unverified ? entries.map(e => ({ ...e, probeSucceeded: undefined, capabilitySource: "static_seed" as const })) : entries,
      entriesFile: path.join(root, "entries.json"),
      disableAutoMagpie: true,
      gatewayService: defaultGatewayService,
      ...extra,
    });
    return new RemoteKernelClient(kernel.baseUrl, {
      token,
      fetch: nodeFetch as typeof fetch,
      WebSocket: WsClient as unknown as typeof WebSocket,
    });
  };
  const readCalls = () =>
    fs.existsSync(path.join(root, "calls.jsonl"))
      ? fs
          .readFileSync(path.join(root, "calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return { root, dataDir, token, kernel, client, events, project, createThread, restart, readCalls, cleanup };
}

const activeCleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (activeCleanups.length) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
  clearDraftAttachments();
  clearThreadQuestionCards("n1");
  store.connections.clear();
});

describe("Syn v0.3.6 W1-B: independent QuestionCard & TraceContext", () => {
  it("extracts AGY ask_question, suppresses redundant • [1] fallback, exposes pendingQuestion, and answers independently", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const thread = await f.createThread();

    await f.client.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "ask-two",
    });

    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    const detail = await f.client.getThreadDetail(thread.threadId);
    expect(detail.pendingQuestion).toMatchObject({
      toolCallId: "q-two-1",
      status: "pending",
      questions: [
        { id: "scope", header: "范围", multiSelect: false },
        { id: "targets", header: "平台", multiSelect: true },
      ],
    });
    await expect.poll(() => f.events.some((e) => e.type === "question-card-updated" && e.card?.toolCallId === "q-two-1")).toBe(true);

    const assistantTexts = detail.items.filter((i) => i.type === "assistant").map((i) => i.text).join("\n");
    expect(assistantTexts).toContain("我需要先确认以下问题：");
    expect(assistantTexts).not.toContain("[1]");
    expect(assistantTexts).not.toContain("你想先做哪一块");

    const current = (await f.client.getInbox()).items.filter(i => i.payload?.threadId === thread.threadId && i.payload?.kind === "question");
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({
      group: "decisions", sourceLabel: "问答", attention: { target: "todo" },
      title: "你想先做哪一块？", payload: { toolCallId: "q-two-1" },
    });
    // Wrong toolCallId must be rejected with 409 and never drop the card.
    await expect(
      f.client.answerQuestion(thread.threadId, {
        toolCallId: "wrong-id",
        answers: [{ questionId: "scope", selectedOptions: ["前端"] }],
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.client.getThreadDetail(thread.threadId)).pendingQuestion?.toolCallId).toBe("q-two-1");

    // Real answer succeeds, emits card: null, clears detail.pendingQuestion, and starts next turn.
    const ansRes = await f.client.answerQuestion(thread.threadId, {
      toolCallId: "q-two-1",
      answers: [
        { questionId: "scope", selectedOptions: ["前端"], customText: "优先桌面端" },
        { questionId: "targets", selectedOptions: ["Mac", "Windows"] },
      ],
    });
    expect(ansRes).toMatchObject({
      ok: true,
      threadId: thread.threadId,
      toolCallId: "q-two-1",
      status: "started",
    });
    expect(ansRes.runId).toBeTruthy();

    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    const afterDetail = await f.client.getThreadDetail(thread.threadId);
    expect(afterDetail.pendingQuestion).toBeNull();
    expect((await f.client.getInbox()).items.some(i => i.id === current[0]!.id)).toBe(false);
    await expect.poll(() => f.events.some((e) => e.type === "question-card-updated" && e.threadId === thread.threadId && e.card === null)).toBe(true);
    const lastAssistant = afterDetail.items.filter((i) => i.type === "assistant").at(-1);
    expect(lastAssistant?.text).toContain("前端");
    expect(lastAssistant?.text).toContain("优先桌面端");
    expect(lastAssistant?.text).toContain("Mac、Windows");

    // Duplicate submission after answered returns 409.
    await expect(
      f.client.answerQuestion(thread.threadId, {
        toolCallId: "q-two-1",
        answers: [{ questionId: "scope", selectedOptions: ["前端"] }],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("counterexample #21: expires pendingQuestion on cancel and turn error, returning 410 on late submit", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);

    // 1. Cancel after turn produces a pending question
    const t1 = await f.createThread();
    await f.client.sendMessage(t1.threadId, { requestId: randomUUID(), text: "ask-two" });
    await expect.poll(async () => (await f.client.getThreadDetail(t1.threadId)).pendingQuestion?.toolCallId).toBe("q-two-1");

    await f.client.cancelThread(t1.threadId);
    expect(
      f.events.some(
        (e) => e.type === "question-card-updated" && e.threadId === t1.threadId && e.card?.status === "expired",
      ),
    ).toBe(true);
    expect((await f.client.getThreadDetail(t1.threadId)).pendingQuestion).toBeNull();
    await expect(
      f.client.answerQuestion(t1.threadId, {
        toolCallId: "q-two-1",
        answers: [{ questionId: "scope", selectedOptions: ["前端"] }],
      }),
    ).rejects.toMatchObject({ status: 410 });

    // 2. Turn failure after ask_question also expires the card
    const t2 = await f.createThread();
    await f.client.sendMessage(t2.threadId, { requestId: randomUUID(), text: "ask-error" });
    await expect.poll(async () => (await f.client.getThreadDetail(t2.threadId)).thread.status).toBe("error");
    expect(
      f.events.some(
        (e) => e.type === "question-card-updated" && e.threadId === t2.threadId && e.card?.status === "expired",
      ),
    ).toBe(true);
    expect((await f.client.getThreadDetail(t2.threadId)).pendingQuestion).toBeNull();
    const restarted = await f.restart();
    expect((await restarted.getThreadDetail(t1.threadId)).pendingQuestion).toBeNull();
    expect((await restarted.getInbox()).items.some(i => i.payload?.kind === "question")).toBe(false);
  });

  it("counterexample #22: rejected steer NEVER clears active pendingQuestion", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);

    const thread = await f.createThread("agy");
    await f.client.sendMessage(thread.threadId, { requestId: randomUUID(), text: "ask-hold" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).pendingQuestion?.toolCallId).toBe("q-hold-1");

    // Attempt invalid steer (entry mismatch -> HTTP 409) while question is active
    await expect(
      f.client.steerMessage(thread.threadId, {
        requestId: randomUUID(),
        text: "steered interruption",
        entryId: "other",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Active question card MUST survive rejected steer intact!
    const afterRejectedSteer = await f.client.getThreadDetail(thread.threadId);
    expect(afterRejectedSteer.pendingQuestion).toMatchObject({
      toolCallId: "q-hold-1",
      status: "pending",
    });
    expect(
      f.events.some(
        (e) =>
          e.type === "question-card-updated" &&
          e.threadId === thread.threadId &&
          (e.card === null || e.card?.status === "expired"),
      ),
    ).toBe(false);

    // Cancel cleanly to settle held prompt
    await f.client.cancelThread(thread.threadId);
  });

  it("keeps the decision on a cold unverified model, then accepts only one of two clients", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const { threadId } = await f.createThread();
    await f.client.sendMessage(threadId, { requestId: randomUUID(), text: "ask-two", modelId: "agy-model" });
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("idle");
    const cold = await f.restart(true);
    const body = {
      toolCallId: "q-two-1",
      answers: [
        { questionId: "scope", selectedOptions: ["前端"] },
        { questionId: "targets", selectedOptions: ["Mac"] },
      ],
    };
    expect((await cold.getThreadDetail(threadId)).thread.modelId).toBe("agy-model");
    const refusal = await cold.answerQuestion(threadId, body).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ status: 503 });
    expect(store.errorLabel(refusal)).toContain("刷新");
    expect(store.errorLabel(refusal)).not.toContain("Module temporarily busy");
    const preserved = await cold.getThreadDetail(threadId);
    expect(preserved.pendingQuestion?.toolCallId).toBe(body.toolCallId);
    expect(preserved.items.filter(i => i.type === "user")).toHaveLength(1);
    const ready = await f.restart();
    const pair = await Promise.allSettled([ready.answerQuestion(threadId, body), ready.answerQuestion(threadId, body)]);
    expect(pair.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(pair.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    await expect.poll(async () => (await ready.getThreadDetail(threadId)).thread.status).toBe("idle");
    expect(f.readCalls().filter(c => c.method === "session/prompt")).toHaveLength(2);
  });

  it("does not bring back a cancelled question read from a pre-index transcript", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const { threadId } = await f.createThread();
    await f.client.sendMessage(threadId, { requestId: randomUUID(), text: "ask-two" });
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("idle");
    const pathToPrefs = path.join(f.dataDir, "modules/conversations/preferences.json");
    const old = JSON.parse(fs.readFileSync(pathToPrefs, "utf8"));
    delete old.threads[threadId].waitingQuestion;
    fs.writeFileSync(pathToPrefs, JSON.stringify(old));
    const next = await f.restart();
    expect((await next.getThreadDetail(threadId)).pendingQuestion?.toolCallId).toBe("q-two-1");
    await next.cancelThread(threadId);
    const finalClient = await f.restart();
    expect((await finalClient.getThreadDetail(threadId)).pendingQuestion).toBeNull();
  });

  it("preserves pendingQuestion across kernel restart and replays consistently", async () => {
    const f = await createQuestionFixture();
    const thread = await f.createThread();
    await f.client.sendMessage(thread.threadId, { requestId: randomUUID(), text: "ask-two" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    const clientAfterRestart = await f.restart();
    activeCleanups.push(async () => {
      await f.cleanup().catch(() => {});
    });

    // A fresh client can find the decision before anyone opens the thread.
    expect((await clientAfterRestart.getInbox()).items.filter(i => i.payload?.toolCallId === "q-two-1")).toHaveLength(1);
    expect((await clientAfterRestart.snapshot()).threads.find(t => t.threadId === thread.threadId)?.waitingQuestion).toBe(true);
    const restartedDetail = await clientAfterRestart.getThreadDetail(thread.threadId);
    expect(restartedDetail.pendingQuestion).toMatchObject({
      toolCallId: "q-two-1",
      status: "pending",
    });
    const text = restartedDetail.items.filter((i) => i.type === "assistant").map((i) => i.text).join("\n");
    expect(text).not.toContain("[1]");

    // P1-4 regression 1: after kernel restart restores card, sending a normal user message expires the old card
    await clientAfterRestart.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "skip question with normal turn",
    });
    await expect.poll(async () => (await clientAfterRestart.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    expect((await clientAfterRestart.getThreadDetail(thread.threadId)).pendingQuestion).toBeNull();
    expect((await clientAfterRestart.getInbox()).items.some(i => i.payload?.toolCallId === "q-two-1")).toBe(false);
    await expect(
      clientAfterRestart.answerQuestion(thread.threadId, {
        toolCallId: "q-two-1",
        answers: [{ questionId: "scope", selectedOptions: ["前端"] }],
      }),
    ).rejects.toMatchObject({ status: 410 });
  });

  it("P1-4 regression 2: valid steer expires active pendingQuestion while rejected steer preserves it (#22)", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);

    const thread = await f.createThread("agy");
    await f.client.sendMessage(thread.threadId, { requestId: randomUUID(), text: "ask-hold" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).pendingQuestion?.toolCallId).toBe("q-hold-1");

    // Rejected steer keeps active card intact (#22)
    await expect(
      f.client.steerMessage(thread.threadId, {
        requestId: randomUUID(),
        text: "bad steer",
        entryId: "other",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.client.getThreadDetail(thread.threadId)).pendingQuestion?.toolCallId).toBe("q-hold-1");

    // Valid steer supersedes the held turn and expires the old question card
    await f.client.steerMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "valid steered turn",
    });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    expect((await f.client.getThreadDetail(thread.threadId)).pendingQuestion).toBeNull();
    expect(
      f.events.some(
        (e) =>
          e.type === "question-card-updated" &&
          e.threadId === thread.threadId &&
          e.card?.toolCallId === "q-hold-1" &&
          e.card?.status === "expired",
      ),
    ).toBe(true);
  });

  it("propagates TraceContext headers via RemoteKernelClient.withTrace into ACP _meta, turnLedger, and failure logs", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const thread = await f.createThread();

    const traced = f.client.withTrace({
      runId: "run-w1b-001",
      turnId: "turn-client-001",
      callId: "call-client-001",
      threadId: thread.threadId,
    });
    // Unsafe IDs with spaces must be stripped by sanitizeTraceId
    const sanitized = traced.withTrace({ callId: "bad id with spaces" });
    expect(sanitized).toBeInstanceOf(RemoteKernelClient);

    const receivedHeaders: Record<string, string | null> = {};
    const spyClient = new RemoteKernelClient(f.kernel.baseUrl, {
      token: f.token,
      WebSocket: WsClient as unknown as typeof WebSocket,
      fetch: async (url, init) => {
        const hds = new Headers(init?.headers);
        receivedHeaders[TRACE_HEADER_NAMES.runId] = hds.get(TRACE_HEADER_NAMES.runId);
        receivedHeaders[TRACE_HEADER_NAMES.turnId] = hds.get(TRACE_HEADER_NAMES.turnId);
        receivedHeaders[TRACE_HEADER_NAMES.callId] = hds.get(TRACE_HEADER_NAMES.callId);
        receivedHeaders[TRACE_HEADER_NAMES.threadId] = hds.get(TRACE_HEADER_NAMES.threadId);
        return nodeFetch(url, init);
      },
    }).withTrace({
      runId: "run-w1b-001",
      turnId: "turn-client-001",
      callId: "call-client-001",
      threadId: thread.threadId,
    });

    const sendRes = await spyClient.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "hello trace",
    });
    expect(sendRes.runId).toBe("run-w1b-001");
    expect(receivedHeaders).toEqual({
      [TRACE_HEADER_NAMES.runId]: "run-w1b-001",
      [TRACE_HEADER_NAMES.turnId]: "turn-client-001",
      [TRACE_HEADER_NAMES.callId]: "call-client-001",
      [TRACE_HEADER_NAMES.threadId]: thread.threadId,
    });

    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    const promptCall = f.readCalls().find((c) => c.method === "session/prompt");
    expect(promptCall?.params?._meta?.runId).toBe("run-w1b-001");
    expect(promptCall?.params?._meta?.turnId).toBeTruthy();
    expect(promptCall?.params?._meta?.callId).toBeTruthy();

    // Check turnLedger wrote runId & turnId
    const usageDir = path.join(f.dataDir, "modules", "usage");
    const ledgerFiles = fs.readdirSync(usageDir).filter((name) => /^turns-.*\.jsonl$/.test(name));
    expect(ledgerFiles.length).toBeGreaterThan(0);
    const rows = fs
      .readFileSync(path.join(usageDir, ledgerFiles[0]!), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.some((r) => r.id === "run-w1b-001" && r.turnId === promptCall.params._meta.turnId)).toBe(true);

    // Verify failure writes trace context to kernel blackbox log
    const failTraced = f.client.withTrace({ runId: "run-w1b-fail" });
    await failTraced.sendMessage(thread.threadId, { requestId: randomUUID(), text: "fail-trace" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("error");
    const logContent = fs.readFileSync(path.join(f.dataDir, "logs", "kernel.log"), "utf8");
    expect(logContent).toContain("runId=run-w1b-fail");
  });

  it("keeps a scrolled-up reader in place after pressing Enter in the composer", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const { threadId } = await f.createThread();
    await f.client.sendMessage(threadId, { requestId: randomUUID(), text: "first turn" });
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("idle");
    const detail = await f.client.getThreadDetail(threadId);
    const config = { nodeId: "n1", label: "本机", baseUrl: f.kernel.baseUrl, token: f.token, isLocal: true };
    const node = { config, status: "online" as const, snapshot: await f.client.snapshot() };
    store.connections.set("n1", { client: f.client, socket: { dispose() {} } as RemoteSocketCoordinator });
    store.useWorkbench.setState({
      nodes: { n1: node }, selected: { nodeId: "n1", threadId }, items: detail.items,
      draftsByThread: { ["n1:" + threadId]: "再核对一次" },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    activeCleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread: detail.thread, drawer: false, toggleDrawer: vi.fn() }));
    });
    const view = container.querySelector<HTMLElement>("[data-chat-scroll]")!;
    Object.defineProperties(view, {
      scrollTop: { value: 1930, writable: true }, scrollHeight: { value: 132593 }, clientHeight: { value: 690 },
    });
    // Windows measured a top of -0.046875px for the first message after scrolling.
    // Using the second message at +142px makes a remounted list request a negative scrollTop.
    const rows = [...view.querySelectorAll<HTMLElement>("[data-transcript-item-id]")];
    expect(rows.length).toBeGreaterThan(1);
    rows[0]!.getBoundingClientRect = () => new DOMRect(0, -0.046875, 760, 122.171875);
    rows[1]!.getBoundingClientRect = () => new DOMRect(0, 142.125, 760, 182.5);
    await act(async () => {
      view.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
      view.dispatchEvent(new Event("scroll"));
    });
    expect(container.textContent).toContain("回到底部");
    expect(store.threadReadingPosition("n1", threadId)?.anchors[0]).toEqual({
      id: rows[0]!.dataset.transcriptItemId, offset: -0.046875,
    });
    await act(async () => {
      container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await expect.poll(async () => (await f.client.getThreadDetail(threadId)).items.filter(i => i.type === "user").length).toBe(2);
    });
    expect(view.scrollTop).toBe(1930);
  });

  it("Boss Touchstone #3 & #03/#12/#21 UI: ActiveThreadView + QuestionCard preserves composer draft & attachments, retains options on error, and handles expiry", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const thread = await f.createThread();
    await f.client.sendMessage(thread.threadId, { requestId: randomUUID(), text: "ask-two" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    const detail = await f.client.getThreadDetail(thread.threadId);
    const snap: KernelSnapshot = await f.client.snapshot();
    const nodeId = "n1";
    const draftKey = `${nodeId}:${thread.threadId}`;

    let failNextAnswer = true;
    const answerRequests: unknown[] = [];
    const sendRequests: unknown[] = [];
    const uiClient = new RemoteKernelClient(f.kernel.baseUrl, {
      token: f.token,
      WebSocket: WsClient as unknown as typeof WebSocket,
      fetch: async (url, init) => {
        const u = String(url);
        if (init?.method === "POST" && (u.endsWith("/messages") || u.endsWith("/steer") || u.endsWith("/queue"))) {
          sendRequests.push(u);
        }
        if (u.endsWith("/answer-question")) {
          answerRequests.push(JSON.parse(String(init?.body ?? "{}")));
          if (failNextAnswer) {
            failNextAnswer = false;
            return new Response(JSON.stringify({ error: "模拟网关超时" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          }
        }
        return nodeFetch(url, init);
      },
    });
    const dummySocket = {
      start() {},
      dispose() {},
    } as unknown as RemoteSocketCoordinator;
    store.connections.set(nodeId, { client: uiClient, socket: dummySocket });

    // Pre-populate composer draft text AND attachment
    const draftFile = new File(["png-bytes"], "keep-me.png", { type: "image/png" });
    writeDraftEntries(draftKey, [{ kind: "file", file: draftFile }]);
    store.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "本机", baseUrl: f.kernel.baseUrl, isLocal: true, token: f.token },
          status: "online",
          snapshot: snap,
        },
      },
      selected: { nodeId, threadId: thread.threadId },
      items: detail.items,
      draftsByThread: { [draftKey]: "这是我还没发出的重要草稿" },
      tailReadRevision: 1,
    });
    clearThreadQuestionCards(nodeId); // direct entry into the inbox, no card cached by chat

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    activeCleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });

    const { UnifiedInboxPane } = await import("../src/renderer/features/todo/UnifiedInboxPane");
    const inbox = await f.client.getInbox();
    const question = inbox.items.find(i => i.payload?.kind === "question")!;
    await act(async () => {
      root.render(h(UnifiedInboxPane, { nodeId, inbox, initialSelectedId: question.id }));
    });
    await act(async () => {
      await expect.poll(() => useQuestionCards.getState().cards[draftKey]?.toolCallId).toBe("q-two-1");
    });
    expect(container.querySelector('[data-testid="question-card"]')?.getAttribute("data-tool-call-id")).toBe("q-two-1");
    const row = container.querySelector(`[data-inbox-row="${question.id}"]`);
    expect(row?.getAttribute("aria-selected")).toBe("true");
    expect(row?.querySelector('[data-testid="inbox-quick-ack-btn"]')).toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" })); });
    expect(container.textContent).toContain("请在右侧回答问题");
    expect(answerRequests).toHaveLength(0);

    await act(async () => {
      root.render(
        h(ActiveThreadView, {
          node: store.useWorkbench.getState().nodes[nodeId]!,
          thread: detail.thread,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      );
    });

    const cardEl = container.querySelector('[data-testid="question-card"]');
    expect(cardEl).not.toBeNull();
    expect(cardEl?.textContent).not.toContain("提交回答不会改动输入框草稿或附件");
    expect(container.querySelector('[data-testid="question-card-body"]')?.className).toContain("overflow-y-auto");

    // Select single-select option 0 ("前端"), multi-select options 0 & 2 ("Mac", "Windows"), and custom text
    const optScope0 = container.querySelector('[data-testid="question-option-scope-0"] input') as HTMLInputElement;
    const optTarget0 = container.querySelector('[data-testid="question-option-targets-0"] input') as HTMLInputElement;
    const optTarget2 = container.querySelector('[data-testid="question-option-targets-2"] input') as HTMLInputElement;
    const customInput = container.querySelector('[data-testid="question-custom-input-scope"]') as HTMLInputElement;

    await act(async () => {
      optScope0.click();
      optTarget0.click();
      optTarget2.click();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(customInput, "补充细节：仅限桌面端");
      customInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Counterexample #12: First submit fails (500) -> card stays open and preserves all checked options + custom text!
    const submitBtn = container.querySelector('[data-testid="question-card-submit"]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    expect(answerRequests).toHaveLength(1);
    expect(container.querySelector('[data-testid="question-card-error"]')?.textContent).toContain("机器暂时没处理成功");
    expect((container.querySelector('[data-testid="question-option-scope-0"] input') as HTMLInputElement).checked).toBe(true);
    expect((container.querySelector('[data-testid="question-option-targets-0"] input') as HTMLInputElement).checked).toBe(true);
    expect((container.querySelector('[data-testid="question-option-targets-2"] input') as HTMLInputElement).checked).toBe(true);
    expect((container.querySelector('[data-testid="question-custom-input-scope"]') as HTMLInputElement).value).toBe("补充细节：仅限桌面端");

    // Boss Touchstone #3 & Counterexample #03: Second submit succeeds -> card collapses, draft & attachments untouched, no chat send!
    await act(async () => {
      (container.querySelector('[data-testid="question-card-submit"]') as HTMLButtonElement).click();
    });
    expect(answerRequests).toHaveLength(2);
    expect(sendRequests).toHaveLength(0);
    await expect.poll(() => container.querySelector('[data-testid="question-card"]')).toBeNull();
    expect(store.useWorkbench.getState().draftsByThread[draftKey]).toBe("这是我还没发出的重要草稿");
    const composerTextarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(composerTextarea.value).toBe("这是我还没发出的重要草稿");
    expect(getDraftAttachments(draftKey)).toHaveLength(1);
    expect(getDraftAttachments(draftKey)[0]).toMatchObject({ kind: "file" });

    // Counterexample #21 (UI): Expired WS event renders expired state and blocks submission
    await act(async () => {
      applyWorkbenchEvent(nodeId, {
        type: "question-card-updated",
        threadId: thread.threadId,
        card: { ...(detail.pendingQuestion as PendingQuestionCard), toolCallId: "q-two-expired-ui", status: "expired" },
      });
    });
    expect(container.querySelector('[data-testid="question-card-expired"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="question-card-submit"]')).toBeNull();
  });

  it("never re-opens QuestionCard or duplicates tool_call when Turn 2 settles the prior ask_question toolCallId", async () => {
    const f = await createQuestionFixture();
    activeCleanups.push(f.cleanup);
    const thread = await f.createThread("agy");

    await f.client.sendMessage(thread.threadId, { requestId: randomUUID(), text: "ask-late-settle" });
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");

    const detail = await f.client.getThreadDetail(thread.threadId);
    expect(detail.pendingQuestion?.toolCallId).toBe("q-late-1");
    const snap = await f.client.snapshot();
    const nodeId = "n1";
    const draftKey = `${nodeId}:${thread.threadId}`;

    const wsSnap = await f.client.snapshot();
    const liveWs = await f.client.openSocket(wsSnap.epoch, wsSnap.seq, new AbortController().signal);
    const seenCardEvents: Array<PendingQuestionCard | null> = [];
    liveWs.onmessage = (msg) => {
      const parsed = JSON.parse(String(msg.data));
      if (parsed.type === "event") {
        if (parsed.event.type === "question-card-updated" && parsed.event.threadId === thread.threadId) {
          seenCardEvents.push(parsed.event.card);
        }
        applyWorkbenchEvent(nodeId, parsed.event, { epoch: parsed.epoch, seq: parsed.seq });
      }
    };
    await new Promise<void>((resolve) => {
      liveWs.onopen = () => resolve();
    });
    activeCleanups.push(() => {
      liveWs.close();
    });

    const draftFile = new File(["draft-bytes"], "keep-draft.png", { type: "image/png" });
    writeDraftEntries(draftKey, [{ kind: "file", file: draftFile }]);
    store.connections.set(nodeId, {
      client: f.client,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "本机", baseUrl: f.kernel.baseUrl, isLocal: true, token: f.token },
          status: "online",
          snapshot: snap,
        },
      },
      selected: { nodeId, threadId: thread.threadId },
      items: detail.items,
      draftsByThread: { [draftKey]: "保留我的草稿内容" },
      tailReadRevision: 1,
    });
    clearThreadQuestionCards(nodeId);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    activeCleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });

    await act(async () => {
      root.render(
        h(ActiveThreadView, {
          node: store.useWorkbench.getState().nodes[nodeId]!,
          thread: detail.thread,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      );
    });

    await expect.poll(() => container.querySelector('[data-testid="question-card"]')?.getAttribute("data-tool-call-id")).toBe("q-late-1");
    expect(container.querySelector('[data-testid="question-card"]')?.textContent).not.toContain("提交回答不会改动输入框草稿或附件");

    await act(async () => {
      (container.querySelector('[data-testid="question-option-plan-1"] input') as HTMLInputElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="question-card-submit"]') as HTMLButtonElement).click();
    });

    // ① Card disappears immediately after submit resolves and never pops up again during or after Turn 2 late tool_call_update
    await expect.poll(() => container.querySelector('[data-testid="question-card"]')).toBeNull();
    await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    expect(container.querySelector('[data-testid="question-card"]')).toBeNull();
    expect(useQuestionCards.getState().cards[draftKey]).toBeNull();

    // Even if a late/out-of-order pending WS event or sync arrives for q-late-1, UI ignores it
    await act(async () => {
      applyWorkbenchEvent(nodeId, {
        type: "question-card-updated",
        threadId: thread.threadId,
        card: detail.pendingQuestion as PendingQuestionCard,
      });
    });
    expect(container.querySelector('[data-testid="question-card"]')).toBeNull();
    expect(seenCardEvents.some((c) => c?.toolCallId === "q-late-1" && c?.status === "pending")).toBe(false);

    const afterDetail = await f.client.getThreadDetail(thread.threadId);
    expect(afterDetail.pendingQuestion).toBeNull();

    // ② Only 1 tool_call item for q-late-1 exists, updated in place before the user answer
    const qTools = afterDetail.items.filter((i) => i.type === "tool_call" && i.toolCallId === "q-late-1");
    expect(qTools).toHaveLength(1);
    expect(qTools[0]).toMatchObject({ toolCallId: "q-late-1", status: "completed" });
    const toolIndex = afterDetail.items.findIndex((i) => i.itemId === qTools[0]!.itemId);
    const secondUserIndex = afterDetail.items.findIndex((i, idx) => idx > 0 && i.type === "user");
    expect(toolIndex).toBeGreaterThan(-1);
    expect(secondUserIndex).toBeGreaterThan(toolIndex);

    // ③ Draft & attachments preserved
    expect(store.useWorkbench.getState().draftsByThread[draftKey]).toBe("保留我的草稿内容");
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("保留我的草稿内容");
    expect(getDraftAttachments(draftKey)).toHaveLength(1);

    // Legacy transcript replay protection: duplicate tool_call after user answer must project null
    const legacyTranscript = [
      ...afterDetail.items,
      { ...qTools[0]!, itemId: "dup-tool-item-id", createdAt: new Date().toISOString() },
    ];
    expect(projectPendingQuestionFromTranscript(legacyTranscript, "idle")).toBeNull();

    // Restart preserves null pendingQuestion
    const restarted = await f.restart();
    expect((await restarted.getThreadDetail(thread.threadId)).pendingQuestion).toBeNull();
  });
});

it("第 18 项 等用户回答时重启隔离内核、无活跃会话改档位，仍可且只能回答原题一次", async () => {
  const f = await createQuestionFixture();
  activeCleanups.push(f.cleanup);
  const { threadId } = await f.createThread();
  await f.client.sendMessage(threadId, { requestId: randomUUID(), text: "ask-two", modelId: "agy-model" });
  await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("idle");
  const ready = await f.restart();
  const body = {
    toolCallId: "q-two-1",
    answers: [
      { questionId: "scope", selectedOptions: ["前端"] },
      { questionId: "targets", selectedOptions: ["Mac"] },
    ],
  };
  expect((await ready.getThreadDetail(threadId)).pendingQuestion?.toolCallId).toBe(body.toolCallId);
  fs.writeFileSync(path.join(f.root, "mock-agy.mjs"), questionMockScript.replace('if (method === "session/load") {', `
    function opts(level) { return [{id:"thought_level",name:"Thought",category:"thought_level",type:"select",currentValue:level,
      options:["medium","high"].map(value=>({value,name:value}))}]; }
    if(method==="session/set_config_option") return reply(id,{configOptions:opts(p.value)});
    if(method==="session/load") return reply(id,{models:{currentModelId:"agy-model"},configOptions:opts("medium")});
    if (method === "session/load") {`));
  const changed = await ready.setThreadConfigOption(threadId, { configId: "thought_level", value: "high" });
  expect(changed.runtime.configOptions?.find(o => o.id === "thought_level")?.currentValue).toBe("high");
  expect(f.readCalls().some(c => c.method === "session/load")).toBe(true);
  expect((await ready.getThreadDetail(threadId)).pendingQuestion?.toolCallId).toBe(body.toolCallId);
  const pending = (await ready.snapshot()).threads.find(t => t.threadId === threadId)!;
  expect(pending.waitingQuestion).toBe(true);
  const { sidebarActivity } = await import("../src/renderer/store/threadActivityState");
  expect(sidebarActivity(pending, true, false)).toBe("waiting_approval");
  const answers = await Promise.allSettled([ready.answerQuestion(threadId, body), ready.answerQuestion(threadId, body)]);
  expect(answers.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(answers.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  await expect.poll(async () => (await ready.getThreadDetail(threadId)).thread.status).toBe("idle");
  expect(f.readCalls().filter(c => c.method === "session/prompt")).toHaveLength(2);
  expect((await ready.getThreadDetail(threadId)).pendingQuestion).toBeFalsy();
  const restarted = await f.restart();
  expect((await restarted.getThreadDetail(threadId)).pendingQuestion).toBeFalsy();
  expect((await restarted.snapshot()).threads.find(t => t.threadId === threadId)?.waitingQuestion).toBeFalsy();
});
