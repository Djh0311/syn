import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CancelThreadRequest,
  KernelSnapshot,
  type ThreadRecord,
  type TranscriptItem,
  type WsEventPayload,
} from "../src/shared/protocol";
import type { BrowserSpace } from "../src/shared/contracts/browser";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { readTranscriptTailFastAsync } from "../src/kernel/transcriptTailReader";
import { projectRetryLineage, safeItem } from "../src/kernel/agent/replayProjector";
import { AcpEngine } from "../src/kernel/acpEngine";
import { handleProjectHarnessRoute } from "../src/kernel/modules/projectHarnessRoutes";
import { handleGetThreadDetailRoute } from "../src/kernel/modules/threadDetailRoute";
import {
  COMMAND_WAIT_DEBOUNCE_MS,
  clearThreadCommandWait,
  disposeThreadStatusTracker,
  noteTurnToolLifecycle,
  projectThreadBackgroundWait,
  reconcileCommandWaitTimer,
  syncThreadBackgroundWait,
  trackWaitForThreads,
} from "../src/kernel/agent/threadStatusProjector";
import { cancelSession } from "../src/kernel/agent/sessionLifecycle";
import { dispatchTurn } from "../src/kernel/agent/turnRunner";
import type { EngineHost, Session, Turn } from "../src/kernel/agent/types";
import {
  buildMeasuredContextUsage,
  inferKnownModelContextWindow,
  invalidateContextUsage,
  recordMeasuredContextUsage,
} from "../src/kernel/agent/contextUsageState";
import {
  deriveHarnessRecognitionState,
  scanHarnessDirectory,
  selectBestCandidateTemplateIds,
} from "../src/kernel/harness/harnessDetector";
import {
  applyProjectHarnessTemplate,
  bindProjectHarnessTemplate,
  getProjectHarnessTemplateAlignment,
  inspectHarnessDirectory,
  listHarnessProjectAlignments,
  listHarnessTemplates,
  previewProjectHarnessTemplate,
} from "../src/kernel/harness/harnessTemplates";
import { parseProjectTodoList } from "../src/kernel/harness/projectPlanMarkdown";
import {
  DEFAULT_BROWSER_HOME_URL,
  migratePersistedSpacesHomeUrl,
  resolveEffectiveDefaultHomeUrl,
  resolveInitialViewTargetUrl,
  resolveSyncedSpaceUrl,
  resolveVisibleSpaceUrl,
  shouldPersistSyncedUrl,
} from "../src/main/browser/browserHomeUrl";
import { BrowserEngineManager } from "../src/main/browser/browserManager";
import {
  clearVisibleDelta,
  deriveThreadDisplayActivity,
  recordVisibleDelta,
} from "../src/renderer/store/threadActivityState";
import {
  abortActiveSelect,
  applyBufferedFramesWithItemSeq,
  beginSelectAbortController,
  failedHotRebuildThreads,
  mergeTranscriptByIdentityAndOrder,
  RETRY_BACKOFF_DELAYS_MS,
} from "../src/renderer/store/transcriptSyncEngine";
import {
  dropNodeThreadCache,
  selectThread,
  transcriptState,
} from "../src/renderer/store/transcriptHistoryStore";
import { cacheKey, threadCache } from "../src/renderer/store/transcriptReadTracker";
import { connections, useWorkbench } from "../src/renderer/store/nodeConnectionStore";
import { filterRecentSidebarRows } from "../src/renderer/widgets/AppShell/sidebarThreadOrder";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIso(offsetSec: number): string {
  return new Date(Date.parse("2026-12-17T08:00:00.000Z") + offsetSec * 1000).toISOString();
}

