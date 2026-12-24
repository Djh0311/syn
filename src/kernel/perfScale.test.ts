import { describe as suite, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { IndexDb } from "./db";
import { AcpEngine } from "./acpEngine";
import { EventBus } from "./eventBus";
import { TranscriptStore } from "./transcriptStore";
import { entries, describe } from "./acpEntries";
import { ledgerReport } from "./usage/turnLedger";
import { readRequestLedger } from "./usage/requestLedger";
import { MarkdownStore } from "./memory/markdownStore";
import { RenewalStore } from "./memory/renewals";
import { runDoctorChecks } from "./doctor";
import { startKernel } from "./server";
import { ReadModelIndex } from "./domains/readModelIndex";
import { SessionHistoryStore } from "./sessionHistoryStore";

suite("perf1b scale benchmark", () => {
  it("keeps ReadModelIndex <2ms and kernel EventLoop P99 <30ms under 150-thread / 250-turn / 5.47MB shadow scale", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "syn-perf1b-"));
    const prevMagpie = process.env.MAGPIE_CONFIG_DIR;
    try {
      const dataDir = path.join(tmp, "data");
      const magpieDir = path.join(tmp, "magpie");
      const kbDir = path.join(tmp, "kb");
      fs.mkdirSync(path.join(dataDir, "threads"), { recursive: true });
      fs.mkdirSync(path.join(dataDir, "modules/usage"), { recursive: true });
      fs.mkdirSync(path.join(dataDir, "account-gateway"), { recursive: true });
      fs.mkdirSync(path.join(magpieDir, "official-agy"), { recursive: true });
      fs.mkdirSync(kbDir, { recursive: true });

      const sessionAccounts: Record<string, string> = {};
      for (let i = 0; i < 150; i++) {
        sessionAccounts[`acp-sess-${i}`] = `acct-${i % 13}@example.com`;
      }
      const padEntries: Record<string, unknown> = {};
      const blob = "x".repeat(500);
      for (let i = 0; i < 9500; i++) {
        padEntries[`hist-sess-${i}-${"a".repeat(20)}`] = {
          email: `acct-${i % 13}@example.com`,
          meta: blob,
        };
      }
      const routerStatePath = path.join(magpieDir, "official-agy/router_state.json");
      fs.writeFileSync(
        routerStatePath,
        JSON.stringify({
          session_accounts: sessionAccounts,
          pool_current: { antigravity: "acct-0@example.com" },
          extra_history: padEntries,
        }),
      );
      const routerSizeMB = (fs.statSync(routerStatePath).size / (1024 * 1024)).toFixed(2);

      const db = new IndexDb(dataDir);
      const projIds: string[] = [];
      for (let p = 0; p < 5; p++) {
        const cwd = path.join(tmp, `proj-${p}`);
        fs.mkdirSync(cwd, { recursive: true });
        projIds.push(db.createProject("local", `Project ${p}`, cwd).projectId);
      }
      const threadIds: string[] = [];
      const store = new TranscriptStore(dataDir);
      for (let i = 0; i < 150; i++) {
        const t = db.createThread(projIds[i % 5], "agy", `Thread ${i}`, "claude-sonnet-4-5");
        db.update(t.threadId, { acpSessionId: `acp-sess-${i}` });
        db.sql
          .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
          .run(t.threadId, `src/file-${i}.ts`, "modify", new Date().toISOString());
        threadIds.push(t.threadId);
      }

      const bigThreadId = threadIds[0];
      const nowIso = () => new Date().toISOString();
      const transcriptLines: string[] = [];
      for (let turn = 0; turn < 250; turn++) {
        transcriptLines.push(
          JSON.stringify({
            type: "user",
            threadId: bigThreadId,
            itemId: `u-${turn}`,
            createdAt: nowIso(),
            text: `Turn ${turn} prompt text with some context ${"lorem ipsum ".repeat(8)}`,
          }),
          JSON.stringify({
            type: "assistant",
            threadId: bigThreadId,
            itemId: `a-${turn}`,
            createdAt: nowIso(),
            text: `Turn ${turn} reply text ${"dolor sit amet ".repeat(16)}`,
          }),
        );
      }
      fs.writeFileSync(path.join(dataDir, "threads", `${bigThreadId}.jsonl`), transcriptLines.join("\n") + "\n");

      const month = new Date().toISOString().slice(0, 7);
      const usageLines: string[] = [];
      for (let i = 0; i < 500; i++) {
        usageLines.push(
          JSON.stringify({
            id: `turn-${i}`,
            threadId: threadIds[i % 150],
            projectId: projIds[i % 5],
            entryId: "agy",
            model: "claude-sonnet-4-5",
            effort: null,
            provider: "antigravity",
            routeSource: "antigravity",
            account: `acct-${i % 13}@example.com`,
            accountAlias: null,
            accountWhy: "绑定",
            failoverFrom: null,
            cliVersion: null,
            accessMode: "gateway",
            status: "ok",
            durationMs: 1200,
            retryCount: 0,
            inputTokens: 1000,
            outputTokens: 500,
            cacheReadTokens: 200,
            cacheWriteTokens: 0,
            reasoningTokens: null,
            totalTokens: 1700,
            usageStatus: "measured",
            unitPrice: null,
            estimatedUsd: 0.01,
            recordedAt: nowIso(),
          }),
        );
      }
      fs.writeFileSync(path.join(dataDir, "modules/usage", `turns-${month}.jsonl`), usageLines.join("\n") + "\n");

      const renewals = new RenewalStore(new MarkdownStore(kbDir, dataDir));
      renewals.seed();

      process.env.MAGPIE_CONFIG_DIR = magpieDir;
      const bus = new EventBus(() => {});
      const catalog = entries(dataDir);
      const engine = new AcpEngine(db, store, bus, dataDir, [], (id) => catalog.get(id)!, () => {});

      function measure(label: string, iterations: number, fn: () => void) {
        const times: number[] = [];
        for (let i = 0; i < iterations; i++) {
          const t0 = performance.now();
          fn();
          times.push(performance.now() - t0);
        }
        times.sort((a, b) => a - b);
        const p99 = times[Math.min(times.length - 1, Math.floor(times.length * 0.99))];
        const max = times[times.length - 1];
        const avg = times.reduce((a, b) => a + b, 0) / times.length;
        console.log(`[BENCH] ${label}: avg=${avg.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${max.toFixed(2)}ms`);
        return { avg, p99, max };
      }

      console.log(`[BENCH] Fixture: router_state.json=${routerSizeMB}MB, 150 threads, 250-turn thread`);

      // Warm ReadModelIndex < 2ms assertion (prime once, then measure 50 repeated hits)
      const readModelIndex = new ReadModelIndex();
      let computeCount = 0;
      const computeSnapshot = () => {
        computeCount++;
        const meta = engine.meta.read();
        const global = engine.meta.safeSettings().defaultPermissionMode ?? "ask";
        return db.threads().map((t) => engine.meta.thread(t, meta, global));
      };
      readModelIndex.getOrCompute("snapshot", "local", computeSnapshot);
      const cachedThreadsBench = measure("ReadModelIndex /api/snapshot warm x50", 50, () => {
        readModelIndex.getOrCompute("snapshot", "local", computeSnapshot);
      });
      expect(computeCount).toBe(1);
      expect(cachedThreadsBench.avg).toBeLessThan(2);
      expect(cachedThreadsBench.p99).toBeLessThan(2);

      // Warm routeBinding + meta.thread x150
      const rawThreads = db.threads();
      const metaThreadBench = measure("ONLY engine.meta.thread x150 (warm)", 10, () => {
        const meta = engine.meta.read();
        const global = engine.meta.safeSettings().defaultPermissionMode ?? "ask";
        rawThreads.map((t) => engine.meta.thread(t, meta, global));
      });
      expect(metaThreadBench.avg).toBeLessThan(25);

      // Warm TranscriptStore.readWithMeta(250-turn)
      store.readWithMeta(bigThreadId);
      const transcriptBench = measure("TranscriptStore.readWithMeta(250-turn) warm x20", 20, () => {
        store.readWithMeta(bigThreadId);
      });
      expect(transcriptBench.avg).toBeLessThan(2);

      // [旧预期：ledgerRows → 新预期：readRequestLedger → 依据：波次 2 包 2B 物理删旧]
      // Warm readRequestLedger + ledgerReport + renewals.list
      renewals.list();
      readRequestLedger(dataDir, Date.now(), 31);
      const usageBench = measure("readRequestLedger + ledgerReport + renewals.list warm x10", 10, () => {
        const items = renewals.list().items;
        const rows = readRequestLedger(dataDir, Date.now(), 31).rows;
        ledgerReport(rows, items);
      });
      expect(usageBench.avg).toBeLessThan(25);

      // Non-blocking SessionHistoryStore.scan()
      const historyStore = new SessionHistoryStore(dataDir, [{ source: "syn", path: path.join(dataDir, "threads") }]);
      const hHist = monitorEventLoopDelay({ resolution: 1 });
      hHist.enable();
      await historyStore.scan();
      hHist.disable();
      console.log(
        `[BENCH] SessionHistoryStore.scan: eloop_p99=${(hHist.percentile(99) / 1e6).toFixed(2)}ms eloop_max=${(hHist.max / 1e6).toFixed(2)}ms`,
      );
      expect(hHist.percentile(99) / 1e6).toBeLessThan(30);

      await runDoctorChecks({
        dataDir,
        kernelUrl: "http://127.0.0.1:1",
        readOnly: true,
        entries: Array.from(catalog.keys(), (id) => describe(catalog.get(id)!)),
        inspectBridge: () => undefined,
        kbDir,
        fast: true,
      });

      const { readLocalCallerToken } = await import("./authStore");
      const server = await startKernel({
        dataDir,
        kbDir,
        port: 0,
        host: "127.0.0.1",
        disableAutoMagpie: true,
        entries: [],
      });
      try {
        const token = readLocalCallerToken(dataDir, "desktop") ?? "";
        const headers = { authorization: `Bearer ${token}` };
        await new Promise((r) => setTimeout(r, 300));
        const endpoints = [
          "/api/snapshot",
          `/api/threads/${bigThreadId}`,
          "/api/usage?range=30d",
          "/api/doctor?fast=1",
          "/api/ops/alerts",
        ];
        // Warmup 1 pass
        for (const ep of endpoints) {
          const r = await fetch(`${server.baseUrl}${ep}`, { headers });
          await r.arrayBuffer();
        }
        const hSrv = monitorEventLoopDelay({ resolution: 1 });
        hSrv.enable();
        for (let round = 0; round < 5; round++) {
          for (const ep of endpoints) {
            const t0 = performance.now();
            const res = await fetch(`${server.baseUrl}${ep}`, { headers });
            expect(res.status).toBe(200);
            await res.arrayBuffer();
            void t0;
          }
        }
        hSrv.disable();
        const serverP99Ms = hSrv.percentile(99) / 1e6;
        const serverMaxMs = hSrv.max / 1e6;
        console.log(`[BENCH] Server warm EventLoop p99=${serverP99Ms.toFixed(2)}ms max=${serverMaxMs.toFixed(2)}ms`);
        expect(serverP99Ms).toBeLessThan(30);
      } finally {
        await server.dispose();
      }
    } finally {
      if (prevMagpie === undefined) delete process.env.MAGPIE_CONFIG_DIR;
      else process.env.MAGPIE_CONFIG_DIR = prevMagpie;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
