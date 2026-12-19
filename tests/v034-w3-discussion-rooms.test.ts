// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import {
  DiscussionRoomSchema,
  ROOM_MENTION_CONTEXT_BUDGET_CHARS,
  RoomListResponseSchema,
  RoomRoundResponseSchema,
  type DiscussionRoom,
  type RoomMessage,
} from "../src/shared/contracts/rooms";
import { KernelSnapshot } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import type { Entry } from "../src/kernel/acpEntries";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { assertSafeRoomId, RoomStore } from "../src/kernel/rooms/roomStore";
import { startKernel } from "../src/kernel/server";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { CreateRoomModal } from "../src/renderer/features/bots/rooms/CreateRoomModal";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { App } from "../src/renderer/App";
import {
  clearDiscussionRoom,
  ROOMS_SELECTED_KEY,
  ROOMS_VIEW_MODE_KEY,
  selectDiscussionRoom,
} from "../src/renderer/store/roomsClient";
import { applyWsEvent, resetRoomsStoreForTests } from "../src/renderer/store/roomsStore";
import * as wb from "../src/renderer/store/workbenchStore";
import { createMockRoomSubchannels } from "./helpers/roomTestSubchannel";
import { ensureTestStorage } from "./testStorage";

const BACKUP_EXCLUDED_RE =
  /^(?:renewal-ownership\.json|agy-native-refresh\.json(?:\.lock)?|auth\.(?:json|seal)(?:\..*)?|mcp-seal(?:\..*)?|kernel\.lock|instance\.lock(?:-.*)?|usage\.jsonl|vault\.json|keystore|logs|versions|bin|backup|db-snapshots|\.env.*)$|\.env$|oauth|secret|credential|token|\.(?:pem|key)$|\.sqlite-(?:wal|shm|journal)$/i;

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