function makeThreadRecord(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  const at = "2026-12-17T08:00:00.000Z";
  return {
    threadId: "t-default",
    projectId: "p-1",
    title: "默认对话",
    entryId: "claude",
    modelId: "claude-opus-4-6",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    lastActivityAt: at,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function makeUserItem(threadId: string, itemId: string, text: string, idx: number): Extract<TranscriptItem, { type: "user" }> {
  return {
    type: "user",
    threadId,
    itemId,
    createdAt: makeIso(idx),
    text,
    creationSource: "user",
    userTextAuthoritative: true,
  };
}

function makeAssistantItem(
  threadId: string,
  itemId: string,
  text: string,
  idx: number,
): Extract<TranscriptItem, { type: "assistant" }> {
  return {
    type: "assistant",
    threadId,
    itemId,
    createdAt: makeIso(idx),
    text,
    status: "completed",
  };
}

function makeToolItem(
  threadId: string,
  itemId: string,
  toolCallId: string,
  title: string,
  status: "in_progress" | "completed" | "failed",
  idx: number,
  rawOutput?: Extract<TranscriptItem, { type: "tool_call" }>["rawOutput"],
): Extract<TranscriptItem, { type: "tool_call" }> {
  return {
    type: "tool_call",
    threadId,
    itemId,
    toolCallId,
    title,
    status,
    createdAt: makeIso(idx),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
  };
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, prefix: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) {
        out[rel + "/"] = "dir";
        walk(abs, rel);
      } else if (st.isFile()) {
        out[rel] = fs.readFileSync(abs, "utf8");
      }
    }
  };
  walk(root, "");
  return out;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  abortActiveSelect();
  clearVisibleDelta("node-test");
  dropNodeThreadCache("node-sync", false);
  connections.delete("node-sync");
  useWorkbench.setState({
    nodes: {},
    selected: undefined,
    items: [],
    userPrompts: [],
    loading: false,
    detailError: false,
    rebuildError: false,
    oldestPageCursor: undefined,
  });
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. 长对话快速尾读真接缝 (transcriptTailReader + transcriptStore + route)
// ============================================================================
describe("1. Transcript fast tail reader seam (transcriptTailReader + transcriptStore + threadDetailRoute)", () => {
  it("matches full readWithMetaAsync + replay projection 1-to-1 on >300KB JSONL with >64KB single lines, append-only collapse, and retry lineage", async () => {
    const root = makeTempDir("syn-w3b2-tail-");
    const store = new TranscriptStore(root);
    const threadId = "t-long-fast-tail";

    // Build >320KB real JSONL across 36 turns with >64KB single lines (both mid-file and inside tail),
    // append-only duplicate itemId updates, and a retry user item referencing an earlier turn.
    let seqIdx = 0;
    for (let turn = 0; turn < 36; turn++) {
      const uId = `u-${String(turn).padStart(3, "0")}`;
      const tId = `tool-${String(turn).padStart(3, "0")}`;
      const aId = `a-${String(turn).padStart(3, "0")}`;

      store.append(makeUserItem(threadId, uId, `用户第 ${turn} 轮问题：` + "语料".repeat(200), seqIdx++));
      // Append-only duplicate itemId update: in_progress then completed
      store.append(makeToolItem(threadId, tId, `tc-${turn}`, `命令 #${turn}`, "in_progress", seqIdx++));
      const toolOut =
        turn === 24
          ? "TOOL_BIG_LINE_" + "X".repeat(78 * 1024) // >64KB single line right before tail boundary
          : `ok-${turn}`;
      store.append(makeToolItem(threadId, tId, `tc-${turn}`, `命令 #${turn}`, "completed", seqIdx++, { stdout: toolOut }));

      const replyText =
        turn === 33
          ? "ASSISTANT_SUPER_LONG_" + "Z".repeat(88 * 1024) // >64KB single line inside tail!
          : `助手回复 #${turn}：` + "详细分析".repeat(220);
      store.append(makeAssistantItem(threadId, aId, replyText, seqIdx++));
    }

    // Add a system_error + retry user item in the very tail referencing turn 35
    store.append({
      type: "system_error",
      threadId,
      itemId: "err-35",
      createdAt: makeIso(seqIdx++),
      message: "上游临时超时",
      errorEnvelope: {
        category: "timeout",
        source: "upstream",
        redactedText: "上游临时超时",
        action: "retry",
        retryable: true,
        callId: "call-retry-35",
        turnId: "turn-retry-35",
      },
    });
    store.append({
      ...makeUserItem(threadId, "u-035-retry", "重试第 35 轮", seqIdx++),
      retryOf: { itemId: "u-035", callId: "call-retry-35", turnId: "turn-retry-35" },
    });
    store.append(makeAssistantItem(threadId, "a-035-retry", "重试成功回复", seqIdx++));

    const jsonlPath = path.join(root, "threads", `${threadId}.jsonl`);
    const fileSize = fs.statSync(jsonlPath).size;
    expect(fileSize).toBeGreaterThan(256 * 1024);

    // Full reference path (readWithMetaAsync + projectRetryLineage + safeItem)
    const fullMeta = await store.readWithMetaAsync(threadId);
    expect(fullMeta.skippedLines).toBe(0);
    const fullProjected = projectRetryLineage(fullMeta.items).map((it) => safeItem(it));
    const totalCount = fullProjected.length;
    expect(totalCount).toBeGreaterThan(100);

    // Compare across multiple tail sizes including crossing the >64KB lines and exceeding totalCount
    for (const tailN of [8, 25, 50, totalCount + 10]) {
      const fast = await store.readTailFastAsync(threadId, tailN);
      expect(fast.usedFastPath).toBe(true);
      const expectedSlice = fullProjected.slice(-tailN);

      expect(fast.items).toHaveLength(expectedSlice.length);
      expect(fast.items.map((x) => x.itemId)).toEqual(expectedSlice.map((x) => x.itemId));
      // 0 duplicates
      expect(new Set(fast.items.map((x) => x.itemId)).size).toBe(fast.items.length);
      // Deep 1-to-1 equivalence
      expect(fast.items).toEqual(expectedSlice);

      const expectedHasMore = totalCount > tailN;
      expect(fast.hasMoreBefore).toBe(expectedHasMore);
      expect(fast.oldestItemId).toBe(expectedSlice[0]?.itemId);
      expect(fast.skippedLines).toBe(fullMeta.skippedLines);
    }

    // Real route seam: cold-cache fastTail vs full backward pagination to verify totalCount & epoch/seq consistency
    const db = new IndexDb(root);
    const bus = new EventBus(() => {
      /* test capture noop */
    });
    const project = db.createProject("m1", "FastTailProj", root);
    const dbThread = db.createThread(project.projectId, "claude", "长对话");
    // Rename jsonl file to match dbThread.threadId so cold cache fastTail activates via handleGetThreadDetailRoute
    const routeThreadId = dbThread.threadId;
    fs.copyFileSync(jsonlPath, path.join(root, "threads", `${routeThreadId}.jsonl`));
    const coldStore = new TranscriptStore(root);
    const engine = new AcpEngine(
      db,
      coldStore,
      bus,
      root,
      [],
      () => {
        throw new Error("no entry lookup needed");
      },
      () => {
        /* test notify noop */
      },
    );
    try {
      const fakeCtx = { db, store: coldStore, engine, bus } as never;
      const cursor = { epoch: "epoch-tail-7", seq: 420 };

      const fastResp = await handleGetThreadDetailRoute({
        ctx: fakeCtx,
        id: routeThreadId,
        thread: dbThread,
        url: new URL("http://localhost/threads/x?tail=25"),
        cursor,
      });
      expect(fastResp.fastTail).toBe(true);
      expect(fastResp.epoch).toBe("epoch-tail-7");
      expect(fastResp.seq).toBe(420);
      expect(fastResp.hasMoreBefore).toBe(true);

      const fastItems = fastResp.items as TranscriptItem[];
      expect(fastItems).toHaveLength(25);
      expect(fastResp.oldestItemId).toBe(fastItems[0]!.itemId);

      // Walk backwards using beforeItemId until hasMoreBefore === false; total reconstructed must equal totalCount
      const reconstructed: TranscriptItem[] = [...fastItems];
      let beforeId: string | undefined = fastResp.oldestItemId as string | undefined;
      let reportedTotal: number | undefined;
      while (beforeId) {
        const pageResp = await handleGetThreadDetailRoute({
          ctx: fakeCtx,
          id: routeThreadId,
          thread: dbThread,
          url: new URL(`http://localhost/threads/x?tail=25&beforeItemId=${encodeURIComponent(beforeId)}`),
          cursor,
        });
        reportedTotal = pageResp.totalItems as number;
        const pageItems = pageResp.items as TranscriptItem[];
        reconstructed.unshift(...pageItems);
        beforeId = pageResp.hasMoreBefore ? (pageResp.oldestItemId as string | undefined) : undefined;
      }

      // Compare reconstructed entire transcript against coldStore.readWithMetaAsync (with threadId remapped)
      const fullRouteItems = await engine.itemsAsync(routeThreadId);
      expect(reportedTotal).toBe(fullRouteItems.length);
      expect(reconstructed.length).toBe(fullRouteItems.length);
      expect(reconstructed.map((x) => x.itemId)).toEqual(fullRouteItems.map((x) => x.itemId));
      expect(new Set(reconstructed.map((x) => x.itemId)).size).toBe(fullRouteItems.length);
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });

  it("falls back cleanly when .recovery.jsonl sidecar exists or file is small, and counts torn trailing lines accurately", async () => {
    const root = makeTempDir("syn-w3b2-tail-fb-");
    const store = new TranscriptStore(root);
    const tidSmall = "t-small";
    store.append(makeUserItem(tidSmall, "u1", "hi", 1));
    store.append(makeAssistantItem(tidSmall, "a1", "hello", 2));
    const smallFast = await store.readTailFastAsync(tidSmall, 5);
    expect(smallFast.usedFastPath).toBe(false);

    // Large file with torn trailing line (no newline)
    const tidTorn = "t-torn";
    for (let i = 0; i < 40; i++) {
      store.append(makeUserItem(tidTorn, `tu-${i}`, "u".repeat(4000), i * 2));
      store.append(makeAssistantItem(tidTorn, `ta-${i}`, "a".repeat(4000), i * 2 + 1));
    }
    const tornFile = path.join(root, "threads", `${tidTorn}.jsonl`);
    fs.appendFileSync(tornFile, '{"type":"assistant","truncated":true', "utf8");
    const tornFast = await readTranscriptTailFastAsync(
      tornFile,
      path.join(root, "threads", `${tidTorn}.recovery.jsonl`),
      10,
    );
    const tornFull = await store.readWithMetaAsync(tidTorn);
    expect(tornFast.usedFastPath).toBe(true);
    expect(tornFast.skippedLines).toBe(1);
    expect(tornFull.skippedLines).toBe(1);
    expect(tornFast.items.map((x) => x.itemId)).toEqual(tornFull.items.slice(-10).map((x) => x.itemId));

    // Presence of .recovery.jsonl forces full-read fallback
    store.insertRecoveryBatch(tidTorn, "tu-1", [makeUserItem(tidTorn, "rec-1", "recovered", 999)]);
    const withSidecar = await store.readTailFastAsync(tidTorn, 10);
    expect(withSidecar.usedFastPath).toBe(false);
  });

  it("checks hasFirstTurnSent without warming readCache and handles subagent notices, torn lines, recovery sidecars, and invalidation", () => {
    const root = makeTempDir("syn-w3b2-first-turn-");
    const store = new TranscriptStore(root);

    // 1. Missing thread -> false
    expect(store.hasFirstTurnSent("t-missing")).toBe(false);
    expect(store.hasWarmReadCache("t-missing")).toBe(false);

    // 2. Subagent-notice-only + malformed + unterminated trailing line -> false
    const tidNotice = "t-notice-only";
    store.append(makeAssistantItem(tidNotice, "a-sub", "[子代理完工回传] 完成", 1));
    const noticeFile = path.join(root, "threads", `${tidNotice}.jsonl`);
    fs.appendFileSync(noticeFile, "{bad json\n", "utf8");
    fs.appendFileSync(noticeFile, JSON.stringify(makeUserItem(tidNotice, "u-torn", "no newline", 2)), "utf8");
    expect(store.hasFirstTurnSent(tidNotice)).toBe(false);
    expect(store.hasWarmReadCache(tidNotice)).toBe(false);

    // 3. Appending a real user turn invalidates cache and flips to true without warming readCache
    store.append(makeUserItem(tidNotice, "u-real", "真实首句", 3));
    expect(store.hasFirstTurnSent(tidNotice)).toBe(true);
    expect(store.hasWarmReadCache(tidNotice)).toBe(false);

    // 4. Removing thread invalidates cache back to false
    store.remove(tidNotice);
    expect(store.hasFirstTurnSent(tidNotice)).toBe(false);

    // 5. Large multi-hundred-line thread returns true WITHOUT warming readCache (preserves fastTail)
    const tidBig = "t-big-cold";
    for (let i = 0; i < 120; i++) {
      store.append(makeUserItem(tidBig, `bu-${i}`, "问".repeat(300), i * 2));
      store.append(makeAssistantItem(tidBig, `ba-${i}`, "答".repeat(300), i * 2 + 1));
    }
    const coldStore = new TranscriptStore(root);
    expect(coldStore.hasFirstTurnSent(tidBig)).toBe(true);
    expect(coldStore.hasWarmReadCache(tidBig)).toBe(false);

    // 6. Recovery sidecar user turn -> true
    const tidRec = "t-recovery-only";
    coldStore.insertRecoveryBatch(tidRec, undefined, [makeUserItem(tidRec, "rec-u1", "来自恢复日志", 10)]);
    expect(coldStore.hasFirstTurnSent(tidRec)).toBe(true);
    expect(coldStore.hasWarmReadCache(tidRec)).toBe(false);
  });
});

// ============================================================================
// 2. 前端同步引擎 (transcriptSyncEngine + transcriptHistoryStore)
// ============================================================================
describe("2. Frontend transcript sync engine (cache hit, live merge, AbortController, retryable error)", () => {
  const nodeId = "node-sync";

  function setupSyncNode(
    getThreadDetailImpl: (
      threadId: string,
      signal?: AbortSignal,
      page?: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    epoch = "ep-1",
  ) {
    const snap = KernelSnapshot.parse({
      epoch,
      seq: 100,
      machine: { machineId: nodeId, displayName: "SyncNode", hostname: "local", osKind: "linux" },
      entries: [],
      projects: [],
      threads: [
        makeThreadRecord({ threadId: "t-a", title: "Thread A" }),
        makeThreadRecord({ threadId: "t-b", title: "Thread B" }),
        makeThreadRecord({ threadId: "t-c", title: "Thread C" }),
      ],
      bots: [],
      tools: [],
      schedules: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "SyncNode", baseUrl: "http://127.0.0.1:1", token: "tok", isLocal: true },
          status: "online",
          snapshot: snap,
        },
      },
      selected: undefined,
      items: [],
      loading: false,
      detailError: false,
      rebuildError: false,
    });
    connections.set(nodeId, {
      client: { getThreadDetail: getThreadDetailImpl } as never,
      socket: {} as never,
    });
  }

  it("merges cached prefix, incoming tail, and buffered live WS frames by itemId + (epoch, seq) with 0 loss/dupes/reorder", () => {
    const tId = "t-merge";
    const m1 = makeUserItem(tId, "i1", "q1", 1);
    const m2 = makeAssistantItem(tId, "i2", "a1", 2);
    const m3 = makeUserItem(tId, "i3", "q2", 3);
    const m4Stale = makeAssistantItem(tId, "i4", "old-version", 4);
    const m4Newer = makeAssistantItem(tId, "i4", "newer-live-version", 4);
    const m5Live = makeAssistantItem(tId, "i5", "live-appended", 5);

    const cachedSeq = new Map<string, number>([
      ["i1", 10],
      ["i2", 10],
      ["i3", 10],
      ["i4", 15], // strictly newer than incoming seq=12
      ["i5", 16], // live item strictly newer than incoming seq=12
    ]);

    const merged = mergeTranscriptByIdentityAndOrder(
      {
        items: [m1, m2, m3, m4Newer, m5Live],
        epoch: "ep-1",
        itemSeq: cachedSeq,
        oldestPageCursor: "i0",
        totalItems: 10,
      },
      {
        // incoming snapshot at seq=12 has overlap starting at i3 and stale i4
        items: [m3, m4Stale],
        epoch: "ep-1",
        seq: 12,
        hasMoreBefore: true,
        oldestItemId: "i3",
        totalItems: 9,
      },
      "tail_refresh",
    );

    expect(merged.usedCachedPrefix).toBe(true);
    expect(merged.hasGap).toBe(false);
    expect(merged.items.map((x) => x.itemId)).toEqual(["i1", "i2", "i3", "i4", "i5"]);
    // Newer live seq=15 MUST win over stale snapshot seq=12
    expect((merged.items[3] as Extract<TranscriptItem, { type: "assistant" }>).text).toBe("newer-live-version");

    // Apply out-of-order, duplicate, stale, wrong-epoch, and strictly newer WS frames
    const frames: Array<{ epoch: string; seq: number; event: WsEventPayload }> = [
      // wrong epoch -> ignored
      { epoch: "ep-OLD", seq: 99, event: { type: "transcript-item", item: makeUserItem(tId, "wrong-ep", "bad", 9) } },
      // stale seq <= itemSeq("i4")=15 -> ignored
      { epoch: "ep-1", seq: 14, event: { type: "transcript-item", item: makeAssistantItem(tId, "i4", "stale-frame", 4) } },
      // out-of-order seq=19 before seq=18 -> sorted by seq
      { epoch: "ep-1", seq: 19, event: { type: "transcript-item", item: makeAssistantItem(tId, "i7", "reply-7", 7) } },
      { epoch: "ep-1", seq: 18, event: { type: "transcript-item", item: makeUserItem(tId, "i6", "ask-6", 6) } },
      // duplicate seq=18 -> deduped
      { epoch: "ep-1", seq: 18, event: { type: "transcript-item", item: makeUserItem(tId, "i6", "ask-6", 6) } },
    ];

    const replayed = applyBufferedFramesWithItemSeq(
      nodeId,
      tId,
      "ep-1",
      12,
      merged.items,
      merged.itemSeq,
      frames,
    );
    expect(replayed.seq).toBe(19);
    expect(replayed.items.map((x) => x.itemId)).toEqual(["i1", "i2", "i3", "i4", "i5", "i6", "i7"]);
    expect(new Set(replayed.items.map((x) => x.itemId)).size).toBe(7);
    expect((replayed.items[3] as Extract<TranscriptItem, { type: "assistant" }>).text).toBe("newer-live-version");

    // Detached reading position across a disjoint gap keeps anchored items stable and surfaces tailIncomingItems
    const detachedMerged = mergeTranscriptByIdentityAndOrder(
      {
        items: [m1, m2],
        epoch: "ep-1",
        itemSeq: new Map([["i1", 10], ["i2", 10]]),
        oldestPageCursor: "i0",
        detached: true,
      },
      {
        items: [makeUserItem(tId, "i99", "far-tail-q", 99), makeAssistantItem(tId, "i100", "far-tail-a", 100)],
        epoch: "ep-1",
        seq: 120,
        hasMoreBefore: true,
        oldestItemId: "i99",
        totalItems: 100,
      },
      "detached_refresh",
    );
    expect(detachedMerged.preservedDetachedView).toBe(true);
    expect(detachedMerged.hasGap).toBe(true);
    expect(detachedMerged.items.map((x) => x.itemId)).toEqual(["i1", "i2"]);
    expect(detachedMerged.tailIncomingItems?.map((x) => x.itemId)).toEqual(["i99", "i100"]);
  });

  it("shows cached items immediately without blocking background refresh and merges concurrent live stream frames", async () => {
    const cachedItems: TranscriptItem[] = [
      makeUserItem("t-a", "a-1", "cached question", 1),
      makeAssistantItem("t-a", "a-2", "cached answer", 2),
    ];
    const key = cacheKey(nodeId, "t-a");
    threadCache.set(key, {
      items: cachedItems,
      epoch: "ep-1",
      watermark: { epoch: "ep-1", seq: 20 },
      itemSeq: new Map([["a-1", 20], ["a-2", 20]]),
      totalItems: 2,
      bytes: 512,
    });

    let resolveFetch!: (val: Record<string, unknown>) => void;
    const fetchStarted = new Promise<void>((res) => {
      setupSyncNode(async (tid) => {
        res();
        return new Promise((innerResolve) => {
          resolveFetch = innerResolve;
          void tid;
        });
      });
    });

    const selectPromise = selectThread(nodeId, "t-a");
    await fetchStarted;

    // Immediately visible BEFORE backend responds: loading is false and cached items are shown!
    const midState = useWorkbench.getState();
    expect(midState.loading).toBe(false);
    expect(midState.selected).toEqual({ nodeId, threadId: "t-a" });
    expect(midState.items.map((x) => x.itemId)).toEqual(["a-1", "a-2"]);

    // Live WS event arrives while detail request is still in-flight
    transcriptState.reading?.push({
      epoch: "ep-1",
      seq: 25,
      event: { type: "transcript-item", item: makeAssistantItem("t-a", "a-4", "live delta reply", 4) },
    });

    // Backend returns updated tail containing a-3 at seq=22
    resolveFetch({
      epoch: "ep-1",
      seq: 22,
      thread: makeThreadRecord({ threadId: "t-a", title: "Thread A" }),
      items: [...cachedItems, makeUserItem("t-a", "a-3", "new question", 3)],
      hasMoreBefore: false,
      totalItems: 3,
      pendingApprovals: [],
      touchedFiles: [],
    });

    await selectPromise;
    const finalState = useWorkbench.getState();
    expect(finalState.loading).toBe(false);
    expect(finalState.detailError).toBe(false);
    expect(finalState.items.map((x) => x.itemId)).toEqual(["a-1", "a-2", "a-3", "a-4"]);
  });

  it("aborts stale requests via AbortController on rapid thread switching and ignores late resolutions", async () => {
    const signals = new Map<string, AbortSignal>();
    const resolvers = new Map<string, (val: Record<string, unknown>) => void>();

    setupSyncNode((tid, signal) => {
      if (signal) signals.set(tid, signal);
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", onAbort, { once: true });
        resolvers.set(tid, (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        });
      });
    });

    const pA = selectThread(nodeId, "t-a");
    const pB = selectThread(nodeId, "t-b");
    const pC = selectThread(nodeId, "t-c");

    expect(signals.get("t-a")?.aborted).toBe(true);
    expect(signals.get("t-b")?.aborted).toBe(true);
    expect(signals.get("t-c")?.aborted).toBe(false);

    // Late resolution attempts on stale threads must not corrupt active selection C
    resolvers.get("t-a")?.({
      epoch: "ep-1",
      seq: 10,
      thread: makeThreadRecord({ threadId: "t-a" }),
      items: [makeUserItem("t-a", "stale-a", "stale", 1)],
      hasMoreBefore: false,
      pendingApprovals: [],
      touchedFiles: [],
    });
    resolvers.get("t-b")?.({
      epoch: "ep-1",
      seq: 10,
      thread: makeThreadRecord({ threadId: "t-b" }),
      items: [makeUserItem("t-b", "stale-b", "stale", 1)],
      hasMoreBefore: false,
      pendingApprovals: [],
      touchedFiles: [],
    });
    resolvers.get("t-c")?.({
      epoch: "ep-1",
      seq: 30,
      thread: makeThreadRecord({ threadId: "t-c" }),
      items: [makeUserItem("t-c", "fresh-c", "target C", 1)],
      hasMoreBefore: false,
      pendingApprovals: [],
      touchedFiles: [],
    });

    await Promise.all([pA, pB, pC]);
    expect(useWorkbench.getState().selected).toEqual({ nodeId, threadId: "t-c" });
    expect(useWorkbench.getState().items.map((x) => x.itemId)).toEqual(["fresh-c"]);

    // Also verify beginSelectAbortController directly aborts prior controller
    const c1 = beginSelectAbortController();
    const c2 = beginSelectAbortController();
    expect(c1.signal.aborted).toBe(true);
    expect(c2.signal.aborted).toBe(false);
  });

  it("keeps cached items visible on backend failure and recovers cleanly on retry without locking", async () => {
    vi.useFakeTimers();
    const key = cacheKey(nodeId, "t-a");
    const cachedItems = [makeUserItem("t-a", "c-1", "cached before fail", 1)];
    threadCache.set(key, {
      items: cachedItems,
      epoch: "ep-1",
      watermark: { epoch: "ep-1", seq: 10 },
      itemSeq: new Map([["c-1", 10]]),
      totalItems: 1,
      bytes: 256,
    });

    let calls = 0;
    setupSyncNode(async (tid) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("502 temporary gateway error");
      }
      return {
        epoch: "ep-1",
        seq: 15,
        thread: makeThreadRecord({ threadId: tid }),
        items: [...cachedItems, makeAssistantItem(tid, "c-2", "recovered reply", 2)],
        hasMoreBefore: false,
        totalItems: 2,
        pendingApprovals: [],
        touchedFiles: [],
      };
    });

    await selectThread(nodeId, "t-a");
    expect(calls).toBe(1);
    expect(useWorkbench.getState().items.map((x) => x.itemId)).toEqual(["c-1"]);
    expect(useWorkbench.getState().loading).toBe(false);
    expect(useWorkbench.getState().rebuildError).toBe(true);
    expect(useWorkbench.getState().detailError).toBe(false);
    expect(transcriptState.reading).toBeUndefined();
    expect(failedHotRebuildThreads.has(key)).toBe(true);

    // Advance backoff timer to trigger automatic retry -> succeeds & unlocks completely
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_DELAYS_MS[0] + 10);
    expect(calls).toBe(2);
    expect(useWorkbench.getState().rebuildError).toBe(false);
    expect(useWorkbench.getState().detailError).toBe(false);
    expect(failedHotRebuildThreads.has(key)).toBe(false);
    expect(useWorkbench.getState().items.map((x) => x.itemId)).toEqual(["c-1", "c-2"]);
  });
});

