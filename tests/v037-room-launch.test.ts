import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { Entry } from "../src/kernel/acpEntries";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type {
  RoomSubchannelEnsureInput,
  RoomSubchannelExecutor,
  RoomSubchannelTurnInput,
} from "../src/kernel/rooms/roomSubchannelTypes";
import { startKernel } from "../src/kernel/server";
import type { EventBus } from "../src/kernel/eventBus";
import { DiscussionRoomSchema, RoomRoundResponseSchema } from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") respHeaders.set(k, v);
        }
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

it("forwards entryId, modelId, effort, accountOverride and ledger tags through RoomSubchannelExecutor", async () => {
  const dir = makeTempDir("room-launch-sub-");
  const bus = { emit: () => {} } as unknown as EventBus;
  const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
  const room = service.createRoom({
    title: "子频道参数透传组",
    mode: "blind",
    stewardEnabled: false,
    targetProjectId: "proj-1",
    members: [
      { memberId: "m1", label: "席位1", entryId: "agy", modelId: "gemini-4-neon", effort: "high", accountOverride: "acct-a" },
      { memberId: "m2", label: "席位2", entryId: "agy", modelId: "gemini-4-carbon", effort: "medium", accountOverride: "acct-b" },
    ],
  });

  const ensureCalls: RoomSubchannelEnsureInput[] = [];
  const turnCalls: RoomSubchannelTurnInput[] = [];

  const subchannels: RoomSubchannelExecutor = {
    async ensureSubchannel(input) {
      ensureCalls.push(input);
      const now = new Date().toISOString();
      return {
        thread: {
          threadId: input.existingThreadId ?? `thread-${input.member.memberId}`,
          projectId: input.targetProjectId ?? "room-system",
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
      turnCalls.push(input);
      input.onDelta?.(`${input.modelId}:`);
      return {
        ok: true,
        content: `${input.modelId}:${input.effort}:${input.accountOverride}`,
        account: input.accountOverride ?? null,
        latencyMs: 12,
        threadId: input.threadId,
      };
    },
    async cancelTurn() {},
    async switchAccount(_threadId, account) {
      return { account };
    },
  };

  const runner = new RoomRunner({ service, dir, subchannels, machineId: "host-a" });
  const res = await runner.runBlindRound(room.roomId, { prompt: "检查参数透传" });

  expect(ensureCalls).toHaveLength(2);
  expect(ensureCalls.map((c) => c.targetProjectId)).toEqual(["proj-1", "proj-1"]);
  expect(turnCalls).toHaveLength(2);
  expect(turnCalls.map((t) => [t.modelId, t.effort, t.accountOverride, t.ledger.machine, t.ledger.retryRelation])).toEqual([
    ["gemini-4-neon", "high", "acct-a", "host-a", "initial"],
    ["gemini-4-carbon", "medium", "acct-b", "host-a", "initial"],
  ]);

  const answers = res.newMessages.filter((m) => m.kind === "blind_answer");
  expect(answers.map((a) => a.content)).toEqual(["gemini-4-neon:high:acct-a", "gemini-4-carbon:medium:acct-b"]);

  const meta = service.getRoomMeta(room.roomId);
  expect(meta.subchannels.m1?.activeThreadId).toBe("thread-m1");
  expect(meta.subchannels.m1?.lastSeenSeq).toBe(1);
  expect(meta.subchannels.m2?.activeThreadId).toBe("thread-m2");
  expect(meta.subchannels.m2?.lastSeenSeq).toBe(1);
});

it("resets lastSeenSeq to 0 on subchannel rollover (recreated=true) and updates activeThreadId", async () => {
  const dir = makeTempDir("room-launch-rollover-");
  const bus = { emit: () => {} } as unknown as EventBus;
  const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
  const room = service.createRoom({
    title: "滚转上下文重建组",
    mode: "mention",
    stewardEnabled: false,
    members: [
      { memberId: "m1", label: "席位1", entryId: "claude", modelId: "claude-sonnet-4" },
      { memberId: "m2", label: "席位2", entryId: "codex", modelId: "gpt-5" },
    ],
  });

  let turnIdx = 0;
  let forceRecreated = false;
  const promptsByTurn: string[] = [];

  const subchannels: RoomSubchannelExecutor = {
    async ensureSubchannel(input) {
      const now = new Date().toISOString();
      const recreated = forceRecreated || !input.existingThreadId;
      const threadId = recreated ? `t-new-${++turnIdx}` : input.existingThreadId!;
      return {
        thread: {
          threadId,
          projectId: "room-system",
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
        recreated,
        previousThreadId: forceRecreated ? input.existingThreadId : null,
      };
    },
    async executeTurn(input) {
      promptsByTurn.push(input.prompt);
      const rolledOver = promptsByTurn.length === 1 ? "t-rolled-1" : null;
      return {
        ok: true,
        content: `reply-${promptsByTurn.length}`,
        account: null,
        latencyMs: 5,
        threadId: input.threadId,
        ...(rolledOver ? { rolledOverToThreadId: rolledOver } : {}),
      };
    },
    async cancelTurn() {},
    async switchAccount(_t, account) {
      return { account };
    },
  };

  const runner = new RoomRunner({ service, dir, subchannels });
  await runner.runMentionRound(room.roomId, { prompt: "第一轮问题_SECRET_ONE", targetMemberIds: ["m1"] });
  expect(service.getSubchannelBinding(room.roomId, "m1")?.activeThreadId).toBe("t-rolled-1");

  // Second turn on m2 only (creates incremental message), then rollover on m1
  await runner.runMentionRound(room.roomId, { prompt: "第二轮只问m2", targetMemberIds: ["m2"] });
  forceRecreated = true;
  await runner.runMentionRound(room.roomId, { prompt: "滚转后重建问m1", targetMemberIds: ["m1"] });
  expect(promptsByTurn.at(-1)).toContain("第一轮问题_SECRET_ONE");
  expect(promptsByTurn.at(-1)).toContain("第二轮只问m2");
});

it("launches real ACP members via startKernel /api/rooms/:id/blind with distinct models", async () => {
  const dir = makeTempDir("room-kernel-launch-");
  const mockAgentFile = path.join(dir, "mock-acp-models.mjs");
  fs.writeFileSync(
    mockAgentFile,
    `
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let model = "default";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return send({ id, result: { sessionId: "s-1" } });
  if (method === "session/set_model") { model = params.modelId; return send({ id, result: { models: { currentModelId: model } } }); }
  if (method === "session/set_config_option") { if (params.configId === "model") model = params.value; return send({ id, result: {} }); }
  if (method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "model=" + model } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
});
`,
  );

  const mockEntry: Entry = {
    id: "mock-acp",
    label: "Mock ACP",
    command: process.execPath,
    args: [mockAgentFile],
    installed: true,
    automationAllowed: true,
    models: [
      { modelId: "neon", name: "Neon" },
      { modelId: "carbon", name: "Carbon" },
    ],
    capabilities: { mcp: false, loadSession: false, cancel: true, nativeCompact: false },
  };

  const gw = new GatewayService({
    dataDir: dir,
    magpieConfigDir: dir,
    lennyDir: dir,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    execFileImpl: async () => {
      throw Error("No gateway process in fixture");
    },
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
  gw.modelCatalog = async () => null;

  const kernel = await startKernel({
    dataDir: dir,
    entries: [mockEntry],
    entriesFile: path.join(dir, "entries.json"),
    port: 0,
    disableAutoMagpie: true,
    gatewayService: gw,
    authToken: "test-room-launch",
  });
  onTestFinished(async () => {
    await kernel.dispose();
  });

  const client = new RemoteKernelClient(kernel.baseUrl, { token: "test-room-launch", fetch: nodeFetch });
  const created = await client.request("/api/rooms", DiscussionRoomSchema, {
    method: "POST",
    body: JSON.stringify({
      title: "真实子频道启动测试",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "席位Neon", entryId: "mock-acp", modelId: "neon" },
        { memberId: "m2", label: "席位Carbon", entryId: "mock-acp", modelId: "carbon" },
      ],
    }),
  });

  const blindRes = await client.request(`/api/rooms/${created.roomId}/blind`, RoomRoundResponseSchema, {
    method: "POST",
    body: JSON.stringify({ prompt: "确认各自模型" }),
  });
  const answers = blindRes.newMessages.filter((m) => m.kind === "blind_answer");
  expect(answers).toHaveLength(2);
  expect(answers.map((a) => a.status)).toEqual(["ok", "ok"]);
});