async function startTestKernel(dir: string, authToken: string, entries: Entry[] = []) {
  const gw = new GatewayService({
    dataDir: dir, magpieConfigDir: dir, lennyDir: dir,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    execFileImpl: async () => { throw Error("No gateway process in fixture"); },
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
  gw.modelCatalog = async () => null;
  const kernel = await startKernel({
    dataDir: dir, entries, entriesFile: path.join(dir, "entries.json"),
    port: 0, disableAutoMagpie: true, gatewayService: gw, authToken,
  });
  onTestFinished(async () => { await kernel.dispose(); });
  return { kernel, client: new RemoteKernelClient(kernel.baseUrl, { token: authToken, fetch: nodeFetch }) };
}

const SAMPLE_MEMBERS = [
  { memberId: "m1", label: "架构师", entryId: "claude", modelId: "claude-sonnet-4" },
  { memberId: "m2", label: "安全审计", entryId: "codex", modelId: "gpt-5" },
  { memberId: "m3", label: "性能顾问", entryId: "lenny", modelId: "gemini-2.5-pro" },
];

describe("RoomStore unbounded JSONL persistence & security", () => {
  it("creates, lists, updates, archives, deletes rooms and avoids backup exclusion regex", () => {
    const dir = makeTempDir("syn-rooms-store-");
    const store = new RoomStore(dir);
    const created = store.create({ title: "方案盲评组", topic: "评估缓存一致性方案", mode: "blind", members: SAMPLE_MEMBERS });
    expect(created.roomId).toBeTruthy();
    expect(created.members).toHaveLength(3);
    expect(BACKUP_EXCLUDED_RE.test("index.json")).toBe(false);
    expect(BACKUP_EXCLUDED_RE.test(`room-${created.roomId}.meta.json`)).toBe(false);
    expect(BACKUP_EXCLUDED_RE.test(`room-${created.roomId}.jsonl`)).toBe(false);
    expect(fs.existsSync(path.join(dir, "modules", "rooms", `room-${created.roomId}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(dir, "modules", "rooms", `room-${created.roomId}.jsonl`))).toBe(true);

    expect(store.list()).toHaveLength(1);
    const updated = store.update(created.roomId, { title: "方案盲评组 v2", archived: true });
    expect(updated.title).toBe("方案盲评组 v2");
    expect(updated.archived).toBe(true);
    expect(store.list(false)).toHaveLength(0);
    expect(store.list(true)).toHaveLength(1);

    store.delete(created.roomId);
    expect(store.list(true)).toHaveLength(0);
    expect(() => store.get(created.roomId)).toThrow();
  });

  it("rebuilds index from disk when index.json is corrupt and skips corrupt room files", () => {
    const dir = makeTempDir("syn-rooms-corrupt-");
    const store = new RoomStore(dir);
    const valid = store.create({ title: "正常讨论组", mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2) });
    fs.writeFileSync(path.join(dir, "modules", "rooms", "room-corrupt-1.json"), "{not-json", "utf8");
    fs.writeFileSync(path.join(dir, "modules", "rooms", "index.json"), "{corrupt-index", "utf8");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const listed = store.list(true);
    expect(listed.map((r) => r.roomId)).toEqual([valid.roomId]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("blocks path traversal, Windows reserved names, and backup-excluded roomIds", () => {
    const dir = makeTempDir("syn-rooms-sec-");
    const store = new RoomStore(dir);
    for (const badId of ["../etc", "a/b", "a\\b", ".", "..", "con", "nul", "my-token-1", "oauth-room"]) {
      expect(() => assertSafeRoomId(badId)).toThrow();
      expect(() => store.get(badId)).toThrow();
    }
  });

  it("persists >600 messages and >600KB JSONL payloads with zero truncation and reads legacy .json read-only", () => {
    const dir = makeTempDir("syn-rooms-jsonl-unbounded-");
    const store = new RoomStore(dir);
    const room = store.create({ title: "长讨论无截断组", mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2) });
    const batch620: RoomMessage[] = Array.from({ length: 620 }, (_, i) => ({
      messageId: `msg-${i}`, kind: "blind_answer", roundId: `r-${Math.floor(i / 2)}`, mode: "blind",
      memberId: "m1", memberLabel: "架构师", content: `第 ${i} 条消息`, status: "ok",
      createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    }));
    const afterCount = store.appendMessages(room.roomId, batch620).room;
    expect(afterCount.messages).toHaveLength(620);
    expect(afterCount.trimmedCount).toBe(0);
    expect(afterCount.messages[0].messageId).toBe("msg-0");

    const bigPayload = "A".repeat(90 * 1024);
    const bigBatch: RoomMessage[] = Array.from({ length: 8 }, (_, i) => ({
      messageId: `big-${i}`, kind: "mention_reply", roundId: `big-r-${i}`, mode: "mention",
      memberId: "m2", memberLabel: "安全审计", content: bigPayload, status: "ok",
      createdAt: new Date(1700001000000 + i * 1000).toISOString(),
    }));
    const afterBytes = store.appendMessages(room.roomId, bigBatch).room;
    const jsonlSize = fs.statSync(path.join(dir, "modules", "rooms", `room-${room.roomId}.jsonl`)).size;
    expect(jsonlSize).toBeGreaterThan(600 * 1024);
    expect(afterBytes.trimmedCount).toBe(0);
    expect(afterBytes.messages).toHaveLength(628);
    expect(store.get(room.roomId).messages.at(-1)?.messageId).toBe("big-7");

    const legacyId = "legacy-ro-room";
    const legacyPath = path.join(dir, "modules", "rooms", `room-${legacyId}.json`);
    fs.writeFileSync(legacyPath, JSON.stringify({
      roomId: legacyId, title: "旧版只读组", mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2),
      archived: false, trimmedCount: 2, messages: [batch620[0]],
      createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z",
    }), "utf8");
    const legacyRoom = store.get(legacyId);
    expect(legacyRoom.title).toBe("旧版只读组");
    expect(legacyRoom.trimmedCount).toBe(2);
    expect(fs.existsSync(path.join(dir, "modules", "rooms", `room-${legacyId}.meta.json`))).toBe(false);
    expect(fs.existsSync(legacyPath)).toBe(true);
  });
});

describe("RoomRunner blind isolation, judge synthesis, @ mention routing & queue", () => {
  it("enforces strict blind isolation, tolerates single-member failure, and runs judge synthesis", async () => {
    const dir = makeTempDir("syn-rooms-runner-");
    const store = new RoomStore(dir);
    const room = store.create({ title: "盲评隔离测试", topic: "禁止同轮互见", mode: "blind", stewardEnabled: false, members: SAMPLE_MEMBERS });
    const promptsSeen = new Map<string, string>();
    const secretByMember: Record<string, string> = { m1: "BLIND_TOKEN_ALPHA_991", m2: "BLIND_TOKEN_BETA_992", m3: "BLIND_TOKEN_GAMMA_993" };
    const runner = new RoomRunner({
      store, dir, getEntry: () => undefined,
      subchannels: createMockRoomSubchannels(async (req) => {
        if (req.kind === "blind_answer") {
          promptsSeen.set(req.member.memberId, req.prompt);
          if (req.member.memberId === "m2") return { ok: false, text: "", error: "成员模型超时", latencyMs: 42 };
          return { ok: true, text: `结论:${secretByMember[req.member.memberId]}`, latencyMs: 25 };
        }
        promptsSeen.set(`judge:${req.member.memberId}`, req.prompt);
        return { ok: true, text: "1. 共识要点\n2. 核心分歧\n3. 建议行动", latencyMs: 30 };
      }, { store }),
    });
    const blindRes = await runner.runBlindRound(room.roomId, { prompt: "请分别评估双写方案" });
    const answers = blindRes.newMessages.filter((m) => m.kind === "blind_answer");
    expect(answers).toHaveLength(3);
    expect(blindRes.newMessages.some((m) => m.kind === "blind_reveal")).toBe(true);
    expect(answers.find((a) => a.memberId === "m1")?.status).toBe("ok");
    expect(answers.find((a) => a.memberId === "m2")?.status).toBe("error");
    expect(answers.find((a) => a.memberId === "m2")?.error).toContain("成员模型超时");
    expect(answers.find((a) => a.memberId === "m3")?.status).toBe("ok");
    expect(promptsSeen.get("m1")).not.toContain(secretByMember.m2);
    expect(promptsSeen.get("m1")).not.toContain(secretByMember.m3);
    expect(promptsSeen.get("m2")).not.toContain(secretByMember.m1);
    expect(promptsSeen.get("m3")).not.toContain(secretByMember.m1);

    const judgeRes = await runner.runJudgeSynthesis(room.roomId, { roundId: blindRes.roundId, judgeMemberId: "m1" });
    const judgePrompt = promptsSeen.get("judge:m1")!;
    expect(judgePrompt).toContain(secretByMember.m1);
    expect(judgePrompt).not.toContain("成员模型超时");
    expect(judgePrompt).toContain(secretByMember.m3);
    expect(judgeRes.newMessages[0].kind).toBe("judge_summary");
  });

  it("routes @member single target, @all parallel targets, and serializes same-(room,member) turns while running distinct members concurrently", async () => {
    const dir = makeTempDir("syn-rooms-mention-");
    const store = new RoomStore(dir);
    const room = store.create({ title: "@追问路由测试", mode: "mention", stewardEnabled: false, members: SAMPLE_MEMBERS });
    const longHistory: RoomMessage[] = Array.from({ length: 16 }, (_, i) => ({
      messageId: `hist-${i}`, kind: "mention_reply", roundId: `old-${i}`, mode: "mention",
      memberId: "m1", memberLabel: "架构师", content: `历史记录-${i}-` + "X".repeat(1800),
      status: "ok", createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    }));
    store.appendMessages(room.roomId, longHistory);

    const calledMembers: string[] = [];
    let capturedPrompt = "";
    const waiters: Array<() => void> = [];
    let slowMember: string | null = null;
    const runner = new RoomRunner({
      store, dir, getEntry: () => undefined,
      subchannels: createMockRoomSubchannels(async (req) => {
        calledMembers.push(req.member.memberId);
        capturedPrompt = req.prompt;
        if (slowMember === req.member.memberId) await new Promise<void>((resolve) => { waiters.push(resolve); });
        return { ok: true, text: `来自 ${req.member.label} 的回复`, latencyMs: 12 };
      }, { store }),
    });
    const single = await runner.runMentionRound(room.roomId, { prompt: "@安全审计 请检查权限校验" });
    expect(calledMembers).toEqual(["m2"]);
    expect(single.newMessages.filter((m) => m.kind === "mention_reply")).toHaveLength(1);
    expect(capturedPrompt.length).toBeLessThanOrEqual(ROOM_MENTION_CONTEXT_BUDGET_CHARS + 600);

    calledMembers.length = 0;
    const allRes = await runner.runMentionRound(room.roomId, { prompt: "@all 请给出最终结论" });
    expect(calledMembers).toEqual(["m1", "m2", "m3"]);
    expect(allRes.newMessages.filter((m) => m.kind === "mention_reply")).toHaveLength(3);

    calledMembers.length = 0;
    slowMember = "m1";
    const inflightM1 = runner.runMentionRound(room.roomId, { prompt: "@架构师 第一问", targetMemberIds: ["m1"] });
    await new Promise((r) => setTimeout(r, 15));
    const fastM2 = await runner.runMentionRound(room.roomId, { prompt: "@安全审计 并发问题", targetMemberIds: ["m2"] });
    expect(fastM2.newMessages.some((m) => m.memberId === "m2" && m.status === "ok")).toBe(true);
    const queuedM1 = runner.runMentionRound(room.roomId, { prompt: "@架构师 排队第二问", targetMemberIds: ["m1"] });
    await new Promise((r) => setTimeout(r, 15));
    expect(calledMembers.filter((id) => id === "m1")).toHaveLength(1);
    slowMember = null;
    for (const resolve of waiters) resolve();
    await Promise.all([inflightM1, queuedM1]);
    expect(calledMembers.filter((id) => id === "m1")).toHaveLength(2);
  });
});

describe("/api/rooms/** REST integration via startKernel", () => {
  it("handles full CRUD, blind round, judge synthesis, and @mention round over HTTP", async () => {
    const dir = makeTempDir("syn-rooms-http-");
    const mockAgentFile = path.join(dir, "mock-acp.mjs");
    fs.writeFileSync(mockAgentFile, `
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return send({ id, result: { sessionId: "s-room-1" } });
  if (method === "session/set_model" || method === "session/set_config_option") return send({ id, result: {} });
  if (method === "session/prompt") {
    const text = params.prompt[0].text;
    const tag = text.includes("综合裁判") ? "裁判裁决结论" : text.includes("成员B") ? "成员B独立观点" : "成员A独立观点";
    send({ method: "session/update", params: { sessionId: "s-room-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: tag } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
});`);
    const mockEntry: Entry = {
      id: "mock-acp", label: "Mock ACP", command: process.execPath, args: [mockAgentFile],
      installed: true, automationAllowed: true, models: [{ modelId: "mock-v1", name: "Mock v1" }],
      capabilities: { mcp: false, loadSession: false, cancel: true, nativeCompact: false },
    };
    const { client } = await startTestKernel(dir, "test-room-http", [mockEntry]);
    const created = (await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "HTTP 集成讨论组", mode: "blind", stewardEnabled: false,
        members: [{ memberId: "m1", label: "成员A", entryId: "mock-acp" }, { memberId: "m2", label: "成员B", entryId: "mock-acp" }],
      }),
    })) as DiscussionRoom;
    expect(created.title).toBe("HTTP 集成讨论组");
    expect((await client.request("/api/rooms", RoomListResponseSchema)).rooms).toHaveLength(1);

    const blindRes = await client.request(`/api/rooms/${created.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ prompt: "分析方案" }),
    });
    expect(blindRes.newMessages.filter((m) => m.kind === "blind_answer")).toHaveLength(2);
    const judgeRes = await client.request(`/api/rooms/${created.roomId}/judge`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ roundId: blindRes.roundId, judgeMemberId: "m1" }),
    });
    expect(judgeRes.newMessages[0].content).toContain("裁判裁决结论");
    const mentionRes = await client.request(`/api/rooms/${created.roomId}/mention`, RoomRoundResponseSchema, {
      method: "POST", body: JSON.stringify({ prompt: "@成员B 请细化" }),
    });
    expect(mentionRes.newMessages.filter((m) => m.kind === "mention_reply")[0].content).toContain("成员B独立观点");

    const delRes = await client.request(
      `/api/rooms/${created.roomId}`,
      z.object({ ok: z.literal(true), roomId: z.string(), trashed: z.literal(true), trashId: z.string() }),
      { method: "DELETE" },
    );
    expect(delRes.trashed).toBe(true);
    expect((await client.request("/api/rooms", RoomListResponseSchema)).rooms).toHaveLength(0);
    const trashItems = await client.request("/api/trash", z.array(z.object({ trashId: z.string(), resourceId: z.string() })));
    expect(trashItems.some((t) => t.trashId === delRes.trashId && t.resourceId === `room:${created.roomId}`)).toBe(true);
    await client.request(`/api/trash/${encodeURIComponent(delRes.trashId)}/restore`, z.unknown(), { method: "POST", body: JSON.stringify({}) });
    const restoredRoom = await client.request(`/api/rooms/${created.roomId}`, DiscussionRoomSchema);
    expect(restoredRoom.messages.length).toBeGreaterThanOrEqual(4);

    const owner = await client.createBot({ name: "绑定助手", entryId: "mock-acp", mode: "persistent" });
    const bound = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "绑定检测", mode: "blind", stewardEnabled: false,
        members: [{ memberId: "a", label: "成员A", entryId: "mock-acp", botId: owner.botId }, { memberId: "b", label: "成员B", entryId: "mock-acp" }],
      }),
    });
    const invoke = (action: string, body: unknown) =>
      client.request(`/api/rooms/${bound.roomId}/${action}`, RoomRoundResponseSchema, { method: "POST", body: JSON.stringify(body) });
    expect((await client.updateBot(owner.botId, { enabled: false })).enabled).toBe(false);
    const check = await invoke("blind", { prompt: "核验" });
    const blocked = { memberId: "a", status: "error", error: expect.stringContaining("停用") };
    expect(check.newMessages).toEqual(expect.arrayContaining([expect.objectContaining(blocked), expect.objectContaining({ memberId: "b", status: "ok" })]));
    const refId = { roundId: check.roundId };
    expect((await invoke("retry", refId)).newMessages).toMatchObject([blocked]);
    expect((await invoke("judge", { ...refId, judgeMemberId: "a" })).newMessages).toMatchObject([blocked]);
    expect((await invoke("mention", { prompt: "@成员A 问题" })).newMessages.at(-1)).toMatchObject(blocked);
    await client.updateBot(owner.botId, { enabled: true });
    expect((await invoke("retry", refId)).newMessages).toMatchObject([{ memberId: "a", status: "ok" }]);
    await client.deleteBot(owner.botId);
    const orphaned = await invoke("blind", { prompt: "已删助手不能代表原身份作答" });
    expect(orphaned.newMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ memberId: "a", status: "error", error: expect.stringContaining("绑定的助手已不存在") }),
      expect.objectContaining({ memberId: "b", status: "ok" }),
    ]));

    const catalog = await client.listCapabilityCatalog({ query: "discussion_room" });
    expect(catalog.items.map((item) => item.id)).toEqual(expect.arrayContaining(["list_discussion_rooms", "read_discussion_room", "create_discussion_room"]));
    const capCreated = await client.invokeCapability("create_discussion_room", {
      title: "能力目录创建组", mode: "blind", members: [{ label: "成员1", entryId: "mock-acp" }, { label: "成员2", entryId: "mock-acp" }],
    });
    const capRoomId = (capCreated.result as DiscussionRoom).roomId;
    expect(((await client.invokeCapability("read_discussion_room", { roomId: capRoomId })).result as DiscussionRoom).title).toBe("能力目录创建组");
    const capList = await client.invokeCapability("list_discussion_rooms", { includeArchived: true });
    expect((capList.result as { rooms: Array<{ roomId: string }> }).rooms.some((r) => r.roomId === capRoomId)).toBe(true);
  });

  it("R2 P0-2 & P1-7: delete failure preserves active copy; read-only list rebuilds in-memory and bounds legacy >maxRooms", async () => {
    const dir = makeTempDir("syn-rooms-r2-");
    const store = new RoomStore(dir, { maxRooms: 3 });
    const r1 = store.create({ title: "防丢测试组1", mode: "blind", members: [{ label: "甲", entryId: "claude" }, { label: "乙", entryId: "codex" }] });
    const r2 = store.create({ title: "防丢测试组2", mode: "blind", members: [{ label: "甲", entryId: "claude" }, { label: "乙", entryId: "codex" }] });
    fs.unlinkSync(store.indexFile);
    expect(store.list(true).map((r) => r.roomId).sort()).toEqual([r1.roomId, r2.roomId].sort());
    expect(fs.existsSync(store.indexFile)).toBe(false);

    const r3 = store.create({ title: "组3", mode: "blind", members: [{ label: "甲", entryId: "claude" }, { label: "乙", entryId: "codex" }] });
    const legacyExtraId = "legacy-room-overflow";
    fs.writeFileSync(
      path.join(store.roomsDir, `room-${legacyExtraId}.json`),
      JSON.stringify({ ...r3, roomId: legacyExtraId, title: "历史遗留组", updatedAt: "2020-01-01T00:00:00.000Z" }),
      { mode: 0o600 },
    );
    fs.unlinkSync(store.indexFile);
    expect(store.list(true)).toHaveLength(3);
    expect(fs.existsSync(store.indexFile)).toBe(false);
    expect(store.get(legacyExtraId).title).toBe("历史遗留组");
    expect(() => store.create({ title: "超限新组", mode: "blind", members: [{ label: "甲", entryId: "claude" }, { label: "乙", entryId: "codex" }] })).toThrow(/上限/);

    const kDir = makeTempDir("syn-rooms-r2-kernel-");
    const { client } = await startTestKernel(kDir, "test-room-r2-del");
    const created = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST", body: JSON.stringify({ title: "删除容错组", mode: "blind", members: [{ label: "A", entryId: "mock-acp" }, { label: "B", entryId: "mock-acp" }] }),
    });
    const activeFile = path.join(kDir, "modules", "rooms", `room-${created.roomId}.meta.json`);
    const indexPrefix = path.join(kDir, "modules", "rooms", "index.json.");
    const realOpenSync = fs.openSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      if (typeof p === "string" && p.startsWith(indexPrefix)) throw Object.assign(new Error("EIO: simulated index write failure"), { code: "EIO" });
      return realOpenSync(p, flags, mode);
    });
    try {
      await expect(client.request(`/api/rooms/${encodeURIComponent(created.roomId)}`, z.any(), { method: "DELETE" })).rejects.toThrow();
    } finally {
      openSpy.mockRestore();
    }
    expect(fs.existsSync(activeFile)).toBe(true);
    expect((await client.request(`/api/rooms/${encodeURIComponent(created.roomId)}`, DiscussionRoomSchema)).title).toBe("删除容错组");
  });
});