// ============================================================================
// 3. 统一后台等待与状态投影 + cancel 保留排队 + lastActivityAt 护栏
// ============================================================================
describe("3. Unified background wait projection, no heuristic guessing, cancel queue retention, lastActivityAt guard", () => {
  function createMockHost(threadsById: Record<string, ThreadRecord>, metaThreads: Record<string, { parentThreadId?: string; runtime?: Record<string, unknown> }>) {
    const emittedEvents: WsEventPayload[] = [];
    const emitThreadStateCalls: string[] = [];
    const sessions = new Map<string, Session>();
    const queues = new Map<string, { req: unknown; runId: string }[]>();
    let autoResumePending = false;
    let autoResumeState = "waiting_reset";
    const busyIds = new Set<string>();

    const host = {
      db: {
        thread: (id: string) => {
          const row = threadsById[id];
          if (!row) throw Object.assign(new Error("not found"), { status: 404 });
          return row;
        },
        update: (id: string, patch: Partial<ThreadRecord>) => {
          threadsById[id] = { ...threadsById[id]!, ...patch };
          return threadsById[id]!;
        },
      },
      sessions,
      queues,
      approvals: new Map(),
      retryCleanup: new Map(),
      bus: {
        emit: (e: WsEventPayload) => emittedEvents.push(e),
      },
      meta: {
        read: () => ({ threads: metaThreads }),
        runtime: (tid: string, patch: Record<string, unknown>) => {
          const prev = metaThreads[tid] ?? {};
          const nextRt = { ...(prev.runtime ?? {}), ...patch };
          metaThreads[tid] = { ...prev, runtime: nextRt };
          return nextRt;
        },
      },
      busy: (id: string) => busyIds.has(id),
      isDisposed: () => false,
      emitThreadState: (id: string) => emitThreadStateCalls.push(id),
      getAutoResume: () => ({
        pending: (id: string) => autoResumePending && id === "t-parent",
        plan: () => ({ state: autoResumeState, resumeAt: "2026-12-17T09:00:00.000Z" }),
        cancel: vi.fn(() => {
          autoResumePending = false;
        }),
      }),
      update: (id: string, patch: Partial<ThreadRecord>) => {
        threadsById[id] = { ...threadsById[id]!, ...patch };
        return threadsById[id]!;
      },
      expireQuestion: vi.fn(),
    } as unknown as EngineHost;

    return {
      host,
      emittedEvents,
      emitThreadStateCalls,
      sessions,
      queues,
      busyIds,
      setAutoResume: (pending: boolean, state = "waiting_reset") => {
        autoResumePending = pending;
        autoResumeState = state;
      },
    };
  }

  it("projects all 4 explicit background wait sources with 1.5s command debounce", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T08:00:00.000Z"));

    const parent = makeThreadRecord({ threadId: "t-parent", status: "running", title: "主管对话" });
    const child = makeThreadRecord({ threadId: "t-child", status: "idle", title: "研究子代理" });
    const metaThreads: Record<string, { parentThreadId?: string; runtime?: Record<string, unknown> }> = {
      "t-parent": {},
      "t-child": { parentThreadId: "t-parent" },
    };
    const { host, sessions, busyIds, setAutoResume } = createMockHost(
      { "t-parent": parent, "t-child": child },
      metaThreads,
    );

    const toolItem = makeToolItem("t-parent", "ti-1", "tc-1", "pnpm test", "in_progress", 0);
    const turn: Turn = {
      turnId: "turn-1",
      start: Date.now(),
      tools: new Map([["tc-1", toolItem]]),
      streamingOutput: false,
      lastVisibleOutputAt: Date.now() - 5_000,
    } as unknown as Turn;
    sessions.set("t-parent", { turn } as unknown as Session);

    try {
      // Source 1: command wait debounced at COMMAND_WAIT_DEBOUNCE_MS (1500ms)
      expect(COMMAND_WAIT_DEBOUNCE_MS).toBe(1_500);
      noteTurnToolLifecycle(host, "t-parent", turn, toolItem);

      // < 1.5s: MUST NOT light background waiting
      await vi.advanceTimersByTimeAsync(1_499);
      const beforeDebounce = projectThreadBackgroundWait(host, parent, { threads: metaThreads });
      expect(beforeDebounce.waiting).toBe(false);
      expect(beforeDebounce.tasks).toEqual([]);

      // >= 1.5s: debounce timer fires and lights command wait
      await vi.advanceTimersByTimeAsync(1);
      const afterDebounce = projectThreadBackgroundWait(host, parent, { threads: metaThreads });
      expect(afterDebounce.waiting).toBe(true);
      expect(afterDebounce.tasks).toHaveLength(1);
      expect(afterDebounce.tasks[0]).toMatchObject({
        id: "command:tc-1",
        kind: "command",
        label: "pnpm test",
        cancellable: true,
      });
      expect(metaThreads["t-parent"]?.runtime?.backgroundWaiting).toBe(true);

      // While streamingOutput === true, command wait must suppress immediately
      const whileStreaming = projectThreadBackgroundWait(host, parent, { threads: metaThreads }, true);
      expect(whileStreaming.waiting).toBe(false);

      // Tool completes -> command wait clears immediately
      toolItem.status = "completed";
      noteTurnToolLifecycle(host, "t-parent", turn, toolItem);
      expect(projectThreadBackgroundWait(host, parent, { threads: metaThreads }).waiting).toBe(false);
      clearThreadCommandWait(host, "t-parent");

      // Source 2: subagent wait (immediate, no debounce) via running child AND trackWaitForThreads
      busyIds.add("t-child");
      const subSummary = projectThreadBackgroundWait(host, parent, { threads: metaThreads });
      expect(subSummary.waiting).toBe(true);
      expect(subSummary.tasks[0]).toMatchObject({ id: "subagent:t-child", kind: "subagent", label: "研究子代理" });
      busyIds.delete("t-child");

      const releaseWait = trackWaitForThreads(host, ["t-child"]);
      expect(projectThreadBackgroundWait(host, parent, { threads: metaThreads }).tasks[0]?.kind).toBe("subagent");
      releaseWait();
      expect(projectThreadBackgroundWait(host, parent, { threads: metaThreads }).waiting).toBe(false);

      // Source 3: scheduled auto-resume
      setAutoResume(true, "waiting_reset");
      const schedWaiting = projectThreadBackgroundWait(host, parent, { threads: metaThreads });
      expect(schedWaiting.waiting).toBe(true);
      expect(schedWaiting.tasks[0]).toMatchObject({ id: "scheduled:t-parent", kind: "scheduled", label: "等待自动续跑" });
      setAutoResume(true, "switching");
      expect(projectThreadBackgroundWait(host, parent, { threads: metaThreads }).tasks[0]?.label).toBe("自动换号续跑中");
      setAutoResume(false);

      // Source 4: async_continuation while not streaming
      (turn as Turn & { asyncContinuation?: boolean }).asyncContinuation = true;
      reconcileCommandWaitTimer(host, "t-parent");
      const asyncSummary = syncThreadBackgroundWait(host, "t-parent");
      expect(asyncSummary?.waiting).toBe(true);
      expect(asyncSummary?.tasks[0]).toMatchObject({
        id: "async:turn-1",
        kind: "async_continuation",
        label: "等待后台续跑结果",
      });
    } finally {
      disposeThreadStatusTracker(host);
    }
  });

  it("no longer guesses background wait by tool name or 'quiet for 5 seconds' in acpEngine or threadActivityState", () => {
    const runningThread = {
      ...makeThreadRecord({
        threadId: "t-no-guess",
        status: "running",
        backgroundWaiting: false,
      }),
      backgroundWait: { waiting: false, tasks: [], count: 0 },
    };
    const nowMs = Date.parse("2026-12-17T08:10:00.000Z");
    // Last delta was 30 seconds ago (> 5s!) and there is an in_progress tool named sleep/wait_for_threads
    recordVisibleDelta("node-test", "t-no-guess", nowMs - 30_000);
    const activity = deriveThreadDisplayActivity({
      nodeId: "node-test",
      thread: runningThread,
      now: nowMs,
      items: [
        makeToolItem("t-no-guess", "tool-sleep", "tc-s", "sleep 60 && wait_for_threads", "in_progress", 1),
      ],
    });
    expect(activity.running).toBe(true);
    expect(activity.streamingOutput).toBe(false);
    expect(activity.backgroundWaiting).toBe(false);
    expect(activity.unifiedStatus).toBe("running");

    // Static guard: ensure neither module retains legacy tool-name regex or 5s quiet heuristics
    const acpEngineSrc = fs.readFileSync(path.resolve("src/kernel/acpEngine.ts"), "utf8");
    const activitySrc = fs.readFileSync(path.resolve("src/renderer/store/threadActivityState.ts"), "utf8");
    for (const src of [acpEngineSrc, activitySrc]) {
      expect(src).not.toMatch(/BACKGROUND_WAIT_TOOL_RE|QUIET_WINDOW|QUIET_THRESHOLD|5_000|5000/);
      expect(src).not.toMatch(/wait_for_threads|sleep\\s\+/);
    }
  });

  it("cancel defaults to preserving queued messages (preserveQueue=true) and only clears when clearQueue=true", async () => {
    // Contract default check: empty body => clearQueue undefined => preserveQueue = !clearQueue = true
    const parsedDefault = CancelThreadRequest.parse({});
    expect(parsedDefault.clearQueue).toBeUndefined();
    const parsedClear = CancelThreadRequest.parse({ clearQueue: true });
    expect(parsedClear.clearQueue).toBe(true);

    const thread = makeThreadRecord({ threadId: "t-parent", status: "running", queuedCount: 2 });
    const metaThreads: Record<string, { parentThreadId?: string; runtime?: Record<string, unknown> }> = {
      "t-parent": {},
    };
    const { host, queues, setAutoResume } = createMockHost({ "t-parent": thread }, metaThreads);
    const queuedItems = [
      { req: { requestId: "q1", text: "排队消息 1" }, runId: "r1" },
      { req: { requestId: "q2", text: "排队消息 2" }, runId: "r2" },
    ];
    queues.set("t-parent", [...queuedItems]);
    setAutoResume(true, "waiting_reset");

    // Default cancelSession(host, id) -> preserveQueue defaults to true, queue MUST stay intact
    await cancelSession(host, "t-parent");
    expect(queues.get("t-parent")).toHaveLength(2);
    expect(thread.queuedCount).toBe(2);

    // Explicit clearQueue (preserveQueue = false) -> clears queue
    await cancelSession(host, "t-parent", false);
    expect(queues.get("t-parent")).toBeUndefined();
    expect(host.db.thread("t-parent").queuedCount).toBe(0);
    disposeThreadStatusTracker(host);
  });

  it("keeps an idle supervisor in project active threads only while its child is working", async () => {
    const root = makeTempDir("syn-w3b2-project-active-");
    const db = new IndexDb(root);
    const project = db.createProject("local", "项目面板", root);
    const parent = db.createThread(project.projectId, "claude", "等子代理的主管");
    const child = db.createThread(project.projectId, "claude", "正在施工");
    const engine = new AcpEngine(db, new TranscriptStore(root), new EventBus(() => {}), root, [],
      () => { throw new Error("active thread lookup should not launch an agent"); }, () => {});
    const read = async () => await handleProjectHarnessRoute(
      { db, engine } as Parameters<typeof handleProjectHarnessRoute>[0],
      {
        section: "projects", id: project.projectId, action: "active-threads", sub: "", rest: [] as string[],
        url: new URL(`http://localhost/api/projects/${project.projectId}/active-threads`),
        method: "GET", data: {}, headers: {},
      } as Parameters<typeof handleProjectHarnessRoute>[1],
      project,
    ) as ThreadRecord[];
    try {
      engine.meta.setParentThreadId(child.threadId, parent.threadId);
      expect(await read()).toEqual([]);
      db.update(child.threadId, { status: "running" });
      const active = await read();
      expect(active.map((t) => t.threadId).sort()).toEqual([parent.threadId, child.threadId].sort());
      expect(active.find((t) => t.threadId === parent.threadId)).toMatchObject({
        status: "idle", backgroundWaiting: true, backgroundWait: { waiting: true, count: 1 },
      });
      db.update(child.threadId, { status: "idle" });
      expect(await read()).toEqual([]);
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });

  it.each(["legacy", "production"])("%s ID does NOT refresh lastActivityAt on ordinary metadata updates or harness_closeout_auto turns, but DOES on normal user turns", async (kind) => {
    const production = kind === "production";
    const root = makeTempDir("syn-w3b2-activity-");
    const db = new IndexDb(root);
    const store = new TranscriptStore(root);
    const bus = new EventBus(() => {
      /* test capture noop */
    });
    const project = db.createProject("m1", "ActProj", root);
    const thread = db.createThread(project.projectId, "claude", "初始标题");

    const oldIso = production ? new Date(Date.now() - 47 * 3600_000).toISOString() : "2026-01-01T00:00:00.000Z";
    db.update(thread.threadId, { lastActivityAt: oldIso });
    expect(db.thread(thread.threadId).lastActivityAt).toBe(oldIso);

    const fakeEntry = {
      id: "claude",
      label: "Claude",
      command: "claude",
      args: [],
      installed: true,
      transport: "acp" as const,
      capabilities: { loadSession: true, cancel: true, mcp: true, nativeCompact: false },
      models: [{ modelId: "claude-opus-4-6", name: "Opus" }],
      defaultModelId: "claude-opus-4-6",
    };

    const engine = new AcpEngine(
      db,
      store,
      bus,
      root,
      [],
      () => fakeEntry as never,
      () => {
        /* test notify noop */
      },
    );
    try {
      // 1) Ordinary metadata update via db.update & engine.update without touchActivity
      db.update(thread.threadId, { title: "改标题", archived: false });
      expect(db.thread(thread.threadId).lastActivityAt).toBe(oldIso);

      engine.update(thread.threadId, { title: "引擎改元数据" });
      expect(db.thread(thread.threadId).lastActivityAt).toBe(oldIso);

      // 2) harness_closeout_auto turn via real dispatchTurn (stub launch so no subprocess spawns)
      const host = (engine as unknown as { host: EngineHost }).host;
      vi.spyOn(host, "launch").mockResolvedValue(undefined);
      const closeoutText = production ? "自动收尾同步：核对本轮改动" : "自动收尾同步";
      const failedCloseoutItemId = production ? `harness-closeout:${thread.threadId}` : randomUUID();
      dispatchTurn(
        host,
        thread.threadId,
        {
          requestId: failedCloseoutItemId,
          text: closeoutText,
          creationSource: production ? "bot" : "user",
          createdBy: "harness_closeout_auto",
        },
        randomUUID(),
        true,
      );
      expect(db.thread(thread.threadId).lastActivityAt).toBe(oldIso);

      // Simulate a failed closeout, then exercise the real retry validation and dispatch path.
      store.append({
        type: "system_error",
        threadId: thread.threadId,
        itemId: randomUUID(),
        createdAt: now(),
        message: "自动收尾失败",
        errorEnvelope: {
          category: "timeout",
          source: "upstream",
          redactedText: "上游超时",
          action: "retry",
          retryable: true,
          callId: randomUUID(),
          turnId: randomUUID(),
        },
      });
      db.update(thread.threadId, { status: "idle" });
      const retryOf = { itemId: failedCloseoutItemId };
      expect(await engine.itemsAsync(thread.threadId)).toContainEqual(expect.objectContaining({
        threadId: thread.threadId, itemId: failedCloseoutItemId, text: closeoutText, createdBy: "harness_closeout_auto",
      }));
      expect(() => engine.sendMessage(thread.threadId, {
        requestId: randomUUID(),
        text: `${closeoutText}（已篡改）`,
        retryOf,
      })).toThrow(/自动收尾重试不可修改原文/);

      const retryRequestId = randomUUID();
      const retried = engine.sendMessage(thread.threadId, {
        requestId: retryRequestId,
        text: closeoutText,
        retryOf,
      });
      const retryItem = store.read(thread.threadId).find(
        (item) => item.type === "user" && item.itemId === retryRequestId,
      );
      const identity = { threadId: thread.threadId, text: closeoutText, creationSource: "bot", createdBy: "harness_closeout_auto", retryOf };
      expect(retryItem).toMatchObject(identity);
      expect(await engine.itemsAsync(thread.threadId)).toContainEqual(expect.objectContaining({
        ...identity, itemId: retryRequestId,
      }));
      expect(retried.thread.lastActivityAt).toBe(oldIso);
      expect(db.thread(thread.threadId).lastActivityAt).toBe(oldIso);
      const row = { t: { ...db.thread(thread.threadId), status: "idle" as const }, nodeOnline: true };
      if (production) expect(filterRecentSidebarRows([row], Date.now())).toHaveLength(1);
      expect(filterRecentSidebarRows([row], Date.parse(oldIso) + 49 * 3600_000)).toHaveLength(0);
      if (!production) expect(filterRecentSidebarRows([row], Date.parse("2026-12-17T00:00:00.000Z"))).toHaveLength(0);

      // 3) Normal user turn via dispatchTurn MUST advance lastActivityAt
      const normalAfter = dispatchTurn(
        host,
        thread.threadId,
        {
          requestId: randomUUID(),
          text: "用户正常发消息",
          creationSource: "user",
        },
        randomUUID(),
        true,
      );
      expect(normalAfter.lastActivityAt).not.toBe(oldIso);
      expect(Date.parse(normalAfter.lastActivityAt)).toBeGreaterThan(Date.parse(oldIso));
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });
});

// ============================================================================
// 4. 共用 Harness 四态识别 (harnessDetector + harnessTemplates)
// ============================================================================
describe("4. Shared Harness 4-state recognition, syn-v2 layout check, 0-write & add-only guarantees", () => {
  it("covers all 4 recognition states (unused, unbound_detected, bound, partial_missing) and matches syn-v2 layout to single best candidate 'sw'", () => {
    const dataDir = makeTempDir("syn-w3b2-harness-data-");
    const unusedDir = makeTempDir("syn-w3b2-harness-unused-");
    const synLikeDir = makeTempDir("syn-w3b2-harness-synlike-");

    // Create syn-v2-like directory: AGENTS.md + docs/harness/plan.md + sw dirs, NO .harness/manifest.json
    fs.writeFileSync(path.join(synLikeDir, "AGENTS.md"), "# AGENTS\n", "utf8");
    fs.mkdirSync(path.join(synLikeDir, "docs", "harness", "leaves"), { recursive: true });
    fs.mkdirSync(path.join(synLikeDir, "docs", "harness", "done"), { recursive: true });
    fs.mkdirSync(path.join(synLikeDir, "docs", "harness", "stages"), { recursive: true });
    fs.mkdirSync(path.join(synLikeDir, "docs", "harness", "handoffs"), { recursive: true });
    fs.mkdirSync(path.join(synLikeDir, "docs", "harness", "next"), { recursive: true });
    fs.writeFileSync(path.join(synLikeDir, "docs", "harness", "plan.md"), "# 计划\n", "utf8");
    fs.writeFileSync(path.join(synLikeDir, "docs", "harness", "ideas.md"), "# 想法\n", "utf8");
    fs.writeFileSync(path.join(synLikeDir, "docs", "harness", "MISTAKES.md"), "# 错题本\n", "utf8");
    expect(fs.existsSync(path.join(synLikeDir, ".harness", "manifest.json"))).toBe(false);

    // State 1: unused
    const unusedInspect = inspectHarnessDirectory(dataDir, [], { cwd: unusedDir });
    expect(unusedInspect.recognitionState).toBe("unused");
    expect(unusedInspect.candidateTemplateIds).toEqual([]);
    expect(unusedInspect.existingBinding).toBeNull();
    expect(unusedInspect.hasReadablePlan).toBe(false);

    // State 2: unbound_detected on syn-v2-like dir (no .harness/manifest.json)
    const beforeSynLike = snapshotTree(synLikeDir);
    const beforeData = snapshotTree(dataDir);
    const synLikeInspect = inspectHarnessDirectory(dataDir, [], { cwd: synLikeDir });
    expect(synLikeInspect.recognitionState).toBe("unbound_detected");
    expect(synLikeInspect.candidateTemplateIds).toEqual(["sw"]);
    expect(synLikeInspect.hasReadablePlan).toBe(true);
    expect(synLikeInspect.existingBinding).toBeNull(); // never guesses version or auto-binds
    // Zero disk writes to target project OR dataDir!
    expect(snapshotTree(synLikeDir)).toEqual(beforeSynLike);
    expect(snapshotTree(dataDir)).toEqual(beforeData);

    // Also test against the REAL syn-v2 repo root (pure read-only with isolated fresh dataDir)
    const realRepoDataDir = makeTempDir("syn-w3b2-real-repo-data-");
    const realRepoInspect = inspectHarnessDirectory(realRepoDataDir, [], { cwd: process.cwd() });
    expect(realRepoInspect.recognitionState).toBe("unbound_detected");
    expect(realRepoInspect.candidateTemplateIds).toEqual(["sw"]);
    expect(realRepoInspect.hasReadablePlan).toBe(true);
    expect(realRepoInspect.existingBinding).toBeNull();
    expect(snapshotTree(realRepoDataDir)).toEqual({});

    // Direct detector helpers
    const scan = scanHarnessDirectory(synLikeDir, { templates: listHarnessTemplates(dataDir) });
    expect(selectBestCandidateTemplateIds(scan, listHarnessTemplates(dataDir))).toEqual(["sw"]);
    expect(deriveHarnessRecognitionState({ hasValidBinding: true, missingCount: 0, typeMismatchCount: 0, hasHarnessContent: true })).toBe("bound");
    expect(deriveHarnessRecognitionState({ hasValidBinding: true, missingCount: 1, typeMismatchCount: 0, hasHarnessContent: true })).toBe("partial_missing");
    expect(deriveHarnessRecognitionState({ hasValidBinding: false, missingCount: 0, typeMismatchCount: 0, hasHarnessContent: true })).toBe("unbound_detected");
    expect(deriveHarnessRecognitionState({ hasValidBinding: false, missingCount: 0, typeMismatchCount: 0, hasHarnessContent: false })).toBe("unused");

    // bindProjectHarnessTemplate: bind-only makes ZERO writes to project directory
    const project = { projectId: "proj-synlike", name: "SynLike", cwd: synLikeDir };
    const boundV11 = bindProjectHarnessTemplate(dataDir, project, { templateId: "sw", version: "1.1" });
    // Zero writes to project directory!
    expect(snapshotTree(synLikeDir)).toEqual(beforeSynLike);
    // State 3: partial_missing (sw v1.1 expects VERIFY.md & discussions/ which are absent)
    expect(boundV11.recognitionState).toBe("partial_missing");
    expect(boundV11.status).toBe("missing_items");
    expect(boundV11.missingRelPaths).toContain("docs/harness/VERIFY.md");
    expect(boundV11.missingRelPaths).toContain("docs/harness/discussions");

    // State 4: bound (after apply fills only missing items)
    const customPlan = "# 我的自定义主计划\n\nCUSTOM_SENTINEL_NEVER_OVERWRITE\n";
    fs.writeFileSync(path.join(synLikeDir, "docs", "harness", "plan.md"), customPlan, "utf8");
    const preview = previewProjectHarnessTemplate(dataDir, project, { templateId: "sw", version: "1.1" });
    expect(preview.add.map((x) => x.relPath)).toEqual(
      expect.arrayContaining(["docs/harness/VERIFY.md", "docs/harness/discussions"]),
    );
    expect(preview.keep.map((x) => x.relPath)).toContain("docs/harness/plan.md");

    const applied = applyProjectHarnessTemplate(dataDir, project, {
      templateId: "sw",
      version: "1.1",
      confirmAddOnly: true,
      expectedCreateRelPaths: preview.add.map((x) => x.relPath),
    });
    expect(applied.applied).toBe(true);
    expect(applied.createdRelPaths).toContain("docs/harness/VERIFY.md");
    expect(applied.keptRelPaths).toContain("docs/harness/plan.md");
    expect(applied.createdRelPaths).not.toContain("docs/harness/plan.md");
    // Existing plan.md MUST remain byte-for-byte untouched!
    expect(fs.readFileSync(path.join(synLikeDir, "docs", "harness", "plan.md"), "utf8")).toBe(customPlan);

    const alignedAfter = getProjectHarnessTemplateAlignment(dataDir, project);
    expect(alignedAfter.recognitionState).toBe("bound");
    expect(alignedAfter.status).toBe("aligned");
    expect(alignedAfter.missingRelPaths).toEqual([]);
  });
});

// ============================================================================
// 5. 浏览器默认 Google 全路径 (browserHomeUrl + BrowserManager)
// ============================================================================
describe("5. Browser default Google home URL across all paths (browserHomeUrl + BrowserManager)", () => {
  it("resolves default Google, respects explicit SYN_BROWSER_DEFAULT_HOME_URL='about:blank' & user URLs, and blocks transient errors from dirtying saved URL", () => {
    expect(DEFAULT_BROWSER_HOME_URL).toBe("https://www.google.com");

    // Default & env override & forbidden policy fallback
    expect(resolveEffectiveDefaultHomeUrl(undefined, undefined)).toBe("https://www.google.com");
    expect(resolveEffectiveDefaultHomeUrl("", "")).toBe("https://www.google.com");
    expect(resolveEffectiveDefaultHomeUrl(undefined, "about:blank")).toBe("about:blank");
    expect(resolveEffectiveDefaultHomeUrl("https://news.ycombinator.com", undefined)).toBe("https://news.ycombinator.com/");
    expect(resolveEffectiveDefaultHomeUrl("file:///etc/passwd", undefined)).toBe("https://www.google.com");

    // Migrate old spaces.json: about:blank & empty -> Google, user URL preserved
    const baseSpaces: BrowserSpace[] = [
      { spaceId: "s1", name: "默认", partition: "persist:syn-browser-s1", createdAt: makeIso(0), updatedAt: makeIso(0), currentUrl: "about:blank", isDefault: true },
      { spaceId: "s2", name: "空串", partition: "persist:syn-browser-s2", createdAt: makeIso(1), updatedAt: makeIso(1), currentUrl: "   " },
      { spaceId: "s3", name: "手动", partition: "persist:syn-browser-s3", createdAt: makeIso(2), updatedAt: makeIso(2), currentUrl: "https://github.com/syn" },
    ];
    const migrated = migratePersistedSpacesHomeUrl(baseSpaces, DEFAULT_BROWSER_HOME_URL);
    expect(migrated.migrated).toBe(true);
    expect(migrated.spaces.map((s) => s.currentUrl)).toEqual([
      "https://www.google.com",
      "https://www.google.com",
      "https://github.com/syn",
    ]);

    // When defaultHomeUrl is explicitly about:blank, migration stays a no-op
    const keepBlank = migratePersistedSpacesHomeUrl(baseSpaces, "about:blank");
    expect(keepBlank.migrated).toBe(false);
    expect(keepBlank.spaces[0]?.currentUrl).toBe("about:blank");

    // Transient timeout / chrome-error:// / about:blank NEVER dirty persisted URL when not explicitly blank
    expect(shouldPersistSyncedUrl("chrome-error://chromewebdata/", false)).toBe(false);
    expect(shouldPersistSyncedUrl("about:blank", false)).toBe(false);
    expect(shouldPersistSyncedUrl("", false)).toBe(false);
    expect(shouldPersistSyncedUrl("https://example.com/page", false)).toBe(true);

    expect(resolveSyncedSpaceUrl("chrome-error://chromewebdata/", false)).toEqual({
      ignoreEvent: true,
      clearExplicitBlank: false,
    });
    expect(resolveSyncedSpaceUrl("about:blank", false)).toEqual({
      ignoreEvent: true,
      clearExplicitBlank: false,
    });
    expect(resolveSyncedSpaceUrl("https://example.com/ok", false)).toEqual({
      ignoreEvent: false,
      effectiveUrl: "https://example.com/ok",
      clearExplicitBlank: true,
    });

    // Visible URL falls back to saved URL or default Google rather than exposing chrome-error/about:blank
    expect(resolveVisibleSpaceUrl("chrome-error://chromewebdata/", "https://docs.syn.dev", DEFAULT_BROWSER_HOME_URL, false)).toBe("https://docs.syn.dev");
    expect(resolveVisibleSpaceUrl("about:blank", "https://docs.syn.dev", DEFAULT_BROWSER_HOME_URL, false)).toBe("https://docs.syn.dev");
    expect(resolveVisibleSpaceUrl("about:blank", undefined, DEFAULT_BROWSER_HOME_URL, false)).toBe("https://www.google.com");

    // Explicit blank allowance
    expect(resolveInitialViewTargetUrl(undefined, DEFAULT_BROWSER_HOME_URL, false)).toBe("https://www.google.com");
    expect(resolveInitialViewTargetUrl(undefined, DEFAULT_BROWSER_HOME_URL, true)).toBe("about:blank");
    expect(resolveVisibleSpaceUrl("about:blank", undefined, DEFAULT_BROWSER_HOME_URL, true)).toBe("about:blank");
    expect(resolveVisibleSpaceUrl("chrome-error://chromewebdata/", "about:blank", DEFAULT_BROWSER_HOME_URL, true)).toBe("about:blank");
    expect(shouldPersistSyncedUrl("about:blank", true)).toBe(true);
  });

  it("BrowserManager cold start, old spaces.json auto-migration, new space creation, and SYN_BROWSER_DEFAULT_HOME_URL='about:blank'", async () => {
    const prevEnv = process.env.SYN_BROWSER_DEFAULT_HOME_URL;
    delete process.env.SYN_BROWSER_DEFAULT_HOME_URL;
    try {
      // 1) Old spaces.json with about:blank & empty string auto-migrates to Google while preserving user URL
      const dir1 = makeTempDir("syn-w3b2-browser-mig-");
      const spacesPath = path.join(dir1, "browser", "spaces.json");
      fs.mkdirSync(path.dirname(spacesPath), { recursive: true });
      fs.writeFileSync(
        spacesPath,
        JSON.stringify({
          activeSpaceId: "default",
          spaces: [
            { spaceId: "default", name: "默认", partition: "persist:syn-browser-default", createdAt: makeIso(0), updatedAt: makeIso(0), currentUrl: "about:blank", isDefault: true },
            { spaceId: "work", name: "工作", partition: "persist:syn-browser-work", createdAt: makeIso(1), updatedAt: makeIso(1), currentUrl: "https://example.org/work" },
          ],
        }),
        "utf8",
      );

      const mgr1 = new BrowserEngineManager({ dataDir: dir1 });
      try {
        await mgr1.ensureSpacesLoaded();
        const st = mgr1.getState();
        expect(st.url).toBe("https://www.google.com");
        expect(st.spaces.find((s) => s.spaceId === "default")?.currentUrl).toBe("https://www.google.com");
        expect(st.spaces.find((s) => s.spaceId === "work")?.currentUrl).toBe("https://example.org/work");

        // Creating a new Space defaults to Google
        const afterCreate = await mgr1.createSpace("调研空间");
        const created = afterCreate.spaces.find((s) => s.name === "调研空间");
        expect(created?.currentUrl).toBe("https://www.google.com");
        expect(afterCreate.url).toBe("https://www.google.com");

        // Transient chrome-error:// or about:blank event during syncSpaceMetadata never dirties a saved URL
        const workBefore = mgr1.getState().spaces.find((s) => s.spaceId === "work")?.currentUrl;
        expect(workBefore).toBe("https://example.org/work");
        (mgr1 as unknown as { syncSpaceMetadata: (id: string, url?: string, title?: string) => void }).syncSpaceMetadata(
          "work",
          "chrome-error://chromewebdata/",
          "Load Failed",
        );
        (mgr1 as unknown as { syncSpaceMetadata: (id: string, url?: string, title?: string) => void }).syncSpaceMetadata(
          "work",
          "about:blank",
          "",
        );
        expect(mgr1.getState().spaces.find((s) => s.spaceId === "work")?.currentUrl).toBe("https://example.org/work");
      } finally {
        await mgr1.dispose();
      }

      // 2) Cold start with SYN_BROWSER_DEFAULT_HOME_URL="about:blank" respects about:blank
      process.env.SYN_BROWSER_DEFAULT_HOME_URL = "about:blank";
      const dir2 = makeTempDir("syn-w3b2-browser-blank-");
      const mgr2 = new BrowserEngineManager({ dataDir: dir2 });
      try {
        await mgr2.ensureSpacesLoaded();
        expect(mgr2.getState().url).toBe("about:blank");
        const afterCreate = await mgr2.createSpace("空白空间");
        expect(afterCreate.spaces.find((s) => s.name === "空白空间")?.currentUrl).toBe("about:blank");
      } finally {
        await mgr2.dispose();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.SYN_BROWSER_DEFAULT_HOME_URL;
      else process.env.SYN_BROWSER_DEFAULT_HOME_URL = prevEnv;
    }
  });
});

// ============================================================================
// 6. 上下文状态机 (contextUsageState)
// ============================================================================
describe("6. Context usage state machine (measured, estimated, awaiting_update invalidation)", () => {
  it("distinguishes measured vs estimated windows and invalidates cleanly on model_switched / compacted / reconnected without reusing old percentages", () => {
    const thread = makeThreadRecord({
      threadId: "t-ctx",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      usageUsed: null,
      usageSize: null,
    });
    const metaRuntime: Record<string, unknown> = {};
    const emitted: WsEventPayload[] = [];
    const updates: Array<Partial<ThreadRecord>> = [];

    const host = {
      db: { thread: () => thread },
      sessions: new Map(),
      lookup: () => ({
        id: "claude",
        models: [
          { modelId: "custom-big-model", contextWindow: 512_000 },
          { modelId: "claude-opus-4-6" },
        ],
      }),
      meta: {
        runtime: (_tid: string, patch: Record<string, unknown>) => {
          Object.assign(metaRuntime, patch);
          return { ...metaRuntime };
        },
      },
      update: (_tid: string, patch: Partial<ThreadRecord>) => {
        Object.assign(thread, patch);
        updates.push(patch);
        return thread;
      },
      bus: { emit: (e: WsEventPayload) => emitted.push(e) },
    } as unknown as EngineHost;

    // 1) Measured report (both used & size)
    const measured = recordMeasuredContextUsage(host, "t-ctx", { used: 60_000, size: 200_000 });
    expect(measured).toMatchObject({ status: "measured", used: 60_000, size: 200_000, modelId: "claude-opus-4-6" });
    expect(thread.usageUsed).toBe(60_000);
    expect(thread.usageSize).toBe(200_000);

    // 2) Estimated report (missing size, inferred from catalog or known pattern)
    expect(inferKnownModelContextWindow(host, thread, "custom-big-model")).toBe(512_000);
    expect(inferKnownModelContextWindow(host, thread, "gemini-2.5-pro")).toBe(1_000_000);
    expect(inferKnownModelContextWindow(host, thread, "gpt-5-codex")).toBe(400_000);
    expect(inferKnownModelContextWindow(host, thread, "unknown-mystery-model")).toBeNull();

    const estimated = recordMeasuredContextUsage(host, "t-ctx", { used: 50_000, size: null, modelId: "claude-opus-4-6" });
    expect(estimated).toMatchObject({ status: "estimated", used: 50_000, size: 200_000, modelId: "claude-opus-4-6" });
    expect(thread.usageUsed).toBe(50_000);
    // 原始 thread.usageSize 绝不伪造/借用未实报分母（守住 m54.backend 契约），仅 contextUsage 携带估算窗口
    expect(thread.usageSize).toBeNull();

    // Unknown window without size stays measured with size: null
    expect(buildMeasuredContextUsage({ used: 12_000, size: null, modelId: "mystery", inferredWindow: null })).toMatchObject({
      status: "measured",
      used: 12_000,
      size: null,
    });

    // 3) Invalidate on model_switched, compacted, reconnected -> clears old numbers, sets awaiting_update
    for (const [reason, nextModel] of [
      ["model_switched", "gemini-2.5-pro"],
      ["compacted", undefined],
      ["reconnected", undefined],
    ] as const) {
      // Seed non-null usage first to ensure every invalidation clears it
      recordMeasuredContextUsage(host, "t-ctx", { used: 80_000, size: 200_000 });
      expect(thread.usageUsed).toBe(80_000);

      const inv = invalidateContextUsage(host, "t-ctx", reason, nextModel);
      expect(inv).toMatchObject({
        status: "awaiting_update",
        used: null,
        size: null,
        reason,
        modelId: nextModel ?? "claude-opus-4-6",
      });
      expect(thread.usageUsed).toBeNull();
      expect(thread.usageSize).toBeNull();
      const lastUsageEvent = [...emitted].reverse().find((e) => e.type === "usage-update");
      expect(lastUsageEvent).toEqual({
        type: "usage-update",
        threadId: "t-ctx",
        usageUsed: null,
        usageSize: null,
      });
    }
    expect(updates.length).toBeGreaterThanOrEqual(6);
  });
});

// ============================================================================
// 7. projectPlanMarkdown.ts 词表扩展
// ============================================================================
describe("7. projectPlanMarkdown expanded Chinese todo status vocabulary", () => {
  it("maps [进行中]/[施工中] to in_progress and [待验收]/[验收中] to pending_verify alongside standard tokens", () => {
    const markdown = [
      "# 项目计划",
      "",
      "## 待办清单",
      "- [进行中] 对话快速尾读接缝 #wave3 | 2026-12-17",
      "- [施工中] 浏览器默认主页迁移 | 出处：docs/harness/plan.md",
      "- [在做] 原有在做词条",
      "- [待验收] 统一状态灯与横幅验证 [等你验]",
      "- [验收中] 右栏项目面板联动复核 | 2026-12-17",
      "- [待验] 原有待验词条",
      "- [待办] 后续优化项",
      "- [完成] 已关闭里程碑",
    ].join("\n");

    const parsed = parseProjectTodoList(markdown);
    expect(parsed.map((item) => [item.title, item.status])).toEqual([
      ["对话快速尾读接缝", "in_progress"],
      ["浏览器默认主页迁移", "in_progress"],
      ["原有在做词条", "in_progress"],
      ["统一状态灯与横幅验证", "pending_verify"],
      ["右栏项目面板联动复核", "pending_verify"],
      ["原有待验词条", "pending_verify"],
      ["后续优化项", "todo"],
      ["已关闭里程碑", "done"],
    ]);
    expect(parsed[0]?.tags).toEqual(["wave3"]);
    expect(parsed[0]?.date).toBe("2026-12-17");
    expect(parsed[3]?.waitingKind).toBe("verify");
    expect(parsed[3]?.waitingLabel).toBe("等你验");
  });
});

// ============================================================================
// 8. R1 跨厂商独立复核反例回归（B1 / B4 / B8）
// ============================================================================
describe("8. Wave 3 Batch 2 R1 counterexample regressions (B1 tail-skip, B4 cancel-auto-resume queue, B8 staggered & no-preamble command wait)", () => {
  it("B1: fast tail reader does not skip intermediate history when a tool_call start precedes the tail chunk by 80+ items", async () => {
    const root = makeTempDir("syn-w3b2-b1-");
    const store = new TranscriptStore(root);
    const tid = "t-b1-delayed-tool";
    let seq = 0;

    // Pad >260KB before the delayed tool so file qualifies for fastTail (>256KB)
    for (let i = 0; i < 40; i++) {
      store.append(makeUserItem(tid, `pad-u-${i}`, "P".repeat(4000), seq++));
      store.append(makeAssistantItem(tid, `pad-a-${i}`, "Q".repeat(4000), seq++));
    }
    // Tool T starts, then >260KB padding + 80 other items happen, Tool T gets TWO delayed updates (in_progress + completed), then 49 more items
    store.append(makeToolItem(tid, "tool-delayed-T", "tc-T", "长命令 T", "in_progress", seq++));
    for (let i = 0; i < 80; i++) {
      store.append(makeUserItem(tid, `mid-u-${i}`, `中间消息 ${i} ` + "M".repeat(3500), seq++));
    }
    const upd1 = makeToolItem(tid, "tool-delayed-T", "tc-T", "长命令 T（进度）", "in_progress", seq++);
    upd1.createdAt = makeIso(80); // original creation timestamp preserved by buildToolCallItem
    store.append(upd1);
    const upd2 = makeToolItem(tid, "tool-delayed-T", "tc-T", "长命令 T", "completed", seq++, { stdout: "done" });
    upd2.createdAt = makeIso(80);
    store.append(upd2);
    for (let i = 0; i < 49; i++) {
      store.append(makeAssistantItem(tid, `tail-a-${i}`, `尾部消息 ${i} ` + "T".repeat(200), seq++));
    }

    const full = await store.readWithMetaAsync(tid);
    const coldStore = new TranscriptStore(root);
    const fast = await coldStore.readTailFastAsync(tid, 50);
    const tailItems = fast.usedFastPath ? fast.items : full.items.slice(-50);
    // Tail 50 MUST match full.items.slice(-50) 1-to-1 (tool-delayed-T collapsed at its first occurrence, NOT at the tail!)
    expect(tailItems.map((x) => x.itemId)).toEqual(full.items.slice(-50).map((x) => x.itemId));
    expect(tailItems.some((x) => x.itemId === "tool-delayed-T")).toBe(false);
    expect(tailItems[0]?.itemId).toBe("mid-u-79");
  });

  it("B8: projects background wait for no-preamble long commands and chains timers for staggered concurrent commands", () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
    vi.setSystemTime(t0);

    const tid = "t-b8-stagger";
    const thread = {
      threadId: tid,
      projectId: "p-b8",
      entryId: "codex",
      modelId: "gpt-6.3-astra",
      title: "B8 错峰命令",
      status: "running" as const,
      archived: false,
      queuedCount: 0,
      originKind: "user" as const,
      createdAt: makeIso(0),
      updatedAt: makeIso(0),
      lastActivityAt: makeIso(0),
    };
    const tools = new Map<string, any>();
    const liveTurn = {
      turnId: "turn-b8",
      prompt: "run",
      start: t0,
      tools,
      lastVisibleOutputAt: 0, // NO preamble text emitted before tool call!
      lastStreamActivityAt: 0,
      streamingOutput: false,
      internal: false,
    };
    const host: any = {
      isDisposed: () => false,
      db: { thread: () => thread, threads: () => [thread] },
      meta: { read: () => ({ threads: {} }), runtime: vi.fn((_id: string, patch: any) => patch) },
      sessions: new Map([[tid, { turn: liveTurn }]]),
      bus: { emit: vi.fn() },
      emitThreadState: vi.fn(),
      busy: () => true,
    };

    // Command 1 starts at t0 (no preamble text)
    const cmd1 = makeToolItem(tid, "it-c1", "tc-1", "命令 1", "in_progress", 0);
    cmd1.createdAt = new Date(t0).toISOString();
    tools.set("tc-1", cmd1);
    noteTurnToolLifecycle(host, tid, liveTurn as any, cmd1);
    expect(projectThreadBackgroundWait(host, thread, { threads: {} }).count).toBe(0);

    // Command 2 starts 500ms later
    vi.advanceTimersByTime(500);
    const cmd2 = makeToolItem(tid, "it-c2", "tc-2", "命令 2", "in_progress", 1);
    cmd2.createdAt = new Date(t0 + 500).toISOString();
    tools.set("tc-2", cmd2);
    noteTurnToolLifecycle(host, tid, liveTurn as any, cmd2);

    // At t0 + 1500ms: command 1 matures -> count = 1, AND timer for command 2 (+500ms) is still scheduled!
    vi.advanceTimersByTime(1000);
    expect(projectThreadBackgroundWait(host, thread, { threads: {} }).count).toBe(1);

    // At t0 + 2000ms: command 2 matures automatically via chained timer -> count = 2!
    vi.advanceTimersByTime(500);
    expect(projectThreadBackgroundWait(host, thread, { threads: {} }).count).toBe(2);
    const lastRuntimePatch = host.meta.runtime.mock.calls.at(-1)?.[1];
    expect(lastRuntimePatch?.backgroundWait?.count).toBe(2);
  });

  it("B4 & B5: cancelling auto-resume preserves queued messages without zero-flicker, while explicit cancel(id, false) clears queue", async () => {
    const root = makeTempDir("syn-w3b2-b4b5-");
    const db = new IndexDb(root);
    const store = new TranscriptStore(root);
    const bus = new EventBus(() => {});
    const engine = new AcpEngine(
      db,
      store,
      bus,
      root,
      [],
      () => {
        throw new Error("B4/B5 cancel test should not launch an agent");
      },
      () => {},
    );
    try {
      const proj = db.createProject("local", "B4B5", root);
      const t = db.createThread(proj.projectId, "mock", "队列测试");
      const q1 = { req: { requestId: "req-1", text: "排队指令 1" }, runId: "run-1" };
      const q2 = { req: { requestId: "req-2", text: "排队指令 2" }, runId: "run-2" };
      (engine as any).queues.set(t.threadId, [q1, q2]);
      db.update(t.threadId, { queuedCount: 2, status: "running" });

      // Default cancel (user Stop) preserves queue intact
      await engine.cancel(t.threadId);
      expect(engine.queuedMessages(t.threadId).map((m) => m.requestId)).toEqual(["req-1", "req-2"]);
      expect(db.thread(t.threadId).queuedCount).toBe(2);

      // Explicit cancel(id, false) (used by delete thread / delete project) clears queue & upgrade blocker
      await engine.cancel(t.threadId, false);
      expect(engine.queuedMessages(t.threadId)).toEqual([]);
      expect(db.thread(t.threadId).queuedCount).toBe(0);
      expect(engine.upgradeBlockers()).not.toContain("有排队消息");
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });

  it("B6 & B7: apply preflights conflicts with 0 partial writes, rejects unpreviewed items, and bind isolates symlink failures without poisoning alignments", () => {
    const dataDir = makeTempDir("syn-w3b2-b6b7-data-");
    const conflictProj = makeTempDir("syn-w3b2-b6b7-conflict-");
    const symlinkProj = makeTempDir("syn-w3b2-b6b7-sym-");
    const goodProj = makeTempDir("syn-w3b2-b6b7-good-");

    // B6a: Create a late type_mismatch (file where docs/harness/handoffs dir is expected) and verify 0 partial writes
    fs.mkdirSync(path.join(conflictProj, "docs", "harness"), { recursive: true });
    fs.writeFileSync(path.join(conflictProj, "docs", "harness", "handoffs"), "not a dir", "utf8");
    const tpl = listHarnessTemplates(dataDir)[0]!;
    expect(() =>
      applyProjectHarnessTemplate(
        dataDir,
        { projectId: "p-conflict", name: "冲突项目", cwd: conflictProj },
        { templateId: tpl.templateId, confirmAddOnly: true, expectedCreateRelPaths: [] },
      ),
    ).toThrow(/类型与模板冲突/);
    // Earlier items like docs/harness/plan.md MUST NOT have been written before the conflict!
    expect(fs.existsSync(path.join(conflictProj, "docs", "harness", "plan.md"))).toBe(false);

    // B6b: expectedCreateRelPaths missing (omitted) -> schema rejects with 0 writes
    expect(() =>
      applyProjectHarnessTemplate(
        dataDir,
        { projectId: "p-good", name: "正常项目", cwd: goodProj },
        { templateId: tpl.templateId, confirmAddOnly: true } as any,
      ),
    ).toThrow();
    expect(fs.existsSync(path.join(goodProj, "docs", "harness", "plan.md"))).toBe(false);

    // B6c: expectedCreateRelPaths mismatch -> 409 with 0 writes
    expect(() =>
      applyProjectHarnessTemplate(
        dataDir,
        { projectId: "p-good", name: "正常项目", cwd: goodProj },
        {
          templateId: tpl.templateId,
          confirmAddOnly: true,
          expectedCreateRelPaths: ["docs/harness"],
        },
      ),
    ).toThrow(/未预览的缺失项/);
    expect(fs.existsSync(path.join(goodProj, "docs", "harness", "plan.md"))).toBe(false);

    // B6d: installing v1.0 when newer v1.1 VERIFY.md is a symlink rejects BEFORE writing any file or alignment
    const v10SymProj = makeTempDir("syn-w3b2-b6-v10sym-");
    const extFile = path.join(makeTempDir("syn-w3b2-b6-ext-"), "VERIFY.md");
    fs.writeFileSync(extFile, "ext", "utf8");
    fs.mkdirSync(path.join(v10SymProj, "docs", "harness"), { recursive: true });
    fs.symlinkSync(extFile, path.join(v10SymProj, "docs", "harness", "VERIFY.md"));
    const prev10 = previewProjectHarnessTemplate(dataDir, { projectId: "p-v10-sym", name: "旧版软链", cwd: v10SymProj }, { templateId: "sw", version: "1.0" });
    expect(() =>
      applyProjectHarnessTemplate(
        dataDir,
        { projectId: "p-v10-sym", name: "旧版软链", cwd: v10SymProj },
        { templateId: "sw", version: "1.0", confirmAddOnly: true, expectedCreateRelPaths: prev10.add.map((i) => i.relPath) },
      ),
    ).toThrow();
    expect(fs.existsSync(path.join(v10SymProj, "docs", "harness", "plan.md"))).toBe(false);

    // B2: EventBus streaming redactor holdback ("tests" -> "。") never duplicates trailing char in snapshot+replay
    const receivedFrames: Array<{ seq: number; delta: string }> = [];
    const b2Bus = new EventBus((frame) => {
      if (frame.event.type === "assistant-delta") receivedFrames.push({ seq: frame.seq, delta: frame.event.delta });
    });
    b2Bus.emit({ type: "assistant-delta", threadId: "t-b2", itemId: "a-1", delta: "tests" });
    const snapText = b2Bus.publishedStreamText("assistant", "t-b2", "a-1") ?? "";
    const snapSeq = b2Bus.seq;
    b2Bus.emit({ type: "assistant-delta", threadId: "t-b2", itemId: "a-1", delta: "。" });
    const replayed = snapText + receivedFrames.filter((f) => f.seq > snapSeq).map((f) => f.delta).join("");
    expect(replayed).toBe("tests。");

    // B7: Symlink inside docs/harness/handoffs fails bind BEFORE writing alignments.json, and list isolates errors
    const externalDir = makeTempDir("syn-w3b2-b7-ext-");
    fs.mkdirSync(path.join(symlinkProj, "docs", "harness"), { recursive: true });
    fs.writeFileSync(path.join(symlinkProj, "docs", "harness", "plan.md"), "# Plan\n", "utf8");
    fs.symlinkSync(externalDir, path.join(symlinkProj, "docs", "harness", "handoffs"));
    expect(() =>
      bindProjectHarnessTemplate(
        dataDir,
        { projectId: "p-sym", name: "软链项目", cwd: symlinkProj },
        { templateId: tpl.templateId },
      ),
    ).toThrow();
    // Listing alignments for both projects still succeeds and returns goodProj cleanly
    const listed = listHarnessProjectAlignments(dataDir, [
      { projectId: "p-sym", name: "软链项目", cwd: symlinkProj },
      { projectId: "p-good", name: "正常项目", cwd: goodProj },
    ]);
    expect(listed.length).toBe(2);
    expect(listed.find((a) => a.projectId === "p-good")?.status).toBe("uninstalled");
  });
});
