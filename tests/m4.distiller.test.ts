import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DailySummaryService,
  DistillationPipeline,
  LedgerStore,
  localDay,
  MarkdownStore,
  materialReceipt,
  resolveItemAuthor,
  segmentTranscript,
  type DistillModelRunner,
} from "../src/kernel/memory";
import { DISTILL_RECEIPT_MARKER } from "../src/kernel/memory/distillApply";
import { hashContent } from "../src/kernel/memory/markdownStore";
import { DistillResult, ProjectRecord, ThreadRecord, type TranscriptItem } from "../src/shared/protocol";

const time = "2026-11-20T07:00:00.000Z",
  day = new Date(time);
const project = ProjectRecord.parse({
  projectId: "p",
  machineId: "m",
  name: "甲",
  cwd: "/tmp",
  createdAt: time,
  updatedAt: time,
});
function thread(id: string, archived = true, lastActivityAt = time) {
  return ThreadRecord.parse({
    projectId: "p",
    entryId: "model",
    title: id,
    threadId: id,
    status: "idle",
    archived,
    createdAt: time,
    updatedAt: lastActivityAt,
    lastActivityAt,
  });
}
const msg = (
  id: string,
  type: "user" | "assistant",
  text: string,
  creationSource?: "schedule" | "user",
  threadId = "archive",
  createdAt = time,
): TranscriptItem => ({ type, text, itemId: id, createdAt, threadId, creationSource });
let root: string, store: MarkdownStore, ledger: LedgerStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m4-distill-"));
  store = new MarkdownStore(root, path.join(root, "kb"));
  ledger = new LedgerStore(store);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function pipeline(runPrompt: DistillModelRunner["runPrompt"]) {
  return new DistillationPipeline(store, ledger, { runPrompt });
}

it("uses actual creation provenance and retains whole overlapping turns", () => {
  for (const source of ["user", "schedule", "bot", "mcp", "cli", undefined] as const) {
    const author = resolveItemAuthor({
      type: "user",
      itemId: "i",
      threadId: "t",
      createdAt: time,
      text: "x",
      creationSource: source,
      createdBy: "owner",
    });
    expect(author.author).toBe(source === "user" ? "user" : source ? "automation" : "UNKNOWN");
    expect(author.verified).toBe(!!source);
  }
  const items = [msg("1", "user", "a"), msg("2", "assistant", "b"), msg("3", "user", "c"), msg("4", "user", "d")];
  const result = segmentTranscript(items, 1);
  expect(result.coverage.totalTurns).toBe(3);
  expect(result.segments.map((s) => s.map((i) => i.itemId))).toEqual([
    ["1", "2"],
    ["1", "2", "3"],
    ["3", "4"],
  ]);
});

it("retires 12k-char blind slicing and never generates pendingConfirmation or 想法台账.md", async () => {
  const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
    ok: true,
    entryId: "fresh",
    text: "{}",
  }));
  const p = pipeline(runPrompt);
  const result = await p.distillThread({
    thread: thread("archive"),
    project,
    items: [
      msg("intro", "user", "开始", "user"),
      msg("long", "assistant", "超长消息内容".repeat(3000)),
      msg("c", "user", "只做本地版", "user"),
    ],
    touchedFiles: [{ threadId: "archive", relPath: "docs/one.md", action: "write", updatedAt: time }],
    nowDate: day,
  });
  expect(result.coverageStatus).toBe("full");
  expect(result.schemaVersion).toBe(2);
  expect(result.items).toEqual([]);
  expect(runPrompt).not.toHaveBeenCalled();
  expect(store.getMemoryState().pendingDistillItems ?? []).toHaveLength(0);
  expect(store.readOptional("想法台账.md")).toBeNull();
  expect(fs.existsSync(path.join(root, "kb", "沉淀"))).toBe(false);
});

