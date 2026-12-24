import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import type { Entry } from "../src/kernel/acpEntries";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/memory/projectAssistantFleet";
import { startKernel } from "../src/kernel/server";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import {
  DiscussionRoomSchema,
  ExportRoomConclusionResponseSchema,
  RoomRoundResponseSchema,
} from "../src/shared/contracts/rooms";
import { KernelSnapshot } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target =
      typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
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
        resolve(
          new Response(Buffer.concat(chunks).toString("utf8"), {
            status: res.statusCode ?? 500,
            headers: respHeaders,
          }),
        );
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

describe("Wave 1A unmocked E2E real seam (HTTP -> RoomRunner -> BotSubchannel -> AcpEngine -> real child ACP)", () => {
  it("runs persistent subchannels with full MCP + bypass command approval, Steward 0-auto-@, ledger tags, BotMemory writeback, 3-section canonical export, and 0 thread leakage", async () => {
    const dir = makeTempDir("syn-wave1a-seam-");
    const projectDir = makeTempDir("syn-wave1a-target-proj-");
    fs.mkdirSync(path.join(projectDir, "docs", "harness"), { recursive: true });

    const acpScript = path.join(dir, "real-seam-acp.mjs");
    fs.writeFileSync(
      acpScript,
      `
import { createInterface } from "node:readline";
let seq = 0;
const sessions = new Map();
const pendingPerms = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingPerms.has(msg.id)) {
    const resume = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resume(msg.result);
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1 } });
  }
  if (method === "session/new") {
    const sid = "sid-" + (++seq);
    const mcpCount = Array.isArray(params?.mcpServers) ? params.mcpServers.length : 0;
    sessions.set(sid, { turns: 0, mcpCount, memoryToken: null });
    return send({ id, result: { sessionId: sid } });
  }
  if (method === "session/set_model" || method === "session/set_config_option") {
    return send({ id, result: {} });
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    const state = sessions.get(sid) || { turns: 0, mcpCount: 0, memoryToken: null };
    state.turns += 1;
    const text = (params.prompt || []).map((p) => p.text || "").join("\\n");
    if (text.includes("SECRET-ANCHOR-991")) {
      state.memoryToken = "SECRET-ANCHOR-991";
    }
    const isSteward = text.includes("群管家") || text.includes("共识") && text.includes("待拍板") && text.includes("#1");
    if (isSteward) {
      const stewardBody = JSON.stringify({
        consensus: ["[#1 架构助手] 与 [#2 审计助手] 均确认启用增量 JSONL 存储"],
        divergences: ["[#2 审计助手] 保留少数派建议：压测 1000 条回放耗时"],
        pendingDecisions: ["确认是否开启空闲 2 小时群记忆提炼"],
        suggestions: ["后续补充导出索引说明"],
        suggestedFollowUps: [{ label: "追问 #2 压测细节", targetMemberIds: ["m2"], prompt: "@审计助手 给出压测阈值" }]
      });
      const out = "【管家汇总】尝试提及 @架构助手 @审计助手 不应触发自动追问\\n\`\`\`json\\n" + stewardBody + "\\n\`\`\`";
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    // Request a shell command permission to prove bypass mode auto-approves without blocking!
    const permReqId = "perm-" + sid + "-" + state.turns;
    pendingPerms.set(permReqId, (permRes) => {
      const chosen = permRes?.outcome?.optionId || "none";
      const reply = "sid=" + sid + "|turn=" + state.turns + "|mcp=" + state.mcpCount + "|perm=" + chosen + "|mem=" + (state.memoryToken || "none");
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ id, result: { stopReason: "end_turn" } });
    });
    send({
      id: permReqId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc-" + state.turns, title: "Run shell verification", kind: "execute", rawInput: { command: "echo ok" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" }
        ]
      }
    });
  }
});
`,
      "utf8",
    );

    const seamEntry: Entry = {
      id: "seam-acp",
      label: "Seam ACP",
      command: process.execPath,
      args: [acpScript],
      installed: true,
      automationAllowed: true,
      models: [{ modelId: "seam-v1", name: "Seam v1" }],
      capabilities: { mcp: true, loadSession: false, cancel: true, nativeCompact: false },
    };

    const gw = new GatewayService({
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine: { machineId: "seam-host", displayName: "SeamHost", hostname: "seam-host", osKind: "linux" },
      execFileImpl: async () => {
        throw new Error("No external gateway in seam test");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gw.modelCatalog = async () => null;

    const authToken = "wave1a-real-seam-token";
    const kernel = await startKernel({
      dataDir: dir,
      entries: [seamEntry],
      entriesFile: path.join(dir, "entries.json"),
      port: 0,
      disableAutoMagpie: true,
      gatewayService: gw,
      authToken,
    });
    onTestFinished(async () => {
      await kernel.dispose();
    });

    const client = new RemoteKernelClient(kernel.baseUrl, { token: authToken, fetch: nodeFetch });

    // Create target business project + two persistent Bots + one Project Supervisor Bot
    const targetProj = await client.createProject({ name: "SeamTargetApp", cwd: projectDir });
    const bot1 = await client.createBot({ name: "架构助手", entryId: "seam-acp", mode: "persistent" });
    const bot2 = await client.createBot({ name: "审计助手", entryId: "seam-acp", mode: "persistent" });
    const supervisorBot = await client.createBot({
      name: "项目主管助手",
      entryId: "seam-acp",
      mode: "persistent",
      projectId: targetProj.projectId,
      recipeContent: `${PROJECT_ASSISTANT_RECIPE_MARKER}\n负责 SeamTargetApp 项目的讨论组结论执行。`,
    });

    const room = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "底座真接缝验收群",
        mode: "blind",
        stewardEnabled: true,
        targetProjectId: targetProj.projectId,
        members: [
          { memberId: "m1", label: "架构助手", entryId: "seam-acp", modelId: "seam-v1", botId: bot1.botId },
          { memberId: "m2", label: "审计助手", entryId: "seam-acp", modelId: "seam-v1", botId: bot2.botId },
        ],
      }),
    });

    // Round 1: Blind round with tool permission request + Steward auto-summary
    const r1 = await client.request(`/api/rooms/${room.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ prompt: "请核验方案并记住暗号 SECRET-ANCHOR-991" }),
    });

    const r1Answers = r1.room.messages.filter((m) => m.roundId === r1.roundId && m.kind === "blind_answer");
    expect(r1Answers).toHaveLength(2);
    for (const ans of r1Answers) {
      expect(ans.status).toBe("ok");
      // mcp>=1 proves default syn MCP was injected (unlike deleted roomMemberExec mcpServers: [])
      expect(ans.content).toMatch(/\|mcp=[1-9]\d*\|/);
      // 旧预期：讨论组子通道硬写 bypass 自动批准 execute（perm=allow_once）
      // 新预期：按 B-P0-5 拍板，讨论组子通道不再强写 bypass，非只读 execute 权限请求不再自动批准（perm=none）
      // 依据：Wave 1 B-P0-5
      expect(ans.content).toContain("|perm=none|");
      expect(ans.content).toContain("|turn=1|");
      expect(ans.ledger?.roundId).toBe(r1.roundId);
      expect(ans.ledger?.machine).toBeTruthy();
      expect(ans.ledger?.retryRelation).toBe("initial");
    }

    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r1.room.messages.filter((m) => m.kind === "steward_summary")).toHaveLength(0);
    const s1 = await client.request(`/api/rooms/${room.roomId}/summarize`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ roundId: r1.roundId }),
    });
    // Steward ran once, structured summary parsed, AND "@架构助手 @审计助手" inside Steward did NOT auto-trigger extra turns!
    const stewards = s1.room.messages.filter((m) => m.kind === "steward_summary");
    expect(stewards).toHaveLength(1);
    expect(stewards[0]?.steward?.consensus.length).toBeGreaterThan(0);
    expect(s1.room.messages.filter((m) => m.kind === "mention_reply")).toHaveLength(0);

    // Unapproved round MUST NOT write anything to personal Bot memory (prevent blind collusion!)
    const bot1MemPath = path.join(dir, "bots", "memory", bot1.botId, "memory.md");
    expect(fs.existsSync(bot1MemPath)).toBe(false);

    // Round 2: Follow-up @mention reuses the EXACT SAME persistent sub-channel session (turn=2 & remembers SECRET-ANCHOR-991)!
    const r2 = await client.request(`/api/rooms/${room.roomId}/mention`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ prompt: "@架构助手 请复述上一轮暗号", targetMemberIds: ["m1"] }),
    });
    const r2Reply = r2.newMessages.find((m) => m.kind === "mention_reply" && m.memberId === "m1");
    expect(r2Reply?.status).toBe("ok");
    expect(r2Reply?.content).toContain("|turn=2|");
    expect(r2Reply?.content).toContain("|mem=SECRET-ANCHOR-991");

    // Verify TurnUsageRecord on disk has room ledger attribution tags
    // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir).rows → 依据：波次 2 包 2B 物理删旧]
    const usageRecords = readRequestLedger(dir).rows.filter((u) => u.roomId === room.roomId);
    expect(usageRecords.length).toBeGreaterThanOrEqual(3);
    expect(usageRecords.some((u) => u.roundId === r1.roundId && u.memberId === "m1" && u.retryRelation === "initial")).toBe(
      true,
    );

    // Verify ZERO leakage into Snapshot, /api/threads, and /api/inbox
    const snap = await client.request("/api/snapshot", KernelSnapshot);
    expect(snap.threads.some((t) => t.originKind === "room")).toBe(false);
    expect(snap.bots.find((b) => b.botId === bot1.botId)?.activeThreadId).toBeNull();
    const publicThreads = await client.request("/api/threads", z.array(z.object({ originKind: z.string().optional() })));
    expect(publicThreads.some((t) => t.originKind === "room")).toBe(false);
    // P0-01: direct GET /api/threads/:roomSubchannelThreadId returns 404 over real HTTP
    const metaJson = JSON.parse(
      fs.readFileSync(path.join(dir, "modules", "rooms", `room-${room.roomId}.meta.json`), "utf8"),
    ) as { subchannels?: Record<string, { activeThreadId?: string }> };
    const m1SubThreadId = metaJson.subchannels?.m1?.activeThreadId;
    expect(m1SubThreadId).toBeTruthy();
    await expect(client.request(`/api/threads/${m1SubThreadId}`, z.unknown())).rejects.toMatchObject({ status: 404 });
    const inbox = await client.request("/api/inbox", z.object({ items: z.array(z.object({ id: z.string() })) }));
    expect(inbox.items.some((i) => i.id.includes(room.roomId))).toBe(false);

    // Export Conclusion: 1) save_followup -> 2) dispatch_supervisor referencing the EXACT SAME canonical file
    const sections = {
      approved: ["采用增量 JSONL 存储并彻底删除 roomMemberExec.ts"],
      pending: ["压测 1000 条讨论回放耗时"],
      suggestions: ["补充导出索引说明"],
    };
    const saved = await client.request(`/api/rooms/${room.roomId}/export-conclusion`, ExportRoomConclusionResponseSchema, {
      method: "POST",
      body: JSON.stringify({
        targetProjectId: targetProj.projectId,
        roundId: r1.roundId,
        mode: "save_followup",
        sections,
      }),
    });
    const absExportFile = path.join(projectDir, saved.exportReceipt.fileRelPath);
    expect(fs.existsSync(absExportFile)).toBe(true);
    const mdText = fs.readFileSync(absExportFile, "utf8");
    expect(mdText).toContain(`syn://rooms/${room.roomId}?round=${r1.roundId}`);
    expect(mdText).toContain("## 已拍板");
    expect(mdText).toContain("## 待拍板");
    expect(mdText).toContain("## 仅建议");

    // Unapproved save_followup MUST NOT write anything to personal Bot memory!
    expect(fs.existsSync(bot1MemPath)).toBe(false);

    // Explicit boss approval over real HTTP POST /api/rooms/:id/approve writes <= 1.5KB block to BotMemoryStore!
    const approved = await client.request(
      `/api/rooms/${room.roomId}/approve`,
      z.object({ ok: z.literal(true), approvedItems: z.array(z.string()) }),
      {
        method: "POST",
        body: JSON.stringify({
          roundId: r1.roundId,
          summaryMessageId: stewards[0]!.messageId,
          ...(stewards[0]!.summaryHash ? { summaryHash: stewards[0]!.summaryHash } : {}),
          approveAll: true,
        }),
      },
    );
    expect(approved.approvedItems.length).toBeGreaterThan(0);

    expect(fs.existsSync(bot1MemPath)).toBe(true);
    const bot1Mem = fs.readFileSync(bot1MemPath, "utf8");
    expect(bot1Mem).toContain(`auto:room-conclusion:${room.roomId}:${r1.roundId}`);
    expect(Buffer.byteLength(bot1Mem, "utf8")).toBeLessThanOrEqual(1536);

    // Dispatch to project supervisor Bot -> reuses exact same fileRelPath & starts supervisor Bot primary chat
    const dispatched = await client.request(
      `/api/rooms/${room.roomId}/export-conclusion`,
      ExportRoomConclusionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          targetProjectId: targetProj.projectId,
          roundId: r1.roundId,
          mode: "dispatch_supervisor",
          sections,
        }),
      },
    );
    expect(dispatched.exportReceipt.fileRelPath).toBe(saved.exportReceipt.fileRelPath);
    expect(dispatched.exportReceipt.dispatchedBotId).toBe(supervisorBot.botId);
    expect(dispatched.exportReceipt.dispatchedThreadId).toBeTruthy();
  });
});