describe("Frontend CreateRoomModal, BotSidebarPane & DiscussionRoomView UI", () => {
  afterEach(() => {
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    vi.restoreAllMocks();
  });

  it("renders CreateRoomModal, BotSidebarPane rooms section, DiscussionRoomView blind/judge/@mention autocomplete", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 400, 220, 32));
    localStorage.removeItem(ROOMS_SELECTED_KEY);
    localStorage.removeItem(ROOMS_VIEW_MODE_KEY);

    const dir = makeTempDir("syn-rooms-ui-");
    const store = new RoomStore(dir);
    const runner = new RoomRunner({
      store, dir, getEntry: () => undefined, emitEvent: (ev) => applyWsEvent("n-local", ev),
      subchannels: createMockRoomSubchannels(async (req) => ({
        ok: true,
        text: req.kind === "judge_summary" ? "裁判总结：方案A更优" : req.kind === "steward_summary" ? "## 共识\n- 管家总结：方案A更优" : `${req.member.label} 的专业回答`,
        latencyMs: 18,
      }), { store }),
    });

    const at = new Date().toISOString();
    const snapshot = KernelSnapshot.parse({
      machine: { machineId: "m-local", displayName: "本机", hostname: "local", osKind: "linux" },
      epoch: "e1", seq: 1,
      projects: [{ projectId: "p1", machineId: "m-local", name: "测试项目", cwd: dir, createdAt: at, updatedAt: at }],
      entries: [
        { id: "claude", label: "Claude Code", command: "claude", installed: true, automationAllowed: true, models: [{ modelId: "claude-sonnet-4", name: "Claude Sonnet 4" }], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } },
        { id: "codex", label: "Codex", command: "codex", installed: true, automationAllowed: true, models: [{ modelId: "gpt-5", name: "GPT-5" }], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } },
      ],
      threads: [], bots: [], schedules: [], pendingApprovals: [], touchedFilesByThread: {},
    });

    const backup = wb.useWorkbench.getState();
    const fakeClient = {
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        const url = new URL(reqPath, "http://127.0.0.1");
        const [, , section, roomId, action] = url.pathname.split("/");
        if (section !== "rooms") throw new Error("unexpected path " + reqPath);
        let result: unknown;
        if (!roomId && method === "GET") result = { rooms: store.list(url.searchParams.get("includeArchived") === "1") };
        else if (!roomId && method === "POST") result = store.create(body);
        else if (roomId && !action && method === "GET") result = store.get(roomId);
        else if (roomId && !action && method === "PATCH") result = store.update(roomId, body);
        else if (roomId && !action && method === "DELETE") {
          store.delete(roomId);
          result = { ok: true, roomId };
        } else if (roomId && action === "blind" && method === "POST") result = await runner.runBlindRound(roomId, body);
        else if (roomId && action === "judge" && method === "POST") result = await runner.runJudgeSynthesis(roomId, body);
        else if (roomId && action === "summarize" && method === "POST") result = await runner.summarizeRound(roomId, body);
        else if (roomId && action === "mention" && method === "POST") result = await runner.runMentionRound(roomId, body);
        else if (roomId && action === "draft" && method === "GET") result = store.getDraft(roomId);
        else if (roomId && action === "draft" && method === "PUT") result = await store.saveDraft(roomId, body);
        return schema.parse(result);
      },
    };
    vi.spyOn(wb, "governanceClient").mockReturnValue(fakeClient as unknown as ReturnType<typeof wb.governanceClient>);
    wb.useWorkbench.setState({
      nodes: { "n-local": { config: { nodeId: "n-local", label: "本机", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    // 1. CreateRoomModal opens, creates a room, and persists selection
    const onCloseModal = vi.fn();
    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose: onCloseModal, defaultNodeId: "n-local" })));
    const titleInput = document.querySelector<HTMLInputElement>("#room-title-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(titleInput, "UI 盲评测试组");
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const createBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => createBtn.click());
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    const createdRooms = store.list();
    expect(createdRooms).toHaveLength(1);
    const roomId = createdRooms[0].roomId;
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toContain(roomId);

    // 2. BotSidebarPane lists the room and selects it
    await act(async () => root.render(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() })));
    expect(host.textContent).toContain("讨论组");
    expect(host.textContent).toContain("UI 盲评测试组");

    // 3. DiscussionRoomView blind round + judge synthesis + @mention autocomplete
    selectDiscussionRoom({ nodeId: "n-local", roomId });
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId })));
    const viewEl = host.querySelector('[data-testid="discussion-room-view"]')!;
    expect(viewEl.className).toContain("overflow-hidden");
    expect(host.querySelector('[data-testid="room-scroll-area"]')?.className).toContain("overflow-y-auto");

    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "评估缓存方案");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBlindBtn = host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!;
    expect(sendBlindBtn.textContent).toContain("发送");
    await act(async () => sendBlindBtn.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(host.textContent).toContain("Claude Code 的专业回答");
    expect(host.textContent).toContain("Codex 的专业回答");

    // Verify Steward or manual judge synthesis
    const judgeBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("让 Claude Code 综合"));
    if (judgeBtn) {
      await act(async () => judgeBtn.click());
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(host.textContent).toContain("裁判总结：方案A更优");
    } else {
      expect(host.textContent).toContain("管家总结：方案A更优");
    }

    // Switch to @mention mode and test @ autocomplete
    const mentionTab = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("@追问"))!;
    await act(async () => mentionTab.click());
    expect(localStorage.getItem(ROOMS_VIEW_MODE_KEY)).toBe("mention");

    const mentionTextarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(mentionTextarea, "@Cla");
      mentionTextarea.selectionStart = 4;
      mentionTextarea.selectionEnd = 4;
      mentionTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const ac = host.querySelector('[data-testid="room-mention-autocomplete"]');
    expect(ac).toBeTruthy();
    expect(ac?.textContent).toContain("Claude Code");

    // Press Enter in textarea to insert completion from autocomplete
    await act(async () => {
      mentionTextarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(mentionTextarea.value).toContain("@Claude Code ");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(mentionTextarea, "@Claude Code 请补充细节");
      mentionTextarea.selectionStart = 20;
      mentionTextarea.selectionEnd = 20;
      mentionTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendFollowupBtn = host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!;
    await act(async () => sendFollowupBtn.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(host.textContent).toContain("@追问");

    // 4. [P2-1] CreateRoomModal with mention mode syncs ROOMS_VIEW_MODE_KEY
    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose: vi.fn(), defaultNodeId: "n-local" })));
    const title2 = document.querySelector<HTMLInputElement>("#room-title-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title2, "追问模式组");
      title2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const mentionModeBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "自由 @ 追问")!;
    await act(async () => mentionModeBtn.click());
    const createBtn2 = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => createBtn2.click());
    expect(localStorage.getItem(ROOMS_VIEW_MODE_KEY)).toBe("mention");
    const mentionRoom = store.list().find((r) => r.title === "追问模式组")!;

    // 5. [P1-2] BotSidebarPane: delete requires confirm (cancel keeps, confirm deletes); archive shows collapsible 已归档 (N) & restore
    await act(async () => root.render(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() })));
    const delBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="删除讨论组 追问模式组"]`)!;
    await act(async () => delBtn.click());
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    const cancelDelBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent === "取消") as HTMLButtonElement;
    await act(async () => cancelDelBtn.click());
    expect(store.list(true).some((r) => r.roomId === mentionRoom.roomId)).toBe(true);

    await act(async () => delBtn.click());
    const toastSpy = vi.spyOn(toast, "success");
    const confirmDelBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent === "移入回收站") as HTMLButtonElement;
    await act(async () => confirmDelBtn.click());
    expect(store.list(true).some((r) => r.roomId === mentionRoom.roomId)).toBe(false);
    expect(toastSpy).toHaveBeenCalledWith("已将讨论组移入回收站（30 天内可在「历史与撤销 → 回收站」恢复）");

    // Archive first room -> appears in collapsible 已归档 (1) and can be restored
    const archBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="归档讨论组 UI 盲评测试组"]`)!;
    await act(async () => archBtn.click());
    const archToggle = host.querySelector<HTMLButtonElement>('[data-testid="rooms-archived-toggle"]')!;
    expect(archToggle.textContent).toContain("已归档 (1)");
    await act(async () => archToggle.click());
    expect(host.textContent).toContain("UI 盲评测试组");
    const restoreBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="恢复讨论组 UI 盲评测试组"]`)!;
    await act(async () => restoreBtn.click());
    expect(store.get(roomId).archived).toBe(false);

    // 6. [P2-2] DiscussionRoomView error state has 返回助手 button that clears selectedRoom
    selectDiscussionRoom({ nodeId: "n-local", roomId: "missing-room-404" });
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId: "missing-room-404" })));
    const backBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "返回助手")!;
    expect(backBtn).toBeTruthy();
    await act(async () => backBtn.click());
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toBeNull();
  });

  it("clears selectedRoom on mainOpenSeq/openThread in App and calls /api/bots/:id/reset in BotShortcut", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 400, 220, 32));
    localStorage.setItem("syn-ui:active-view", "bots");

    const dir = makeTempDir("syn-rooms-p1-reg-");
    const at = new Date().toISOString();
    const bot = {
      botId: "b-reset-1",
      name: "总控助理",
      entryId: "claude",
      mode: "persistent" as const,
      recipeFile: path.join(dir, "recipe.md"),
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.5,
      fallbackRolloverRatio: 0.55,
      nativeCompactCount: 0,
      status: "error" as const,
      lastError: "上下文超限",
      activeThreadId: "t-bot-1",
      previousThreadId: "t-prev-1",
      createdAt: at,
      updatedAt: at,
    };
    const botThread = {
      threadId: "t-bot-1",
      projectId: "p1",
      entryId: "claude",
      title: "机器人会话",
      status: "error" as const,
      errorMessage: "上下文超限",
      archived: false,
      originKind: "bot" as const,
      botId: "b-reset-1",
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };
    const snapshot = KernelSnapshot.parse({
      machine: { machineId: "m-local", displayName: "本机", hostname: "local", osKind: "linux" },
      epoch: "e1",
      seq: 1,
      projects: [{ projectId: "p1", machineId: "m-local", name: "系统", cwd: dir, isSystem: true, createdAt: at, updatedAt: at }],
      entries: [{ id: "claude", label: "Claude", command: "claude", installed: true, automationAllowed: true, models: [], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }],
      threads: [botThread],
      bots: [bot],
      schedules: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });

    const resetCalls: Array<{ path: string; body: unknown }> = [];
    const backup = wb.useWorkbench.getState();
    vi.spyOn(wb, "bootstrap").mockResolvedValue();
    vi.spyOn(wb, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(wb, "selectThread").mockResolvedValue(undefined as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        if (reqPath.endsWith("/reset")) {
          const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          resetCalls.push({ path: reqPath, body: parsedBody });
          return schema.parse({ ...bot, status: "idle", lastError: null, activeThreadId: null, previousThreadId: null });
        }
        if (reqPath.startsWith("/api/rooms")) return schema.parse({ rooms: [] });
        if (reqPath.startsWith("/api/workflows")) return schema.parse({ items: [] });
        return schema.parse({});
      },
      getSettings: vi.fn().mockResolvedValue({}),
    } as unknown as ReturnType<typeof wb.governanceClient>);

    wb.useWorkbench.setState({
      nodes: { "n-local": { config: { nodeId: "n-local", label: "本机", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
      selected: { nodeId: "n-local", threadId: "t-bot-1" },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    // [P2-3] BotShortcut 新开会话 calls POST /api/bots/:id/reset with clearPrevious: true
    await act(async () => root.render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() })));
    const newSessionBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "新开会话")!;
    expect(newSessionBtn).toBeTruthy();
    await act(async () => newSessionBtn.click());
    expect(resetCalls).toEqual([{ path: "/api/bots/b-reset-1/reset", body: { clearPrevious: true } }]);

    // [P1-1] App: openBotThreadInMain (mainOpenSeq) clears selectedRoom
    selectDiscussionRoom({ nodeId: "n-local", roomId: "some-room" });
    await act(async () => root.render(h(App)));
    expect(host.querySelector('[data-testid="discussion-room-view"]')).toBeTruthy();

    // [P1-R3-1] Cold-start/snapshot setting state.selected MUST NOT clobber persisted ROOMS_SELECTED_KEY
    await act(async () => {
      wb.useWorkbench.setState({ selected: undefined });
    });
    await act(async () => {
      wb.useWorkbench.setState({ selected: { nodeId: "n-local", threadId: "t-bot-1" } });
    });
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toContain("some-room");
    expect(host.querySelector('[data-testid="discussion-room-view"]')).toBeTruthy();

    // [P1-R3-1] Jumping back to the ALREADY-selected bot thread t-bot-1 via sidebar MUST exit DiscussionRoomView
    const botBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(bot.name));
    expect(botBtn).toBeTruthy();
    await act(async () => botBtn!.click());
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toBeNull();
    expect(host.querySelector('[data-testid="discussion-room-view"]')).toBeNull();

    // Re-enter room and verify openBotThreadInMain (mainOpenSeq) also clears selectedRoom
    await act(async () => {
      selectDiscussionRoom({ nodeId: "n-local", roomId: "some-room" });
    });
    expect(host.querySelector('[data-testid="discussion-room-view"]')).toBeTruthy();
    await act(async () => {
      await wb.openBotThreadInMain("n-local", "t-bot-1");
    });
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toBeNull();
    expect(host.querySelector('[data-testid="discussion-room-view"]')).toBeNull();
  });

  it("[P1-5] ignores late-arriving room A response after rapidly switching to room B", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const now = new Date().toISOString();
    const roomA: DiscussionRoom = {
      roomId: "room-a",
      title: "讨论组 A (旧)",
      mode: "blind",
      members: SAMPLE_MEMBERS.slice(0, 2),
      archived: false,
      trimmedCount: 0,
      messages: [
        {
          messageId: "ma-1",
          kind: "user",
          roundId: "ra-1",
          mode: "blind",
          content: "房间A专属旧问题",
          status: "ok",
          createdAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const roomB: DiscussionRoom = {
      roomId: "room-b",
      title: "讨论组 B (新)",
      mode: "blind",
      members: SAMPLE_MEMBERS.slice(0, 2),
      archived: false,
      trimmedCount: 0,
      messages: [
        {
          messageId: "mb-1",
          kind: "user",
          roundId: "rb-1",
          mode: "blind",
          content: "房间B专属新问题",
          status: "ok",
          createdAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    let resolveRoomA!: (val: unknown) => void;
    const backup = wb.useWorkbench.getState();
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }) => {
        if (reqPath === "/api/rooms/room-a") {
          return schema.parse(await new Promise((r) => { resolveRoomA = r; }));
        }
        if (reqPath === "/api/rooms/room-b") {
          return schema.parse(roomB);
        }
        throw new Error("unexpected path " + reqPath);
      },
    } as unknown as ReturnType<typeof wb.governanceClient>);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId: "room-a" })));
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId: "room-b" })));
    expect(host.textContent).toContain("讨论组 B (新)");
    expect(host.textContent).toContain("房间B专属新问题");

    await act(async () => {
      resolveRoomA(roomA);
      await Promise.resolve();
    });
    expect(host.textContent).toContain("讨论组 B (新)");
    expect(host.textContent).toContain("房间B专属新问题");
    expect(host.textContent).not.toContain("讨论组 A (旧)");
    expect(host.textContent).not.toContain("房间A专属旧问题");
  });
});

describe("Adversarial security & bounds", () => {
  it("[P0-3] blocks symlinks/hardlinks on room files and index.json", () => {
    const dir = makeTempDir("syn-rooms-link-sec-");
    const outsideDir = makeTempDir("syn-rooms-outside-");
    const store = new RoomStore(dir);
    const room = store.create({ title: "链接防护组", mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2) });
    const roomFile = path.join(dir, "modules", "rooms", `room-${room.roomId}.meta.json`);
    const indexFile = path.join(dir, "modules", "rooms", "index.json");
    const validRoomRaw = fs.readFileSync(roomFile, "utf8");
    const validIndexRaw = fs.readFileSync(indexFile, "utf8");

    const outsideRoom = path.join(outsideDir, "room-ext.json");
    fs.writeFileSync(outsideRoom, validRoomRaw, "utf8");
    fs.unlinkSync(roomFile);
    fs.symlinkSync(outsideRoom, roomFile);
    expect(() => store.get(room.roomId)).toThrow(/403|软链接/);
    expect(() => (store as unknown as { rebuildIndexFromDisk(): unknown }).rebuildIndexFromDisk()).toThrow(/403|软链接/);
    fs.unlinkSync(roomFile);

    fs.writeFileSync(roomFile, validRoomRaw, "utf8");
    const hardlinkCopy = path.join(outsideDir, "room-hard.json");
    fs.linkSync(roomFile, hardlinkCopy);
    expect(() => store.get(room.roomId)).toThrow(/403|硬链接/);
    expect(() => (store as unknown as { rebuildIndexFromDisk(): unknown }).rebuildIndexFromDisk()).toThrow(/403|硬链接/);
    fs.unlinkSync(hardlinkCopy);

    const outsideIndex = path.join(outsideDir, "idx-ext.json");
    fs.writeFileSync(outsideIndex, validIndexRaw, "utf8");
    fs.unlinkSync(indexFile);
    fs.symlinkSync(outsideIndex, indexFile);
    expect(() => store.list(true)).toThrow(/403|软链接/);
    fs.unlinkSync(indexFile);

    fs.writeFileSync(indexFile, validIndexRaw, "utf8");
    const hardIndex = path.join(outsideDir, "idx-hard.json");
    fs.linkSync(indexFile, hardIndex);
    expect(() => store.list(true)).toThrow(/403|硬链接/);
    fs.unlinkSync(hardIndex);
  });

  it("caps rooms at 200 without size truncation", () => {
    const dir = makeTempDir("syn-rooms-cap-");
    const store = new RoomStore(dir);
    for (let i = 0; i < 200; i++) store.create({ title: `批量组-${i}`, mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2) });
    expect(store.list(true)).toHaveLength(200);
    expect(() => store.create({ title: "超限第201组", mode: "blind", members: SAMPLE_MEMBERS.slice(0, 2) })).toThrow(/讨论组数量已达 200 个上限/);
  });
});

it("retries only failed seats in-place without leaking the other answer or later history", async () => {
  const dir = makeTempDir("syn-retry-");
  const store = new RoomStore(dir);
  const room = store.create({ title: "重试", mode: "blind", stewardEnabled: false, members: SAMPLE_MEMBERS });
  const calls: string[] = [];
  const prompts: string[] = [];
  const runner = new RoomRunner({
    dir, store, getEntry: () => undefined,
    subchannels: createMockRoomSubchannels(async (req) => {
      calls.push(req.member.memberId);
      prompts.push(req.prompt);
      return { ok: calls.length !== 2, text: "independent-output", latencyMs: 1 };
    }, { store }),
  });
  const first = await runner.runBlindRound(room.roomId, { prompt: "original", memberIds: ["m1", "m1", "m2"] });
  await runner.runMentionRound(room.roomId, { prompt: "later-question", targetMemberIds: ["m3"] });
  const retrying = runner.retryFailed(room.roomId, first.roundId);
  await expect(runner.retryFailed(room.roomId, first.roundId)).rejects.toMatchObject({ status: 409 });
  const retry = await retrying;
  expect(calls).toEqual(["m1", "m2", "m3", "m2"]);
  expect(prompts[3]).toBe(prompts[1]);
  expect(retry.newMessages.map((m) => m.status)).toEqual(["ok"]);
  await expect(runner.retryFailed(room.roomId, first.roundId)).rejects.toThrow("没有可重试");
});

it("rejects empty synthesis, ignores late cancelled output and gathers mention replies", async () => {
  const dir = makeTempDir("syn-cancel-");
  const store = new RoomStore(dir);
  const room = store.create({ title: "取消", mode: "blind", stewardEnabled: false, members: SAMPLE_MEMBERS });
  let judge = "";
  const runner = new RoomRunner({
    dir, store, getEntry: () => undefined,
    subchannels: createMockRoomSubchannels(async (req) => {
      if (req.kind === "blind_answer") await new Promise<void>((resolve) => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
      if (req.kind === "judge_summary") judge = req.prompt;
      return { ok: true, text: req.kind === "blind_answer" ? "late" : "mention-ok", latencyMs: 1 };
    }, { store }),
  });
  const first = await runner.runBlindRound(room.roomId, { prompt: "original", async: true });
  runner.cancelRound(room.roomId, first.roundId);
  await vi.waitFor(() => expect(runner.getRoundState(room.roomId).phase).toBe("settled"));
  expect(store.get(room.roomId).messages.some((m) => m.content === "late")).toBe(false);
  await expect(runner.runJudgeSynthesis(room.roomId, { roundId: first.roundId, judgeMemberId: "m1" })).rejects.toThrow("有效回答");
  const second = await runner.runMentionRound(room.roomId, { prompt: "followup", targetMemberIds: ["m2"] });
  await runner.runJudgeSynthesis(room.roomId, { roundId: second.roundId, judgeMemberId: "m1" });
  expect(judge).toContain("mention-ok");
});

it("enforces AI Steward default-off, manual-only triggers, partial update preservation, 409 gate when off, and historical summary approval", async () => {
  const dir = makeTempDir("syn-rooms-steward-contract-");
  const store = new RoomStore(dir);
  const created = store.create({
    title: "大管家新契约验证群",
    mode: "blind",
    members: SAMPLE_MEMBERS.slice(0, 2),
  });
  // 1. Create defaults to stewardEnabled: false
  expect(created.stewardEnabled).toBe(false);

  const stewardCalls: Array<{ prompt: string; kind: string }> = [];
  const memberCalls: string[] = [];
  let failRound = false;
  let failSteward = false;
  const runner = new RoomRunner({
    store,
    dir,
    getEntry: () => undefined,
    subchannels: createMockRoomSubchannels(async (req) => {
      if (req.kind === "steward_summary") {
        stewardCalls.push({ prompt: req.prompt, kind: req.kind });
        if (failSteward) return { ok: false, text: "", error: "steward upstream failed", latencyMs: 8 };
        return {
          ok: true,
          text: "## 共识\n- 采纳统一方案\n## 分歧（保留少数派）\n- 暂无\n## 待拍板\n- 确认发布窗口\n## 仅建议\n- 补压测",
          latencyMs: 12,
        };
      }
      memberCalls.push(req.member.memberId);
      if (failRound) return { ok: false, text: "", error: "simulated timeout", latencyMs: 5 };
      return { ok: true, text: `${req.member.label} 意见`, latencyMs: 10 };
    }, { store }),
  });

  // 2. When steward is OFF: blind + mention do 0 steward calls; summarizeRound returns 409
  const rOffBlind = await runner.runBlindRound(created.roomId, { prompt: "关开关盲评" });
  expect(stewardCalls).toHaveLength(0);
  await runner.runMentionRound(created.roomId, { prompt: "@架构师 关开关追问" });
  expect(stewardCalls).toHaveLength(0);
  await expect(runner.summarizeRound(created.roomId, { roundId: rOffBlind.roundId })).rejects.toMatchObject({ status: 409 });

  // 3. Enable steward & verify partial store.update (title/stewardMemberId/evalMode/members) NEVER resets stewardEnabled
  const enabled = store.update(created.roomId, { stewardEnabled: true });
  expect(enabled.stewardEnabled).toBe(true);
  const afterPartialUpdates = store.update(created.roomId, {
    title: "大管家新契约验证群 v2",
    stewardMemberId: "m2",
    evalMode: true,
  });
  expect(afterPartialUpdates.stewardEnabled).toBe(true);
  expect(afterPartialUpdates.stewardMemberId).toBe("m2");
  expect(store.update(created.roomId, { evalMode: false }).stewardEnabled).toBe(true);

  // 4. When steward is ON: normal blind round & normal mention without includeSteward STILL make 0 steward calls
  const rOnBlind = await runner.runBlindRound(created.roomId, { prompt: "开开关普通盲评" });
  expect(stewardCalls).toHaveLength(0);
  await runner.runMentionRound(created.roomId, { prompt: "@架构师 普通追问不喊大管家" });
  expect(stewardCalls).toHaveLength(0);

  // Add a failed blind round after rOnBlind to confirm omitted roundId falls back to latest valid summarizable round
  failRound = true;
  await runner.runBlindRound(created.roomId, { prompt: "全失败轮次" });
  failRound = false;
  expect(stewardCalls).toHaveLength(0);

  // 5. Explicit summarizeRound without roundId auto-picks latest valid round & forwards extra prompt
  const manualSum = await runner.summarizeRound(created.roomId, { prompt: "请收口并给出发布清单" });
  expect(stewardCalls).toHaveLength(1);
  expect(stewardCalls[0].prompt).toContain("请收口并给出发布清单");
  const stewardMsg = manualSum.newMessages.find((m) => m.kind === "steward_summary")!;
  expect(stewardMsg).toBeTruthy();
  expect(stewardMsg.roundId).not.toBe(rOffBlind.roundId);
  expect(rOnBlind.roundId).toBeTruthy();

  // 6. Mention with @member + includeSteward: true strips __steward__ from normal memberIds, runs member then steward
  memberCalls.length = 0;
  const comboMention = await runner.runMentionRound(created.roomId, {
    prompt: "@架构师 @AI大管家 一起核对",
    memberIds: ["m1", "__steward__"],
    includeSteward: true,
  });
  expect(memberCalls).toEqual(["m1"]);
  expect(stewardCalls).toHaveLength(2);
  expect(comboMention.room.messages.some((m) => m.roundId === comboMention.roundId && m.kind === "steward_summary")).toBe(true);

  // 6b. B3: re-summarizing a round with an existing successful steward_summary fails -> throws 502 while preserving prior ok summary & summaryHash
  const origSummaryHash = stewardMsg.summaryHash ?? computeRoomSummaryHash(stewardMsg);
  const origSummaryContent = stewardMsg.content;
  failSteward = true;
  await expect(
    runner.summarizeRound(created.roomId, { roundId: stewardMsg.roundId, prompt: "失败的二次总结" }),
  ).rejects.toMatchObject({ status: 502 });
  failSteward = false;
  const preservedSteward = store.get(created.roomId).messages.find((m) => m.messageId === stewardMsg.messageId)!;
  expect(preservedSteward.status).toBe("ok");
  expect(preservedSteward.content).toBe(origSummaryContent);
  expect(preservedSteward.summaryHash).toBe(origSummaryHash);

  // 7. Turn steward back OFF: summarizeRound returns 409 again, but historical steward_summary stays readable & approvable
  store.update(created.roomId, { stewardEnabled: false });
  await expect(runner.summarizeRound(created.roomId, { roundId: comboMention.roundId })).rejects.toMatchObject({ status: 409 });
  const reloaded = store.get(created.roomId);
  const histSteward = reloaded.messages.find((m) => m.messageId === stewardMsg.messageId)!;
  expect(histSteward.content).toContain("采纳统一方案");
  const approved = await runner.approveConclusion(created.roomId, {
    roundId: histSteward.roundId,
    summaryMessageId: histSteward.messageId,
    summaryHash: origSummaryHash,
    approveAll: true,
  });
  expect(approved.approvedItems).toContain("采纳统一方案");
  expect(store.get(created.roomId).messages.some((m) => m.kind === "conclusion_approved" && m.roundId === histSteward.roundId)).toBe(true);
});
