import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LedgerStore, MarkdownStore, type ExtractedItem } from "../src/kernel/memory";
import { MorningService } from "../src/kernel/memory/morningReport";
import { MemoryState, OverviewPayload, WsEventPayload } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

let root: string, kb: string, store: MarkdownStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m4-memory-"));
  kb = path.join(root, "kb");
  store = new MarkdownStore(root, kb);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const info = { by: "automation", summary: "测试更新" };

it("reads the real shelf formats only from temporary copies and projects overview without creating 想法台账.md", () => {
  fs.writeFileSync(path.join(kb, "总览.md"), "## 在跑\n### 项目（甲）（最近动静 11-18）\n- 现在：开发\n- 下一步：测试\n- 等他定：时间；费用;无");
  fs.writeFileSync(path.join(kb, "最近动态.md"), "## 11-18\n- 一项");
  fs.writeFileSync(path.join(kb, "体检.md"), "## 没动的\n- 一项");
  fs.writeFileSync(path.join(kb, "项目卡-甲.md"), "# 私有项目细节\n禁止注入的哨兵");
  const ledger = new LedgerStore(store),
    first = OverviewPayload.parse(ledger.getOverviewPayload());
  expect(store.readOptional("想法台账.md")).toBeNull();
  expect(first.decisions.length).toBeGreaterThan(1);
  expect(first.decisions.map((i) => i.number)).toEqual(first.decisions.map((_, i) => i + 1));
  expect(first.decisions.every((i) => !/[；;]/.test(i.title))).toBe(true);
  expect(first.health.length && first.recentActivity.length).toBeGreaterThan(0);
  expect(ledger.syncFromOverviewMarkdown()).toEqual(first);
  expect(store.readOptional("想法台账.md")).toBeNull();
  const payload = MemoryState.parse(store.getMemoryState()).startupContext;
  expect(payload.promptBlock).not.toContain("禁止注入的哨兵");
  expect(payload.promptBlock).toContain("list_capability_catalog");
  expect(store.getThreadContextState("t")).toEqual({ threadId: "t", enabled: false, applied: false });
  store.setThreadContextEnabled("t", false);
  expect(store.markThreadContextApplied("t").applied).toBe(false);
  store.setThreadContextEnabled("t", true);
  expect(store.markThreadContextApplied("t").applied).toBe(true);
  expect(new MarkdownStore(root, kb).getThreadContextState("t").applied).toBe(true);
});

it("unlocks direct writes to 我是谁.md with normalized paths and history revert while protecting 体检.md", () => {
  const original = store.readDoc("我是谁.md").content;
  const first = store.writeDailyDoc("临时/.././我是谁.md", "新版", info);
  expect(first.status).toBe("applied");
  if (first.status !== "applied") throw Error("expected direct apply");
  expect(store.readDoc("我是谁.md").content).toBe("新版");
  const second = store.applyBatchChanges([{ relPath: "./我是谁.md", content: "批改版" }], info);
  expect(store.readDoc("我是谁.md").content).toBe("批改版");
  expect(() => store.writeDailyDoc("./体检.md", "绕过体检", info)).toThrow(expect.objectContaining({ status: 403 }));
  expect(() => store.applyBatchChanges([{ relPath: "体检.md", content: "绕过体检" }], info)).toThrow(
    expect.objectContaining({ status: 403 }),
  );
  store.revertChange(second.changeId);
  expect(store.readDoc("我是谁.md").content).toBe("新版");
  store.revertChange(first.change.changeId);
  expect(store.readDoc("我是谁.md").content).toBe(original);
});

it("records before images, restores created and modified pages together, and protects later edits", () => {
  store.writeDailyDoc("工具/A.md", "one\ntwo", info);
  const change = store.applyBatchChanges(
    [
      { relPath: "工具/A.md", content: "one\nthree" },
      { relPath: "B.md", content: "new" },
    ],
    info,
  );
  expect(store.getHistoryDetail(change.changeId).files[0].diffLines).toEqual([
    { type: "ctx", text: "one" },
    { type: "del", text: "two" },
    { type: "add", text: "three" },
  ]);
  store.writeDailyDoc("B.md", "later", info);
  expect(() => store.revertChange(change.changeId)).toThrow();
  expect(store.readDoc("工具/A.md").content).toContain("three");
  store.revertChange(store.listHistory()[0].changeId);
  const reverted = store.revertChange(change.changeId);
  expect(store.revertChange(change.changeId)).toEqual(reverted);
  expect(store.readOptional("B.md")).toBeNull();
  expect(store.readDoc("工具/A.md").content).toBe("one\ntwo");
});

it("hides metadata and ignores links; full-text search matches all words across lines", () => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(kb, "linked"), "dir");
  for (const key of [
    "../escape.md",
    "linked/x.md",
    "/tmp/x.md",
    ".syn-memory/private.md",
    "._A.md",
    "node_modules/a.md",
    "x.json",
    "C:\\x.md",
  ])
    expect(() => store.writeDailyDoc(key, "unsafe", info)).toThrow();
  fs.symlinkSync(path.join(kb, "我是谁.md"), path.join(kb, "alias.md"));
  expect(() => store.writeDailyDoc("alias.md", "overwrite", info)).toThrow();
  store.writeDailyDoc("工具/one.md", "# BETA\nAlpha", info);
  store.writeDailyDoc("教训.md", "# 规则\nBeta\nAlpha", info);
  expect(store.searchKb("beta alpha").map((i) => i.relPath)).toEqual(["工具/one.md", "教训.md"]);
  expect(
    store
      .listShelves()
      .flatMap((s) => s.docs)
      .map((d) => d.relPath)
      .sort(),
  ).toEqual(["工具/one.md", "我是谁.md", "教训.md"].sort());
});