it("reports UNKNOWN for incomplete or empty transcripts without polluting KB tree", async () => {
  const p = pipeline(async () => ({ ok: true, entryId: "fresh", text: "{}" }));
  const emptyRes = await p.distillThread({
    thread: thread("archive"),
    project,
    items: [],
    touchedFiles: [],
    nowDate: day,
  });
  expect(emptyRes.coverageStatus).toBe("UNKNOWN");

  const incompleteRes = await p.distillThread({
    thread: thread("archive"),
    project,
    items: [msg("a", "user", "hi", "user")],
    touchedFiles: [],
    transcriptComplete: false,
    nowDate: day,
  });
  expect(incompleteRes.coverageStatus).toBe("UNKNOWN");
  expect(store.readOptional("想法台账.md")).toBeNull();
});

it("DailySummaryService produces deterministic v2 summary with 0 LLM calls and skips internal bots", async () => {
  const later = "2026-11-20T09:00:00.000Z";
  const archived = thread("archive"),
    active = thread("active", false, later);
  const readTranscript = vi.fn((id: string) =>
    id === "archive"
      ? [msg("a", "user", "确定增设入口", "user")]
      : [msg("b", "user", "之前的决定撤回", "user", "active", later)],
  );
  const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
    ok: true,
    entryId: "fresh",
    text: "should-not-run",
  }));
  const p = pipeline(runPrompt);
  const daily = new DailySummaryService(p);
  const state = await daily.runDailySummary({
    threads: [thread("yesterday", true, "2026-11-18T12:00:00Z"), active, { ...thread("internal"), botId: "archive-distiller" }, archived],
    projects: [project],
    nowDate: day,
    day: localDay(day),
    readTouchedFiles: () => [],
    readTranscript,
  });
  expect(readTranscript.mock.calls.flat()).toEqual(["archive", "active"]);
  expect(runPrompt).not.toHaveBeenCalled();
  expect(store.getDailyState()).toEqual(state);
  expect(state.coverageStatus).toBe("full");
  expect(store.readOptional("想法台账.md")).toBeNull();
});

it("reuses existing historical receipts on disk and detects filename collisions against local and legacy paths", async () => {
  const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({ ok: true, entryId: "fresh", text: "{}" }));
  const p = pipeline(runPrompt);
  const id = "abcdefgh-owner";
  const t = thread(id);
  const items = [msg("u", "user", "归档", "user", id)];
  const sourceHash = hashContent(JSON.stringify([t, project.name, items, [], true, null]));
  const relPath = "本机沉淀/2026-11-20-tabcdefgh.md";
  const savedResult = DistillResult.parse({
    threadId: id,
    relPath,
    coverageStatus: "full",
    coverage: { totalTurns: 1, segmentCount: 0, segments: [], failedSegments: [] },
    schemaVersion: 2,
    items: [],
    facts: {
      linkedItemTitle: null,
      linkedItemNumber: null,
      openItems: [],
      projectName: project.name,
      startedAt: time,
      lastActivityAt: time,
      endedAt: time,
      entryId: "model",
      modelId: null,
      touchedFiles: [],
      endedWithError: false,
      linkedItemId: null,
    },
  });
  store.saveLocalDistillDoc(
    "2026-11-20-tabcdefgh.md",
    `# 对话沉淀 ${id}\n\n## 摘要\n历史归档\n\n${DISTILL_RECEIPT_MARKER}${JSON.stringify({ ...savedResult, summary: "历史归档", sourceHash }, null, 2)}\n\`\`\`\n`,
  );

  const reused = await p.distillThread({
    thread: t,
    project,
    items,
    touchedFiles: [],
    nowDate: new Date(2026, 10, 20, 12),
  });
  expect(reused.relPath).toBe(relPath);
  expect(materialReceipt(store.readDoc(relPath).content)?.threadId).toBe(id);
  expect(runPrompt).not.toHaveBeenCalled();

  await expect(
    p.distillThread({
      thread: thread("abcdefgh-other"),
      project,
      items: [],
      touchedFiles: [],
      nowDate: new Date(2026, 10, 20, 12),
    }),
  ).rejects.toThrow("collision");
});
