// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHtmlPreviewHandler } from "../src/kernel/htmlPreview";
import { KbMirrorCoordinator } from "../src/kernel/memory/kbMirror";
import { MarkdownStore, hashContent, runKbWriteTransaction } from "../src/kernel/memory/markdownStore";
import { KbPrimaryError, type KbPrimaryClient } from "../src/kernel/memory/kbPrimary";
import { RenewalStore } from "../src/kernel/memory/renewals";
import type { KernelContext } from "../src/kernel/modules/context";
import { handle as memoryHandle } from "../src/kernel/modules/memory";
import { handle as workflowsHandle } from "../src/kernel/modules/workflows";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as wb from "../src/renderer/store/workbenchStore";
import type { RenewalItem, RenewalsPayload } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  clearResourceStore();
  vi.restoreAllMocks();
});

describe("v0.3.7 S1 w1-a: mascot builder config, clip-append, B-08 renewals & B-04 preview", () => {
  it("1. electron-builder mac config includes NSAppleEventsUsageDescription", async () => {
    const modPath = "../build/electron-builder.config.mjs";
    const mod = (await import(/* @vite-ignore */ modPath)) as {
      default: { mac?: { extendInfo?: { NSAppleEventsUsageDescription?: string } } };
    };
    expect(mod.default.mac?.extendInfo?.NSAppleEventsUsageDescription).toContain("浏览器标签页网址");
  });

  it("2. POST /api/kb/clip-append creates monthly inbox, serializes concurrent appends, and retries on 409 conflict", async () => {
    const root = makeTempDir("syn-w1a-clip-");
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const store = new MarkdownStore(dataDir, kbDir, { kbWriteMode: "sync-publish" });
    const prepareSpy = vi.spyOn(store, "prepareForWrite");
    const flushSpy = vi.spyOn(store, "flushPending");
    const publishMemory = vi.fn();

    const makeReq = (data: unknown) =>
      ({
        section: "kb",
        id: "clip-append",
        rest: [],
        method: "POST",
        data,
        url: new URL("http://127.0.0.1:18940/api/kb/clip-append"),
        auth: { caller: "desktop", tokenId: "tok-1" },
        current: () => ({ options: {} }),
      }) as unknown as Parameters<typeof memoryHandle>[1];

    const ctx = {
      memory: store,
      publishMemory,
    } as unknown as KernelContext;

    const fixedIso = "2026-12-11T10:15:00.000Z";
    const [r1, r2, r3] = await Promise.all([
      memoryHandle(ctx, makeReq({ kind: "url", url: "https://example.test/one", title: "One", date: fixedIso })),
      memoryHandle(ctx, makeReq({ kind: "text", text: "Second quote", date: fixedIso })),
      memoryHandle(ctx, makeReq({ kind: "url", url: "https://example.test/three", title: "Three", date: fixedIso })),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(prepareSpy).toHaveBeenCalledTimes(3);
    expect(flushSpy).toHaveBeenCalledTimes(3);
    expect(publishMemory).toHaveBeenCalledWith("kb-clip-append", true);

    const doc = store.readDoc("剪藏收件箱/2026-12.md");
    expect(doc.content).toContain("# 剪藏收件箱 2026-12");
    expect(doc.content).toContain("https://example.test/one");
    expect(doc.content).toContain("> Second quote");
    expect(doc.content).toContain("https://example.test/three");

    // Optimistic lock retry on transient 409 conflict
    const origApply = store.applyBatchChanges.bind(store);
    let injectedConflict = false;
    vi.spyOn(store, "applyBatchChanges").mockImplementation((files, info, approved) => {
      if (!injectedConflict) {
        injectedConflict = true;
        throw Object.assign(new Error("stale baseline"), { status: 409, code: "STALE_BASELINE" });
      }
      return origApply(files, info, approved);
    });
    const retried = await memoryHandle(ctx, makeReq({ kind: "text", text: "Retried clip", date: fixedIso }));
    expect(retried.ok).toBe(true);
    expect(injectedConflict).toBe(true);
    expect(store.readDoc("剪藏收件箱/2026-12.md").content).toContain("> Retried clip");
  });

  it("3. B-08: GET /api/renewals is SWR (<50ms) and primary renewal writes do not block on slow mirror sync", async () => {
    const root = makeTempDir("syn-w1a-b08-");
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(kbDir, ".syn-memory"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    let remoteContent: string | null = null;
    const applyMock = vi.fn(async (req: { files: Array<{ relPath: string; content: string | null; expectSha256: string | null }> }) => {
      const f = req.files[0]!;
      const actualSha = remoteContent === null ? null : hashContent(remoteContent);
      if (f.expectSha256 !== actualSha) {
        const { KbPrimaryError } = await import("../src/kernel/memory/kbPrimary");
        throw new KbPrimaryError(409, "conflict", "conflict");
      }
      remoteContent = f.content;
      return {
        ok: true as const,
        writeId: "w-1",
        commitSha: "commit-sha-1",
        head: "commit-sha-1",
        route: "direct" as const,
        usedTailscale: false,
      };
    });
    const fakePrimary = {
      apply: applyMock,
      status: vi.fn(async () => ({ ok: true as const, found: false, route: "direct" as const })),
    } as unknown as KbPrimaryClient;

    const store = new MarkdownStore(dataDir, kbDir, {
      kbWriteMode: "sync-publish",
      kbPrimary: { enabled: true, host: "kb.example.test", transport: "mock" },
      kbPrimaryClient: fakePrimary,
    });

    const slowSyncErr = new Error("mocked slow mirror sync failure");
    const syncAfterWrite = vi.fn(
      () =>
        new Promise<{ fresh: boolean; error?: string }>((_, reject) => {
          setTimeout(() => reject(slowSyncErr), 500);
        }),
    );
    const ensureFresh = vi.fn(
      () =>
        new Promise<{ fresh: boolean; synced: boolean; waited: boolean; timedOutBudget: boolean; circuitOpen: boolean; mirrorHead: null; route: "none" }>(
          (resolve) => {
            setTimeout(
              () =>
                resolve({
                  fresh: true,
                  synced: true,
                  waited: true,
                  timedOutBudget: false,
                  circuitOpen: false,
                  mirrorHead: null,
                  route: "none",
                }),
              500,
            );
          },
        ),
    );
    const fakeMirror = {
      isCircuitOpen: () => ({ open: false }),
      getMirrorAgeMs: () => null,
      ensureFresh,
      syncAfterWrite,
      recordWriteOutcome: vi.fn(),
      getProjection: () => ({
        primary: { host: "kb.example.test", route: "direct" as const, reachable: true },
        healthy: true,
        offlineBand: "online" as const,
        offlineDurationMs: 0,
        mirrorIssue: null,
        summary: "ok",
        actionHint: null,
      }),
    } as unknown as KbMirrorCoordinator;
    store.attachMirror(fakeMirror);

    const renewalStore = new RenewalStore(store);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Write renewal inside transaction even when mirror ensureFresh & syncAfterWrite take 500ms / fail
    const writeStart = performance.now();
    const created = await runKbWriteTransaction(async () => {
      await store.prepareForWrite();
      return await workflowsHandle(
        {
          memory: store,
          renewals: renewalStore,
          readRenewals: () => renewalStore.list(),
          syncRenewalNotifications: vi.fn(),
          publishMemory: vi.fn(),
          ensureKbMirrorFresh: ensureFresh,
        } as unknown as KernelContext,
        {
          section: "renewals",
          method: "POST",
          data: {
            category: "域名证书",
            name: "example.test",
            purpose: "主域名",
            cycle: "年付",
            costRaw: "USD 12",
            nextDueDate: "2027-01-01",
            method: "手动续费",
            risk: "P1",
            notes: "",
          },
        } as unknown as Parameters<typeof workflowsHandle>[1],
      );
    });
    const writeElapsedMs = performance.now() - writeStart;

    expect(writeElapsedMs).toBeLessThan(50);
    expect(created.items).toHaveLength(1);
    expect(created.items[0]?.name).toBe("example.test");
    expect(created.kbSync?.status).toBe("ok");
    expect(syncAfterWrite).toHaveBeenCalledTimes(1);

    // SWR GET /api/renewals returns immediately (<50ms) from committedOverlay while ensureKbMirrorFresh runs in background
    const slowReadMirror = vi.fn(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("background read refresh error")), 500);
        }),
    );
    const readStart = performance.now();
    const readRes = await workflowsHandle(
      {
        memory: store,
        renewals: renewalStore,
        readRenewals: () => renewalStore.list(),
        ensureKbMirrorFresh: slowReadMirror,
      } as unknown as KernelContext,
      { section: "renewals", method: "GET" } as unknown as Parameters<typeof workflowsHandle>[1],
    );
    const readElapsedMs = performance.now() - readStart;
    expect(readElapsedMs).toBeLessThan(50);
    expect(readRes.items).toHaveLength(1);
    expect(readRes.items[0]?.name).toBe("example.test");
    expect(slowReadMirror).toHaveBeenCalledWith({ waitBudgetMs: 1200 });

    // Wait for the 500ms background sync rejections and confirm error was logged while local overlay remains consistent
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(warnSpy).toHaveBeenCalled();
    expect(renewalStore.list().items).toHaveLength(1);

    // Real conflict (remote mutated externally) must still surface 409 without corrupting committedOverlay
    remoteContent = "# 续费与成本台账\n\n| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n";
    await expect(
      runKbWriteTransaction(async () => {
        return await workflowsHandle(
          {
            memory: store,
            renewals: renewalStore,
            readRenewals: () => renewalStore.list(),
            syncRenewalNotifications: vi.fn(),
            publishMemory: vi.fn(),
          } as unknown as KernelContext,
          {
            section: "renewals",
            method: "POST",
            data: {
              category: "域名证书",
              name: "conflict.test",
              purpose: "冲突测试",
              cycle: "年付",
              costRaw: "USD 10",
              nextDueDate: "2027-02-01",
              method: "手动续费",
              risk: "P1",
              notes: "",
            },
          } as unknown as Parameters<typeof workflowsHandle>[1],
        );
      }),
    ).rejects.toMatchObject({ status: 409 });
    // Local overlay still has the previously committed item only
    expect(renewalStore.list().items.map((i) => i.name)).toEqual(["example.test"]);
  });

  describe("4. B-08 RenewalsView response reuse", () => {
    let host: HTMLElement;
    let root: ReturnType<typeof createRoot>;

    beforeEach(() => {
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
    });

    afterEach(() => {
      act(() => root.unmount());
      host.remove();
    });

    it("reuses returned RenewalsPayload on write without firing redundant GET /api/renewals", async () => {
      const item1: RenewalItem = {
        id: "ren-1",
        category: "域名证书",
        name: "alpha.example.test",
        purpose: "测试",
        cycle: "年付",
        costRaw: "USD 10",
        nextDueDate: "2027-01-01",
        method: "手动续费",
        risk: "P1",
        notes: "",
        daysUntil: 30,
        alertLevel: "none",
        alertReason: null,
        missingDate: false,
        lowBalance: false,
        canQuickRenew: true,
        monthlyCostCny: null,
        monthlyCostUsd: 0.83,
        creditAmountCny: null,
        creditAmountUsd: null,
        anomalies: [],
        pendingConfirm: false,
      };
      const payload1: RenewalsPayload = {
        initialized: true,
        docPath: "续费与成本台账.md",
        updatedAt: "2026-12-11T00:00:00.000Z",
        items: [item1],
        redAlerts: [],
        yellowWindow: [],
        greenAudit: [],
        anomalies: [],
        pendingConfirmItems: [],
        summary: {
          totalCount: 1,
          redCount: 0,
          yellowCount: 0,
          greenCount: 0,
          missingP0Count: 0,
          monthlyFixedCny: 0,
          monthlyFixedUsd: 0.83,
          activeCreditCny: 0,
          activeCreditUsd: 0,
          anomalyCount: 0,
          pendingConfirmCount: 0,
          lowBalanceCount: 0,
        },
      };
      const payload2: RenewalsPayload = {
        ...payload1,
        items: [{ ...item1, nextDueDate: "2028-01-01" }],
      };

      vi.spyOn(wb, "usePageNode").mockReturnValue({
        nodeId: "node-1",
        online: [{ config: { nodeId: "node-1", label: "本机", baseUrl: "http://100.64.0.2:18940", token: "", isLocal: true }, status: "online" }],
        nodes: [],
        choose: vi.fn(),
      } as unknown as ReturnType<typeof wb.usePageNode>);

      const getSpy = vi.spyOn(wb, "getRenewals").mockResolvedValue(payload1);
      const renewSpy = vi.spyOn(wb, "markRenewalRenewed").mockResolvedValue(payload2);

      await act(async () => {
        root.render(h(RenewalsView));
      });
      await act(async () => {});
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("2027-01-01");

      const renewBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("标记已续费"));
      expect(renewBtn).toBeTruthy();
      await act(async () => {
        renewBtn!.click();
      });
      await act(async () => {});

      expect(renewSpy).toHaveBeenCalledTimes(1);
      // Must reuse returned payload2 directly without triggering a second GET /api/renewals
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("2028-01-01");
    });
  });

  it("5. B-04 htmlPreview mints trailing-slash path, returns 302 with query string on non-slash URL, and serves relative assets", async () => {
    const dir = makeTempDir("syn-w1a-preview-");
    const proj = path.join(dir, "proj");
    const assetsDir = path.join(proj, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(proj, "report.html"), "<html><script src='assets/app.js'></script></html>", "utf8");
    fs.writeFileSync(path.join(assetsDir, "app.js"), "window.__ok = true;", "utf8");

    const fakeCtx = {
      closing: false,
      dir,
      machine: { machineId: "m1" },
      config: {
        authStore: {
          authenticate: (t: string) => (t === "valid" ? { tokenId: "t1", caller: "desktop" } : null),
        },
      },
      db: {
        project: () => ({ projectId: "p1", cwd: proj, machineId: "m1", isSystem: false }),
        projects: () => [{ projectId: "p1", cwd: proj, machineId: "m1", isSystem: false }],
        threads: () => [],
      },
      engine: { meta: { read: () => ({ threads: {} }), requireReadable: () => ({ threads: {} }) } },
    } as unknown as KernelContext;

    const handler = createHtmlPreviewHandler(fakeCtx);
    const invoke = async (method: string, url: string, body?: unknown, auth = "Bearer valid") => {
      let status = 200;
      const resHeaders: Record<string, string | number> = {};
      let resBody = "";
      const fakeReq = {
        method,
        url,
        headers: auth ? { authorization: auth } : {},
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body));
        },
      } as unknown as http.IncomingMessage;
      const fakeRes = {
        setHeader(k: string, v: string) {
          resHeaders[k.toLowerCase()] = v;
        },
        writeHead(s: number, h?: Record<string, string | number>) {
          status = s;
          if (h) Object.assign(resHeaders, h);
          return this;
        },
        end(chunk?: Buffer | string) {
          if (chunk) resBody = chunk.toString();
        },
      } as unknown as http.ServerResponse;
      const result = await handler.tryHandle(fakeReq, fakeRes);
      return { status, resHeaders, resBody, result };
    };

    const minted = (await invoke("POST", "/api/preview-html/mint", { projectId: "p1", relPath: "report.html" }))
      .result as { token: string; path: string };
    expect(minted.path).toBe(`/api/preview-html/${minted.token}/`);

    // Non-trailing-slash request returns 302 redirect to trailing-slash URL
    const noSlash = await invoke("GET", `/api/preview-html/${minted.token}`, undefined, "");
    expect(noSlash.status).toBe(302);
    expect(noSlash.resHeaders.location).toBe(`/api/preview-html/${minted.token}/`);

    // Query string is preserved across 302 redirect
    const withQuery = await invoke("GET", `/api/preview-html/${minted.token}?tab=summary&v=2`, undefined, "");
    expect(withQuery.status).toBe(302);
    expect(withQuery.resHeaders.location).toBe(`/api/preview-html/${minted.token}/?tab=summary&v=2`);

    // Trailing-slash serves HTML 200 and relative asset resolves under /<token>/assets/app.js
    const htmlRes = await invoke("GET", minted.path, undefined, "");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.resBody).toContain("assets/app.js");

    const assetUrl = new URL("assets/app.js", `http://100.64.0.2:18940${minted.path}`);
    const assetRes = await invoke("GET", assetUrl.pathname, undefined, "");
    expect(assetRes.status).toBe(200);
    expect(assetRes.resBody).toBe("window.__ok = true;");

    handler.dispose();
  });

  it("6. P1-1a: in-flight Sync_0 does not swallow forced syncAfterWrite or evict V_1 from committedOverlay on onMirrorSynced(SHA_0)", async () => {
    const root = makeTempDir("syn-w1a-p1-1a-");
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(kbDir, ".syn-memory"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", kbDir], { stdio: "ignore" });
    fs.appendFileSync(
      path.join(kbDir, ".git", "config"),
      '[remote "origin"]\n\turl = https://example.test/vault.git\n',
      "utf8",
    );
    const renewalFile = path.join(kbDir, "续费与成本台账.md");
    const v0 = "# 续费与成本台账\n\n| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n";
    fs.writeFileSync(renewalFile, v0, "utf8");

    const sha0 = "0".repeat(40);
    const sha1 = "1".repeat(40);
    let remoteHead = sha0;
    let remoteContent = v0;
    let fetchCount = 0;
    let releaseSync0!: () => void;
    const sync0Gate = new Promise<void>((resolve) => {
      releaseSync0 = resolve;
    });

    const applyMock = vi.fn(async (req: { files: Array<{ relPath: string; content: string | null }> }) => {
      remoteContent = req.files[0]!.content ?? "";
      remoteHead = sha1;
      return {
        ok: true as const,
        writeId: "w-p1-1a",
        commitSha: sha1,
        head: sha1,
        route: "direct" as const,
        usedTailscale: false,
      };
    });
    const fakePrimary = {
      apply: applyMock,
      status: vi.fn(async () => ({ ok: true as const, found: false, route: "direct" as const })),
    } as unknown as KbPrimaryClient;

    const store = new MarkdownStore(dataDir, kbDir, {
      kbWriteMode: "sync-publish",
      kbPrimary: { enabled: true, host: "kb.example.test", transport: "mock" },
      kbPrimaryClient: fakePrimary,
    });

    const mirror = new KbMirrorCoordinator({
      kbDir,
      host: "kb.example.test",
      gitRunner: async (_cwd, args) => {
        if (args[0] === "fetch") {
          fetchCount += 1;
          if (fetchCount === 1) {
            // Sync_0 starts BEFORE write V_1 commits, so it fetches SHA_0
            await sync0Gate;
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "merge") {
          if (fetchCount === 1) {
            fs.writeFileSync(renewalFile, v0, "utf8");
          } else {
            fs.writeFileSync(renewalFile, remoteContent, "utf8");
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "status") {
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse") {
          const head = fetchCount === 1 ? sha0 : remoteHead;
          return { ok: true, code: 0, stdout: `${head}\n`, stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
      onMirrorSynced: (mirrorHead) => {
        store.clearCommittedOverlay(mirrorHead);
      },
    });
    store.attachMirror(mirror);
    const renewalStore = new RenewalStore(store);

    // 1. Kick off background Sync_0 (blocked on sync0Gate)
    const sync0Promise = mirror.ensureFresh({ waitBudgetMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 2. Commit V_1 while Sync_0 is still in flight
    await runKbWriteTransaction(async () => {
      return renewalStore.create({
        category: "域名证书",
        name: "p1-1a.example.test",
        purpose: "测试",
        cycle: "年付",
        costRaw: "USD 15",
        nextDueDate: "2027-03-01",
        method: "手动续费",
        risk: "P1",
        notes: "",
      });
    });

    // Immediately visible via committedOverlay
    expect(renewalStore.list().items.map((i) => i.name)).toEqual(["p1-1a.example.test"]);

    // 3. Let Sync_0 finish at SHA_0 (disk still has V_0!)
    releaseSync0();
    await sync0Promise;
    // Wait for chained forced sync (Sync_1) to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // forced syncAfterWrite MUST have triggered a 2nd fetch for SHA_1, and reads must STILL see V_1!
    expect(fetchCount).toBe(2);
    expect(renewalStore.list().items.map((i) => i.name)).toEqual(["p1-1a.example.test"]);
    expect(fs.readFileSync(renewalFile, "utf8")).toContain("p1-1a.example.test");
  });

  it("7. P1-1b: rapid consecutive writes V_1 -> V_2 survive intermediate V_1 disk catch-up in committedOverlay", async () => {
    const root = makeTempDir("syn-w1a-p1-1b-");
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(kbDir, ".syn-memory"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const renewalFile = path.join(kbDir, "续费与成本台账.md");
    const v0 = "# 续费与成本台账\n\n| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n";
    fs.writeFileSync(renewalFile, v0, "utf8");

    let seq = 0;
    const applyMock = vi.fn(async () => {
      seq += 1;
      return {
        ok: true as const,
        writeId: `w-${seq}`,
        commitSha: `sha-${seq}`.padEnd(40, "0"),
        head: `sha-${seq}`.padEnd(40, "0"),
        route: "direct" as const,
        usedTailscale: false,
      };
    });
    const fakePrimary = {
      apply: applyMock,
      status: vi.fn(async () => ({ ok: true as const, found: false, route: "direct" as const })),
    } as unknown as KbPrimaryClient;

    const store = new MarkdownStore(dataDir, kbDir, {
      kbWriteMode: "sync-publish",
      kbPrimary: { enabled: true, host: "kb.example.test", transport: "mock" },
      kbPrimaryClient: fakePrimary,
    });
    const renewalStore = new RenewalStore(store);

    // Rapid write V_1 and then V_2 before disk updates from V_0
    await runKbWriteTransaction(async () =>
      renewalStore.create({
        category: "域名证书",
        name: "first.example.test",
        purpose: "1",
        cycle: "年付",
        costRaw: "USD 10",
        nextDueDate: "2027-01-01",
        method: "手动续费",
        risk: "P1",
        notes: "",
      }),
    );
    const v1Disk = store.readDoc("续费与成本台账.md").content;

    await runKbWriteTransaction(async () =>
      renewalStore.create({
        category: "域名证书",
        name: "second.example.test",
        purpose: "2",
        cycle: "年付",
        costRaw: "USD 20",
        nextDueDate: "2027-02-01",
        method: "手动续费",
        risk: "P1",
        notes: "",
      }),
    );

    // Simulate background Sync_1 landing V_1 on disk and firing onMirrorSynced(sha-1) while V_2 is still in overlay
    fs.writeFileSync(renewalFile, v1Disk, "utf8");
    store.clearCommittedOverlay("sha-1".padEnd(40, "0"));

    // Reads MUST still see V_2 (both first and second items) instead of reverting to V_1!
    const names = renewalStore.list().items.map((i) => i.name).sort();
    expect(names).toEqual(["first.example.test", "second.example.test"]);
  });

  it("8. P1-2: clip-append 409 retry removes unpersisted changeId from ctx.changes so audit undo succeeds cleanly", async () => {
    const root = makeTempDir("syn-w1a-p1-2-");
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(kbDir, ".syn-memory"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    let applyAttempts = 0;
    const fakePrimary = {
      apply: vi.fn(async () => {
        applyAttempts += 1;
        if (applyAttempts === 1) {
          throw new KbPrimaryError(409, "conflict", "stale remote head");
        }
        return {
          ok: true as const,
          writeId: "w-clip-ok",
          commitSha: "c".repeat(40),
          head: "c".repeat(40),
          route: "direct" as const,
          usedTailscale: false,
        };
      }),
      status: vi.fn(async () => ({ ok: true as const, found: false, route: "direct" as const })),
    } as unknown as KbPrimaryClient;

    const changes = new AsyncLocalStorage<Array<ReturnType<MarkdownStore["applyBatchChanges"]>>>();
    class TrackedStore extends MarkdownStore {
      protected override onWrite(change: Parameters<MarkdownStore["onWrite"]>[0]) {
        changes.getStore()?.push(change as unknown as ReturnType<MarkdownStore["applyBatchChanges"]>);
      }
    }
    const store = new TrackedStore(dataDir, kbDir, {
      kbWriteMode: "sync-publish",
      kbPrimary: { enabled: true, host: "kb.example.test", transport: "mock" },
      kbPrimaryClient: fakePrimary,
    });
    const fakeMirror = {
      isCircuitOpen: () => ({ open: false }),
      getMirrorAgeMs: () => 0,
      ensureFresh: vi.fn(async () => ({
        fresh: true,
        synced: true,
        waited: true,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: null,
        route: "none" as const,
      })),
      syncAfterWrite: vi.fn(async () => ({
        fresh: true,
        synced: true,
        waited: true,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: null,
        route: "none" as const,
      })),
      recordWriteOutcome: vi.fn(),
    } as unknown as KbMirrorCoordinator;
    store.attachMirror(fakeMirror);

    const written: Array<ReturnType<MarkdownStore["applyBatchChanges"]>> = [];
    const res = await changes.run(written, () =>
      runKbWriteTransaction(() =>
        memoryHandle(
          {
            memory: store,
            changes,
            publishMemory: vi.fn(),
          } as unknown as KernelContext,
          {
            section: "kb",
            id: "clip-append",
            rest: [],
            method: "POST",
            data: { kind: "text", text: "Retryable clip", date: "2026-12-11T12:00:00.000Z" },
            url: new URL("http://127.0.0.1:18940/api/kb/clip-append"),
            auth: { caller: "desktop", tokenId: "tok-1" },
            current: () => ({ options: {} }),
          } as unknown as Parameters<typeof memoryHandle>[1],
        ),
      ),
    );

    expect(applyAttempts).toBe(2);
    expect(res.ok).toBe(true);
    // Only the persisted final changeId may remain in `written`
    expect(written).toHaveLength(1);
    expect(written[0]?.changeId).toBe(res.changeId);
    // Reverting that recorded changeId must succeed cleanly (not 404 Unknown change)
    const revertOut = await runKbWriteTransaction(() => store.revertChangeWithResult(written[0]!.changeId));
    expect(revertOut.written).toBe(true);
  });
});
