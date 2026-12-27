import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Entry } from "../src/kernel/acpEntries";
import { managedMcpSecrets } from "../src/kernel/claudeAdapter";
import { fixture } from "./kernelFixture";

function makeMcpInspectAgent(dumpFile: string): Entry {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v026-s2-agent-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, "agent");
  const script = [
    'const readline = require("node:readline");',
    'const fs = require("node:fs");',
    `const dumpFile = ${JSON.stringify(dumpFile)};`,
    'const send = (m) => console.log(JSON.stringify(m));',
    'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, mcpCapabilities: { http: true, sse: true } } } });',
    '  }',
    '  if (msg.method === "session/new") {',
    '    fs.writeFileSync(dumpFile, JSON.stringify({ envThreadId: process.env.SYN_V2_THREAD_ID, envProjectId: process.env.SYN_V2_PROJECT_ID, mcpServers: msg.params.mcpServers }));',
    '    return send({ id: msg.id, result: { sessionId: "sid-s2" } });',
    '  }',
    '  if (msg.method === "session/prompt") {',
    '    const reply = "ECHO_TID=" + process.env.SYN_V2_THREAD_ID + " ECHO_PID=" + process.env.SYN_V2_PROJECT_ID;',
    '    send({ method: "session/update", params: { sessionId: "sid-s2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });',
    '    return send({ id: msg.id, result: { stopReason: "end_turn" } });',
    '  }',
    '});',
  ].join("\n");
  fs.writeFileSync(command, "#!" + process.execPath + "\n" + script, { mode: 0o700 });
  return {
    id: "mock",
    label: "mock-mcp",
    command,
    installed: true,
    models: [],
    transport: "acp",
    capabilities: { nativeCompact: false, cancel: true, mcp: true, loadSession: false },
  };
}