function idea(title: string): ExtractedItem {
  return {
    projectName: "项目",
    title,
    decisionStatus: "user_confirmed",
    deliveryStatus: "verified_done",
    sources: [{ role: "assistant", threadId: "first", author: "ai", quote: title, coverageStatus: "full" }],
    authorEvidence: { verified: true, note: "AI" },
  };
}
describe("KB-native overview & deprecated ledger guards", () => {
  it("projects ideas from 我的想法.md, decisions from 总览.md, and key decisions from 项目卡-*.md", () => {
    fs.writeFileSync(
      path.join(kb, "我的想法.md"),
      "# 我的想法\n\n## 产品与做事判断\n- 主功能稳定排第一\n\n## 灵感与未立项点子\n- **加入全文搜索**：支持跨文档快速检索\n\n## AI 提过、待你挑拣的点子\n- **做个命令行别名**：提升执行效率\n",
    );
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      "## 在跑\n### 项目甲\n- 现在：开发中\n- 等他定：先做本地搜索还是远端搜索\n",
    );
    fs.writeFileSync(path.join(kb, "项目卡-项目甲.md"), "# 项目甲\n\n## 关键决定\n- 旧决定保留\n");

    const l = new LedgerStore(store);
    expect(() => l.upsertExtractedItem(idea("加入搜索"))).toThrow(expect.objectContaining({ status: 410 }));
    const initial = l.getOverviewPayload();
    expect(initial.pendingIdeas.map((i) => [i.title, i.originAuthor])).toEqual([
      ["加入全文搜索", "user"],
      ["做个命令行别名", "ai"],
    ]);
    expect(initial.decisions).toHaveLength(1);
    expect(initial.closedItems).toHaveLength(1);

    const morning = new MorningService(store, l);
    const pending = morning.report().pendingDecisions[0];
    morning.decide({ ...pending, decision: "先做本地搜索" });
    const after = l.getOverviewPayload();
    expect(after.decisions).toHaveLength(0);
    expect(after.closedItems.some((c) => c.detail.includes("先做本地搜索"))).toBe(true);
    expect(store.readOptional("想法台账.md")).toBeNull();
  });
});

it("validates websocket additions and sends encoded M4 client paths and validated bodies", async () => {
  const calls: string[] = [];
  const client = new RemoteKernelClient("http://localhost", {
    fetch: async (url, init) => {
      calls.push(String(url));
      return Response.json({ threadId: "a/b", applied: false, enabled: JSON.parse(String(init?.body)).enabled });
    },
  });
  expect((await client.setThreadContextEnabled("a/b", { enabled: false })).enabled).toBe(false);
  expect(calls[0]).toContain("/threads/a%2Fb/context");
  for (const type of ["memory-updated", "overview-updated"])
    expect(WsEventPayload.safeParse({ type, reason: "x", updatedAt: new Date().toISOString() }).success).toBe(true);
});

it("restores the pre-transaction state on reopen after an interrupted multi-page write", () => {
  store.writeDailyDoc("A.md", "before", info);
  const history = store.listHistory();
  fs.writeFileSync(
    path.join(kb, ".syn-memory/transaction.json"),
    JSON.stringify([
      { relPath: "A.md", content: "before" },
      { relPath: "B.md", content: null },
      { relPath: ".syn-memory/history.json", content: JSON.stringify(history) },
    ]),
  );
  fs.writeFileSync(path.join(kb, "A.md"), "partial edit");
  fs.writeFileSync(path.join(kb, "B.md"), "new");
  const reopened = new MarkdownStore(root, kb);
  expect(reopened.readDoc("A.md").content).toBe("before");
  expect(reopened.readOptional("B.md")).toBeNull();
  expect(reopened.listHistory()).toEqual(history);
  expect(fs.existsSync(path.join(kb, ".syn-memory/transaction.json"))).toBe(false);
});

it("retains more than 100 changes and protects private state from linked directories", () => {
  for (let i = 0; i < 101; i++) store.writeDailyDoc("A.md", String(i), info);
  expect(store.listHistory()).toHaveLength(101);
  fs.renameSync(path.join(kb, ".syn-memory"), path.join(root, "old-meta"));
  fs.symlinkSync(path.join(root, "old-meta"), path.join(kb, ".syn-memory"), "dir");
  expect(() => store.getThreadContextState("t")).toThrow();
  expect(() => store.writeDailyDoc("A.md", "lost", info)).toThrow();
  expect(store.readDoc("A.md").content).toBe("100");
});

it("rejects legacy ledger mutation methods with 410 and blocks direct writes to 想法台账.md", () => {
  const l = new LedgerStore(store);
  expect(() => l.decideItem("x", { decisionText: "定" })).toThrow(expect.objectContaining({ status: 410 }));
  expect(() => l.deferItem("x", { remindAt: "2099-12-01" })).toThrow(expect.objectContaining({ status: 410 }));
  expect(() => l.dismissItem("x", { reason: "已有入口" })).toThrow(expect.objectContaining({ status: 410 }));
  expect(() => l.adoptIdea("x")).toThrow(expect.objectContaining({ status: 410 }));
  expect(() => store.writeDoc("想法台账.md", "# 想法台账", info)).toThrow(expect.objectContaining({ status: 403 }));
  expect(store.readOptional("想法台账.md")).toBeNull();
});
