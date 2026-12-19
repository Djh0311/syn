import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { appendAssistantText, appendPromotedAssistantImage, emitTurnOutput } from "../src/kernel/agent/replayProjector";
import type { EngineHost, Turn } from "../src/kernel/agent/types";
import { fixture } from "./kernelFixture";
import { EventBus } from "../src/kernel/eventBus";

function stream(status: "running" | "waiting_approval" = "running") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-recover-"));
  const db = new IndexDb(root);
  const store = new TranscriptStore(root);
  const p = db.createProject("machine", "project", root);
  const { threadId } = db.createThread(p.projectId, "agy", "断点");
  db.update(threadId, { status });
  const base = { createdAt: new Date().toISOString(), threadId };
  const turn = {
    assistant: { type: "assistant", itemId: "a", text: "", ...base },
    thought: { type: "thought", itemId: "t", text: "", ...base },
    assistantBlocks: [],
  } as unknown as Turn;
  onTestFinished(() => {
    clearTimeout(turn.visibleIdleTimer);
    store.closeStreams();
    db.sql.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  store.append({ ...base, type: "user", itemId: "u", text: "测试" });
  const host = { store, bus: new EventBus(() => {}) } as EngineHost;
  const dir = path.join(root, "threads");
  const parts = () => fs.readdirSync(dir).filter(f => f.endsWith(".part")).map(f => path.join(dir, f));
  function restart() {
    store.closeStreams();
    const next = new TranscriptStore(root);
    db.recoverInterruptedThreads(next);
    return next.read(threadId);
  }
  return { store, threadId, turn, host, restart, parts, dir };
}

test("异常重启保留已经显示的回复、可见思考和图文顺序，只恢复一次", () => {
  const { host, turn, restart, store, threadId, parts } = stream();
  emitTurnOutput(host, turn, "thought", "准备中");
  emitTurnOutput(host, turn, "assistant", "开头\n");
  const attachment = { relPath: ".syn/attachments/image.png", mimeType: "image/png", sizeBytes: 10 };
  appendPromotedAssistantImage(host, turn, attachment, true);
  emitTurnOutput(host, turn, "assistant", "已保存 10 条。");
  expect(store.read(threadId).map(i => i.type)).toEqual(["user"]);
  const rows = restart();
  expect(rows.map(i => i.type)).toEqual(["user", "thought", "assistant", "system_error"]);
  expect(rows[1]).toEqual(turn.thought);
  expect(rows[2]).toEqual({ ...turn.assistant, status: "error" });
  expect(restart()).toEqual(rows);
  expect(parts()).toEqual([]);
});

test("等待决定也能恢复，未写完整的最后一个片段不抹掉前面的内容", () => {
  const { host, turn, restart, parts } = stream("waiting_approval");
  emitTurnOutput(host, turn, "assistant", "前半");
  emitTurnOutput(host, turn, "assistant", "句 data:image/png;base64,abc123=");
  expect(parts()).toHaveLength(1);
  expect(fs.readFileSync(parts()[0]!, "utf8")).not.toContain("abc123");
  fs.appendFileSync(parts()[0]!, '"断开');
  expect(restart()[1]).toMatchObject({ text: "前半句 [image omitted]", status: "error" });
});

test("正常完成、工具分段及落盘后才崩溃均以完整记录为准", () => {
  const { host, turn, store, restart, parts } = stream();
  emitTurnOutput(host, turn, "assistant", "简");
  const [file] = parts();
  expect(file).toBeTruthy();
  const stale = fs.readFileSync(file!);
  store.append({ ...turn.assistant, text: "完整", status: "completed" });
  expect(parts()).toEqual([]);
  fs.writeFileSync(file!, stale);
  const rows = restart();
  expect(rows.map(i => i.type)).toEqual(["user", "assistant", "system_error"]);
  expect(rows[1]).toMatchObject({ text: "完整", status: "completed" });
  expect(parts()).toEqual([]);
});

test("回放与内部指令不产生临时记录，删除会话清掉未完成的片段", () => {
  const { host, turn, parts, store, threadId } = stream();
  appendAssistantText(host, turn, "回放", false);
  appendAssistantText(host, { ...turn, internal: { text: "" } } as Turn, "内部指令", true);
  expect(parts()).toEqual([]);
  emitTurnOutput(host, turn, "assistant", "本次");
  expect(parts()).toHaveLength(1);
  store.remove(threadId);
  expect(parts()).toEqual([]);
});

test("取消进行中的分段回复，下一条还没输出就重开也不复活旧片段", async () => {
  const f = await fixture();
  const { threadId: id } = await f.thread();
  const pending = () => fs.readdirSync(path.join(f.dataDir, "threads")).filter(name => name.endsWith(".part"));
  await f.message(id, "segments");
  await expect.poll(() => pending().length).toBe(1);
  await f.client.cancelThread(id);
  const before = await f.done(id);
  expect(before.items.filter(i => i.type === "assistant").map(i => i.text)).toEqual(["说明", "最终回复"]);
  expect(pending()).toEqual([]);
  await f.client.updateThread(id, { permissionMode: "ask" });
  await f.message(id, "permission");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
  await f.restart();
  const after = await f.client.getThreadDetail(id);
  expect(after.items.filter(i => i.type === "assistant").map(i => i.text)).toEqual(["说明", "最终回复"]);
  expect(after.items.filter(i => i.type === "user").map(i => i.text)).toEqual(["segments", "permission"]);
  expect(pending()).toEqual([]);
  expect(f.calls().filter(c => c.method === "session/prompt")).toHaveLength(2);
});

test("临时文件写不进去也不拦实时回复，最终的完整记录仍必须写入", () => {
  const { host, turn, store, threadId, parts, dir } = stream();
  const blocked = path.join(dir, `${threadId}.jsonl.assistant.part`);
  fs.mkdirSync(blocked);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const emit = vi.spyOn(host.bus, "emit");
  onTestFinished(() => { emit.mockRestore(); warn.mockRestore(); });
  emitTurnOutput(host, turn, "assistant", "原文");
  emitTurnOutput(host, turn, "assistant", "后半");
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "assistant-delta", delta: "后半" }));
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toContain("原文");
  fs.rmdirSync(blocked);
  store.append({ ...turn.assistant, status: "completed" });
  expect(store.read(threadId).at(-1)).toMatchObject({ text: "原文后半", status: "completed" });
  expect(parts()).toEqual([]);
});