describe("v026 Stage 2 Subagent backend (S1-S3, S5-S7, MF-1..MF-6)", () => {
  test("S1/S3/S5/S6/MF-1: parentThreadId metadata only (8 tables), cycle/invalid guards, undo fidelity & dead-parent undo block, promote & parent delete orphan recovery", async () => {
    const f = await fixture();
    const c = f.client;
    const p1 = await c.createProject({ name: "proj-a", cwd: f.root });
    const p2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "v026-s2-p2-"));
    onTestFinished(() => fs.rmSync(p2Dir, { recursive: true, force: true }));
    const p2 = await c.createProject({ name: "proj-b", cwd: p2Dir });

    const parent = await c.createThread({ projectId: p1.projectId, entryId: "mock", title: "主管对话" });
    const childA = await c.createThread({
      projectId: p1.projectId,
      entryId: "mock",
      title: "子代理 A",
      parentThreadId: parent.threadId,
    });
    expect(childA.parentThreadId).toBe(parent.threadId);

    // S1: SQLite strictly remains 8 tables, and parentThreadId lives in preferences.json sidecar.
    const sql = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"), { readOnly: true });
    try {
      expect(
        sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all(),
      ).toHaveLength(8);
    } finally {
      sql.close();
    }
    const metaFile = path.join(f.dataDir, "modules/conversations/preferences.json");
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).threads[childA.threadId].parentThreadId).toBe(parent.threadId);

    // S3: nonexistent parent rejected with HTTP 400
    await expect(
      c.createThread({ projectId: p1.projectId, entryId: "mock", title: "坏子代理", parentThreadId: "missing-parent-id" }),
    ).rejects.toThrow(/父对话不存在/);

    // S3: cross-project parent rejected with HTTP 400
    await expect(
      c.createThread({ projectId: p2.projectId, entryId: "mock", title: "跨项目子代理", parentThreadId: parent.threadId }),
    ).rejects.toThrow(/同一项目/);

    // S3: self-reference rejected
    await expect(c.updateThread(parent.threadId, { parentThreadId: parent.threadId })).rejects.toThrow(/自己的父对话/);

    // S3: 2-node cycle A -> B -> A rejected
    await expect(c.updateThread(parent.threadId, { parentThreadId: childA.threadId })).rejects.toThrow(/循环引用/);

    // S3: 3-node cycle parent -> childA -> childB -> parent rejected
    const childB = await c.createThread({
      projectId: p1.projectId,
      entryId: "mock",
      title: "子代理 B",
      parentThreadId: childA.threadId,
    });
    await expect(c.updateThread(parent.threadId, { parentThreadId: childB.threadId })).rejects.toThrow(/循环引用/);

    // Persist across restart
    await f.restart();
    const afterRestart = await f.client.getThreadDetail(childA.threadId);
    expect(afterRestart.thread.parentThreadId).toBe(parent.threadId);

    // MF-1: standalone PATCH { parentThreadId: null } records reversible custom undo & restores sidecar on undo
    const promotedB = await f.client.updateThread(childB.threadId, { parentThreadId: null });
    const promoteAuditId = f.client.lastReceipt!.auditId;
    expect(promotedB.parentThreadId).toBeNull();
    await f.client.undoAudit(promoteAuditId);
    expect((await f.client.getThreadDetail(childB.threadId)).thread.parentThreadId).toBe(childA.threadId);
    // Re-promote B to top-level for remaining assertions
    await f.client.updateThread(childB.threadId, { parentThreadId: null });
    expect((await f.client.getThreadDetail(childB.threadId)).thread.parentThreadId).toBeNull();

    // MF-1: Undo MUST reject restoring a parentThreadId whose parent was subsequently deleted
    const tempParent = await f.client.createThread({ projectId: p1.projectId, entryId: "mock", title: "临时父对话" });
    const tempChild = await f.client.createThread({
      projectId: p1.projectId,
      entryId: "mock",
      title: "临时子对话",
      parentThreadId: tempParent.threadId,
    });
    await f.client.updateThread(tempChild.threadId, { parentThreadId: null });
    const unbindAuditId = f.client.lastReceipt!.auditId;
    await f.client.deleteThread(tempParent.threadId);
    await expect(f.client.undoAudit(unbindAuditId)).rejects.toThrow(/父对话不存在/);
    expect((await f.client.getThreadDetail(tempChild.threadId)).thread.parentThreadId).toBeNull();

    // S6 & MF-2: deleting parent thread promotes childA, closes parent's PTY terminal, and removes transcript
    const parentTerm = await f.client.createTerminal({ projectId: p1.projectId, threadId: parent.threadId, cols: 80, rows: 24 });
    const parentTranscript = path.join(f.dataDir, "threads", `${parent.threadId}.jsonl`);
    fs.mkdirSync(path.dirname(parentTranscript), { recursive: true });
    fs.writeFileSync(parentTranscript, '{"stub":true}\n');
    const delRes = await f.client.deleteThread(parent.threadId);
    expect(delRes.ok).toBe(true);
    expect(delRes.promotedChildIds).toContain(childA.threadId);
    expect((await f.client.getThreadDetail(childA.threadId)).thread.parentThreadId).toBeNull();
    expect((await f.client.listTerminals()).some((t) => t.terminalId === parentTerm.terminalId)).toBe(false);
    expect(fs.existsSync(parentTranscript)).toBe(false);

    // S6: direct SQLite deletion of a parent also prunes dangling parentThreadId on restart
    const parent2 = await f.client.createThread({ projectId: p1.projectId, entryId: "mock", title: "主管2" });
    const childC = await f.client.createThread({
      projectId: p1.projectId,
      entryId: "mock",
      title: "子代理 C",
      parentThreadId: parent2.threadId,
    });
    expect(childC.parentThreadId).toBe(parent2.threadId);
    await f.restart(() => {
      const rw = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
      try {
        rw.prepare("DELETE FROM threads WHERE thread_id=?").run(parent2.threadId);
      } finally {
        rw.close();
      }
    });
    expect((await f.client.getThreadDetail(childC.threadId)).thread.parentThreadId).toBeNull();
  });

  test("S7 & MF-2 (G7): Bot/system isolation on parent links & delete, and non-desktop DELETE /api/threads/:id requires destructive_delete gavel", async () => {
    const f = await fixture();
    const c = f.client;
    const p = await c.createProject({ name: "proj-bot", cwd: f.root });
    const normal = await c.createThread({ projectId: p.projectId, entryId: "mock", title: "普通主对话" });

    // Bot thread as child of normal thread -> rejected
    await expect(
      c.createThread({
        projectId: p.projectId,
        entryId: "mock",
        title: "Bot 伪装子代理",
        originKind: "bot",
        botId: "bot-demo",
        parentThreadId: normal.threadId,
      }),
    ).rejects.toThrow(/机器人会话与子代理相互隔离/);

    // Normal non-bot subagent under a bot thread -> allowed (decoupled in v0.3.4)
    const botThread = await c.createThread({
      projectId: p.projectId,
      entryId: "mock",
      title: "机器人对话",
      originKind: "bot",
      botId: "bot-demo",
    });
    const botSub = await c.createThread({
      projectId: p.projectId,
      entryId: "mock",
      title: "挂载到 Bot",
      parentThreadId: botThread.threadId,
    });
    expect(botSub.parentThreadId).toBe(botThread.threadId);
    await expect(c.updateThread(normal.threadId, { parentThreadId: botThread.threadId })).resolves.toMatchObject({
      parentThreadId: botThread.threadId,
    });
    await c.updateThread(normal.threadId, { parentThreadId: null });
    await c.deleteThread(botSub.threadId);

    // [旧预期：F-092 允许直接删除空闲 bot 线程返回 { ok: true } → 新预期：助手会话禁止删除，deleteThread(botThread.threadId) 返 409 "项目助手及助手会话不支持删除" → 依据：W4-A 老板 13:52 拍板]
    await expect(c.deleteThread(botThread.threadId)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("项目助手及助手会话不支持删除"),
    });

    // MF-2 / G7: Non-desktop caller (mcp/cli) calling DELETE /api/threads/:id MUST be blocked by 428 destructive_delete gavel
    const issued = await c.issueToken({ label: "mcp-agent", caller: "mcp" });
    const res = await fetch(`${f.url}/api/threads/${encodeURIComponent(normal.threadId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${issued.token}` },
    });
    expect(res.status).toBe(428);
    const body = (await res.json()) as { ticket?: { category?: string } };
    expect(body.ticket?.category).toBe("destructive_delete");
  });

  test("S2/MF-4/MF-6: child terminal & ACP/MCP receive child's SYN_V2_THREAD_ID, unowned terminal clears leaked SYN_V2_THREAD_ID, and IDs are never redacted as MCP secrets", async () => {
    const dumpFile = path.join(os.tmpdir(), `v026-s2-mcp-${randomUUID()}.json`);
    onTestFinished(() => fs.rmSync(dumpFile, { force: true }));
    const prevEnvTid = process.env.SYN_V2_THREAD_ID;
    process.env.SYN_V2_THREAD_ID = "leaked-host-thread-id";
    onTestFinished(() => {
      if (prevEnvTid === undefined) delete process.env.SYN_V2_THREAD_ID;
      else process.env.SYN_V2_THREAD_ID = prevEnvTid;
    });

    const f = await fixture({
      entries: [makeMcpInspectAgent(dumpFile)],
      mcpServers: [{ name: "syn", command: process.execPath, args: ["-e", "0"], env: [{ name: "SYN_V2_DATA_DIR", value: "/tmp/syn-test-dir" }] }],
    });
    const c = f.client;
    const p = await c.createProject({ name: "proj-env", cwd: f.root });
    const parent = await c.createThread({ projectId: p.projectId, entryId: "mock", title: "主管" });
    const child = await c.createThread({
      projectId: p.projectId,
      entryId: "mock",
      title: "子代理终端测试",
      parentThreadId: parent.threadId,
    });

    // 1. Terminal bound to child outputs child.threadId (never parent or leaked host env)
    const term = await c.createTerminal({ projectId: p.projectId, threadId: child.threadId, cols: 120, rows: 24 });
    await c.sendTerminalInput(term.terminalId, { data: 'echo "SYN_TID=$SYN_V2_THREAD_ID"\n' });
    let out = "";
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      out = (await c.readTerminalOutput(term.terminalId, 8192, true)).output;
      if (out.includes(`SYN_TID=${child.threadId}`)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(out).toContain(`SYN_TID=${child.threadId}`);
    expect(out).not.toContain(`SYN_TID=${parent.threadId}`);
    expect(out).not.toContain("leaked-host-thread-id");
    await c.deleteTerminal(term.terminalId);

    // MF-4: Unowned project terminal (no threadId) explicitly strips any leaked host SYN_V2_THREAD_ID
    const unowned = await c.createTerminal({ projectId: p.projectId, cols: 120, rows: 24 });
    await c.sendTerminalInput(unowned.terminalId, { data: 'echo "UNOWNED_TID=[$SYN_V2_THREAD_ID]"\n' });
    let unownedOut = "";
    const deadline2 = Date.now() + 8000;
    while (Date.now() < deadline2) {
      unownedOut = (await c.readTerminalOutput(unowned.terminalId, 8192, true)).output;
      if (unownedOut.includes("UNOWNED_TID=[]")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(unownedOut).toContain("UNOWNED_TID=[]");
    await c.deleteTerminal(unowned.terminalId);

    // 2. ACP agent process env + built-in syn MCP server env both receive child.threadId, AND MF-6: transcript keeps threadId/projectId verbatim (not [REDACTED])
    await c.sendMessage(child.threadId, { text: "ping", requestId: randomUUID(), creationSource: "user" });
    const waitRes = await c.waitThreads({ threadIds: [child.threadId], timeoutMs: 8000 });
    expect(waitRes.threads[0].status).toBe("idle");
    const dumped = JSON.parse(fs.readFileSync(dumpFile, "utf8")) as {
      envThreadId: string;
      envProjectId: string;
      mcpServers: { name: string; env?: { name: string; value: string }[] }[];
    };
    expect(dumped.envThreadId).toBe(child.threadId);
    expect(dumped.envProjectId).toBe(p.projectId);
    const synMcp = dumped.mcpServers.find((m) => m.name === "syn");
    expect(synMcp?.env).toContainEqual({ name: "SYN_V2_THREAD_ID", value: child.threadId });
    expect(synMcp?.env).toContainEqual({ name: "SYN_V2_PROJECT_ID", value: p.projectId });

    const detail = await c.getThreadDetail(child.threadId);
    const assistant = detail.items.find((i) => i.type === "assistant");
    expect(assistant?.type === "assistant" ? assistant.text : "").toContain(`ECHO_TID=${child.threadId}`);
    expect(assistant?.type === "assistant" ? assistant.text : "").toContain(`ECHO_PID=${p.projectId}`);
    expect(assistant?.type === "assistant" ? assistant.text : "").not.toContain("[REDACTED]");

    // MF-6: managedMcpSecrets explicitly excludes SYN_V2_* runtime identifiers while still extracting real secrets
    const extracted = managedMcpSecrets([
      {
        name: "syn",
        env: [
          { name: "SYN_V2_THREAD_ID", value: child.threadId },
          { name: "SYN_V2_PROJECT_ID", value: p.projectId },
          { name: "SYN_V2_DATA_DIR", value: "/home/user/.syn-v2" },
          { name: "API_TOKEN", value: "super-real-secret-token-1234" },
        ],
      },
    ]);
    expect(extracted).toContain("super-real-secret-token-1234");
    expect(extracted).not.toContain(child.threadId);
    expect(extracted).not.toContain(p.projectId);
    expect(extracted).not.toContain("/home/user/.syn-v2");
  });
});