test("坏头、其他会话的头都不复用，成功恢复后不残留片段", () => {
  const { host, turn, restart, parts } = stream();
  emitTurnOutput(host, turn, "thought", "待处理");
  emitTurnOutput(host, turn, "assistant", "第一段");
  const [a, b] = parts();
  fs.writeFileSync(a!, '破损\n"不要串入"\n');
  const row = fs.readFileSync(b!, "utf8").replace(turn.assistant.threadId, "other");
  fs.writeFileSync(b!, row);
  expect(restart().map(t => t.type)).toEqual(["user", "system_error"]);
  expect(parts()).toEqual([]);
});

test("密集输出每个进行中的片段只开一次文件，结束或删除后立即释放", () => {
  const { host, turn, store, threadId } = stream();
  const open = vi.spyOn(fs, "openSync"), close = vi.spyOn(fs, "closeSync");
  onTestFinished(() => { open.mockRestore(); close.mockRestore(); });
  for (let n = 0; n < 250; n++) emitTurnOutput(host, turn, "assistant", "工时");
  const records = open.mock.calls.map(([file], i) => [file, open.mock.results[i]?.value] as const)
    .filter(([file]) => String(file).endsWith(".assistant.part"));
  expect(records).toHaveLength(1);
  const fd = records[0]![1];
  expect(close).not.toHaveBeenCalledWith(fd);
  store.append({ ...turn.assistant, status: "completed" });
  expect(close).toHaveBeenCalledWith(fd);
  expect(store.read(threadId).at(-1)).toMatchObject({ text: "工时".repeat(250) });
});
