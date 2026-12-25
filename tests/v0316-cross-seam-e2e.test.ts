import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { SpawnSubagentRequest } from "../src/shared/protocol/core";
import { buildSanitizedPureLaborWorkflowPrefix, WorkflowStore } from "../src/kernel/memory/workflows";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { evaluateThreadSensitivity } from "../src/kernel/agent/sensitiveReferenceGuard";
import { PURE_LABOR_IDLE_TTL_MS } from "../src/kernel/agent/pureLaborSession";
import { newIsolatedCodexSession, startIsolatedCodex } from "../src/kernel/agent/pureLaborIsolation";
import { userRoots } from "../src/kernel/nodeFileLocator";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-v0316-e2e-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rawHttpGet(
  baseUrl: string,
  route: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const url = new URL(route, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname + url.search,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function hasRealPureLaborDockerImage(): boolean {
  const image = process.env.SYN_PURE_LABOR_IMAGE?.trim() || "syn-pure-labor:local";
  try {
    execFileSync("docker", ["info", "--format", "{{.ID}}"], { stdio: "ignore", timeout: 2500 });
    execFileSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

async function isolatedKernel(extra: Parameters<typeof fixture>[0] = {}) {
  const token = extra.authToken ?? randomUUID();
  const f = await fixture({ ...extra, authToken: token });
  const req = (
    route: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const auth = opts.token === "" ? undefined : (opts.token ?? token);
    const headers: Record<string, string> = {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(f.url + route, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  };
  return { f, token, req };
}

/**
 * Syn v0.3.16 Wave 2 · 常驻跨缝端到端回归套件
 * 固化体检总账（syn-v0314-whole-product-audit-2026-12-24.md 第四节）3 条真实跨缝剧本。
 */
describe("v0.3.16 Cross-Seam E2E · 剧本 ① 真双机异号文件闭环", () => {
  it("R1-M02: default fixture writes asymmetric machine.json so kernel, gateway, and local nodeId are pairwise distinct", async () => {
    const a = await isolatedKernel();
    const health = await a.f.client.health();
    const persisted = JSON.parse(fs.readFileSync(path.join(a.f.dataDir, "machine.json"), "utf8")) as {
      machineId: string;
      hostname: string;
      displayName: string;
    };
    const nodesRes = (await a.f.client.listNodes()) as unknown as
      | Array<{ nodeId: string; isLocal?: boolean }>
      | { nodes: Array<{ nodeId: string; isLocal?: boolean }> };
    const nodeList = Array.isArray(nodesRes) ? nodesRes : nodesRes.nodes;
    const localNode = nodeList.find((n) => n.isLocal);
    expect(localNode).toBeTruthy();

    // Kernel health MUST match machine.json written by kernelFixture (same machine as GatewayService).
    expect(health.machine.machineId).toBe(persisted.machineId);
    expect(health.machine.hostname).toBe(persisted.hostname);
    // Asymmetric triple: machineId !== hostname !== localNodeId.
    expect(health.machine.machineId).not.toBe(health.machine.hostname);
    expect(health.machine.machineId).not.toBe(localNode!.nodeId);
    expect(health.machine.hostname).not.toBe(localNode!.nodeId);
  });

  it("bidirectional asymmetric UUID file resolution + default <dataDir>/kb + paste rejects secrets + 4-chunk parallel gzip & mid-transfer 409", async () => {
    const rootA = tempDir("syn-e2e-a-");
    const rootB = tempDir("syn-e2e-b-");
    const dataDirA = path.join(rootA, "data");
    const defaultKbA = path.join(dataDirA, "kb");
    const kbNoteA = putFile(path.join(defaultKbA, "starter-note.md"), "# Default KB\nE2E OK");
    const kbSshA = putFile(path.join(defaultKbA, ".ssh", "id_rsa"), "KB_SSH_SECRET_SENTINEL");

    const a = await isolatedKernel({ dataDir: dataDirA, kbDir: defaultKbA });
    const b = await isolatedKernel({ dataDir: path.join(rootB, "data") });

    const alphaUuid = "mach-e2e-alpha-1111";
    const betaUuid = "mach-e2e-beta-2222";
    await a.f.restart(() =>
      putFile(
        path.join(a.f.dataDir, "machine.json"),
        JSON.stringify({
          machineId: alphaUuid,
          displayName: "Alpha E2E",
          hostname: "host-e2e-alpha-diff",
          osKind: "mac",
        }),
      ),
    );
    await b.f.restart(() =>
      putFile(
        path.join(b.f.dataDir, "machine.json"),
        JSON.stringify({
          machineId: betaUuid,
          displayName: "Beta E2E",
          hostname: "host-e2e-beta-diff",
          osKind: "linux",
        }),
      ),
    );

    const projA = await a.f.project();
    const projB = await b.f.project();
    const fileA = putFile(path.join(a.f.root, "only-alpha-e2e.txt"), "ALPHA_BYTES");
    const fileB = putFile(path.join(b.f.root, "only-beta-e2e.txt"), "BETA_BYTES");

    // nodeId aliases deliberately differ from machineId UUIDs and hostnames.
    await a.f.client.saveNodes([
      { nodeId: "alias-peer-beta", label: "Beta Box", baseUrl: b.f.url, token: b.token, isLocal: false },
    ]);
    await b.f.client.saveNodes([
      { nodeId: "alias-peer-alpha", label: "Alpha Box", baseUrl: a.f.url, token: a.token, isLocal: false },
    ]);
    await a.f.client.listNodes();
    await b.f.client.listNodes();

    // 1. Bidirectional UUID resolution
    const aToB = await a.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileB)],
        allowCrossNode: true,
        sourceMachineId: betaUuid,
      }),
    });
    expect(aToB.results[0]).toMatchObject({
      status: "resolved",
      matches: [{ targetNodeId: "alias-peer-beta", targetProjectId: projB.projectId }],
    });

    const bToA = await b.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileA)],
        allowCrossNode: true,
        sourceMachineId: alphaUuid,
      }),
    });
    expect(bToA.results[0]).toMatchObject({
      status: "resolved",
      matches: [{ targetNodeId: "alias-peer-alpha", targetProjectId: projA.projectId }],
    });

    // 2. Default <dataDir>/kb preview succeeds; sensitive paths inside kb/dataDir stay 403.
    const kbResolve = await a.req("/api/fs/files/resolve", { body: { candidates: [kbNoteA] } });
    expect(kbResolve.status).toBe(200);
    const kbPrev = await a.req("/api/fs/files/preview?" + new URLSearchParams({ scope: "kb", path: kbNoteA }));
    expect(kbPrev.status).toBe(200);
    const kbSshPrev = await a.req("/api/fs/files/preview?" + new URLSearchParams({ scope: "kb", path: kbSshA }));
    expect(kbSshPrev.status).toBe(403);
    expect((await kbSshPrev.json()).code).toBe("FILE_SENSITIVE_PATH");

    // 3. paste rejects sensitive sources (secrets dir, ssh key, kernel.sqlite).
    const secretFile = putFile(path.join(a.f.dataDir, "secrets", "vault-token.txt"), "TOP_SECRET_SENTINEL");
    const sqliteFile = path.join(a.f.dataDir, "kernel.sqlite");
    for (const src of [kbSshA, secretFile, sqliteFile]) {
      const pasteRes = await a.req(`/api/projects/${projA.projectId}/files/mutate`, {
        body: { op: "paste", targetDirRelPath: "", sourceAbsPaths: [src] },
      });
      expect(pasteRes.status, src).toBe(403);
      expect(fs.existsSync(path.join(a.f.root, path.basename(src)))).toBe(false);
    }

    // 4. 4-chunk concurrent gzip transfer + PNG skip-compression + mid-transfer 409.
    const bigText = Buffer.from("SYN_COMPRESSIBLE_LINE_0123456789\n".repeat(100_000), "utf8");
    putFile(path.join(a.f.root, "big-log.txt"), bigText);
    const bigPrevRes = await a.req(`/api/projects/${projA.projectId}/files/preview?path=big-log.txt`);
    expect(bigPrevRes.status).toBe(200);
    const bigPrev = (await bigPrevRes.json()) as { fileVersion: string; sizeBytes: number };
    expect(bigPrev.sizeBytes).toBe(bigText.length);

    const chunkSize = 1024 * 1024;
    const offsets: number[] = [];
    for (let off = 0; off < bigText.length; off += chunkSize) offsets.push(off);
    expect(offsets.length).toBeGreaterThanOrEqual(4);

    let wireBytes = 0;
    const chunks = await Promise.all(
      offsets.map(async (offset) => {
        const res = await rawHttpGet(
          a.f.url,
          `/api/projects/${projA.projectId}/files/raw?` +
            new URLSearchParams({
              path: "big-log.txt",
              offset: String(offset),
              length: String(chunkSize),
              version: bigPrev.fileVersion,
            }),
          { authorization: `Bearer ${a.token}`, "accept-encoding": "gzip" },
        );
        expect(res.status).toBe(200);
        const enc = res.headers["content-encoding"];
        const wire = res.body;
        wireBytes += wire.length;
        const rawChunk = enc === "gzip" ? gunzipSync(wire) : wire;
        expect(res.headers["x-syn-sha256"]).toBe(sha256Hex(rawChunk));
        return { offset, enc, rawChunk };
      }),
    );
    expect(chunks.every((c) => c.enc === "gzip")).toBe(true);
    expect(wireBytes).toBeLessThan(bigText.length * 0.2);
    const reassembled = Buffer.concat(chunks.sort((x, y) => x.offset - y.offset).map((c) => c.rawChunk));
    expect(reassembled.equals(bigText)).toBe(true);

    // PNG skips gzip.
    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(4096, 0x42),
    ]);
    putFile(path.join(a.f.root, "sample.png"), pngBytes);
    const pngPrev = (await (await a.req(`/api/projects/${projA.projectId}/files/preview?path=sample.png`)).json()) as {
      fileVersion: string;
    };
    const pngChunkRes = await a.req(
      `/api/projects/${projA.projectId}/files/raw?` +
        new URLSearchParams({ path: "sample.png", offset: "0", version: pngPrev.fileVersion }),
      { headers: { "accept-encoding": "gzip" } },
    );
    expect(pngChunkRes.status).toBe(200);
    expect(pngChunkRes.headers.get("content-encoding")).toBeNull();

    // Mid-transfer modification returns 409.
    putFile(path.join(a.f.root, "big-log.txt"), Buffer.concat([bigText, Buffer.from("MUTATED")]));
    const staleRes = await a.req(
      `/api/projects/${projA.projectId}/files/raw?` +
        new URLSearchParams({ path: "big-log.txt", offset: "0", version: bigPrev.fileVersion }),
    );
    expect(staleRes.status).toBe(409);

    // 5. Offline peer reports node_offline in Chinese.
    await b.f.dispose();
    await a.f.client.listNodes();
    const offline = await a.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileB)],
        allowCrossNode: true,
        sourceMachineId: betaUuid,
      }),
    });
    expect(offline.results[0]).toMatchObject({ errorKind: "node_offline", matches: [] });
    expect(offline.results[0]?.errorDetail).toMatch(/离线|未连接/);
  });
});

describe("v0.3.16 Cross-Seam E2E · 剧本 ② 助理三入口交替连发与审批防回退", () => {
  it("handles idle send, concurrent requestId dedupe, busy queue, expectedThreadId 409 guard, restart recovery, and cli approval 403", async () => {
    const { f, req } = await isolatedKernel();
    const project = await f.project();

    const bot = await f.client.createBot({
      name: "三入口跨缝助理",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      recipeContent: "按用户任务执行",
    });

    // 1. 同一入口重复请求只验证幂等，历史页与当前页的差异用独立 requestId 验证。
    const firstReqId = randomUUID();
    const [r1, r2] = await Promise.all([
      req(`/api/bots/${bot.botId}/messages`, {
        body: { text: "segments", requestId: firstReqId, delivery: "queue" },
      }),
      req(`/api/bots/${bot.botId}/messages`, {
        body: { text: "segments", requestId: firstReqId, delivery: "queue" },
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1 = (await r1.json()) as { activeThreadId: string; deduplicated: boolean; thread: { threadId: string } };
    const b2 = (await r2.json()) as { activeThreadId: string; deduplicated: boolean; thread: { threadId: string } };
    expect(b1.thread.threadId).toBe(b2.thread.threadId);
    expect([b1.deduplicated, b2.deduplicated].filter(Boolean)).toHaveLength(1);
    const activeThreadId = b1.thread.threadId;
    await expect
      .poll(async () => (await f.client.getThreadDetail(activeThreadId)).thread.status, { interval: 10 })
      .toBe("running");

    // [旧预期：重复排队代表多入口 → 新预期：历史页首轮冲突，当前页匹配可排队 → 依据：R2-B04 常驻助手会话隔离]
    const fresh = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "archived-first-turn", requestId: randomUUID(), requireFreshSession: true },
    });
    expect(fresh.status).toBe(409);
    expect(await fresh.text()).toContain("不能复用为新会话");
    expect((await f.client.getThreadDetail(activeThreadId)).thread.queuedCount).toBe(0);

    // 2. Wrong expectedThreadId on a busy persistent bot must also fail.
    const wrongExpectedRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: {
        text: "do-not-steal-other-task",
        requestId: randomUUID(),
        delivery: "steer",
        expectedThreadId: "non-matching-thread-id",
      },
    });
    expect(wrongExpectedRes.status).toBe(409);

    // 3. Busy queued message persists across kernel restart and is NOT silently dropped with fake recalled() success.
    const queuedReqId = randomUUID();
    const queuedRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "after-restart-queued-msg", requestId: queuedReqId, delivery: "queue", expectedThreadId: activeThreadId },
    });
    expect(queuedRes.status).toBe(200);
    const queuedBody = (await queuedRes.json()) as { queued: boolean; thread: { threadId: string } };
    expect(queuedBody.queued).toBe(true);
    expect(queuedBody.thread.threadId).toBe(activeThreadId);

    // Restart kernel while "segments" is still holding the turn and queued message is waiting.
    await f.restart();
    const afterRestart = await f.client.getThreadDetail(activeThreadId);
    // BEFORE resending: prove restart visibly recorded the interrupted/undelivered queue state.
    expect(afterRestart.thread.queuedCount).toBe(0);
    expect(afterRestart.thread.errorMessage ?? "").toMatch(/重启|未投递/);
    const queuesDir = path.join(f.dataDir, "modules", "conversations", "queues");
    expect(fs.existsSync(queuesDir)).toBe(true);
    const undeliveredFiles = fs.readdirSync(queuesDir).filter((name) => name.endsWith(".undelivered"));
    expect(undeliveredFiles.length).toBeGreaterThanOrEqual(1);

    const replayRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "after-restart-queued-msg", requestId: queuedReqId, delivery: "queue" },
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      queued: boolean;
      deduplicated: boolean;
      discardedOnFailure?: boolean;
      bot: { status: string };
    };
    // V-B03: Never fake queued:true OR deduplicated:false/running after restart, and never overwrite discardedOnFailure.
    expect(replayBody.queued).toBe(false);
    expect(replayBody.deduplicated).toBe(true);
    expect(replayBody.discardedOnFailure).toBe(true);
    expect(replayBody.bot.status).not.toBe("running");
    expect(
      (await f.client.getThreadDetail(activeThreadId)).items.some(
        (i) => i.type === "user" && i.text === "after-restart-queued-msg",
      ),
    ).toBe(false);
    // Second replay with the same requestId MUST keep reporting discardedOnFailure: true.
    const replayAgainRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "after-restart-queued-msg", requestId: queuedReqId, delivery: "queue" },
    });
    expect(replayAgainRes.status).toBe(200);
    expect(await replayAgainRes.json()).toMatchObject({
      queued: false,
      deduplicated: true,
      discardedOnFailure: true,
    });

    // Release hold file if present, and verify a fresh explicit retry delivers cleanly from error -> idle.
    putFile(path.join(f.root, "finish"), "1");
    const retryRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "post-restart-retry-ok", requestId: randomUUID(), delivery: "queue" },
    });
    expect(retryRes.status).toBe(200);
    const settledAfterRetry = await f.done(activeThreadId);
    expect(settledAfterRetry.items.some((i) => i.type === "user" && i.text.includes("post-restart-retry-ok"))).toBe(true);

    // 4. B-P0-3 guard: non-desktop cli token calling /approvals/:aid MUST remain 403.
    const permThread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
    await f.message(permThread.threadId, "permission");
    await expect
      .poll(async () => (await f.client.getThreadDetail(permThread.threadId)).thread.status)
      .toBe("waiting_approval");
    const pending = (await f.client.getThreadDetail(permThread.threadId)).pendingApprovals[0]!;
    const cliIssued = await req("/api/tokens/issue", { body: { caller: "cli", label: "e2e-cli" } });
    const cliToken = ((await cliIssued.json()) as { token: string }).token;
    const denyRes = await req(`/api/threads/${permThread.threadId}/approvals/${pending.approvalId}`, {
      token: cliToken,
      body: { optionId: pending.options[0]!.optionId },
    });
    expect(denyRes.status).toBe(403);
    expect((await f.client.getThreadDetail(permThread.threadId)).pendingApprovals).toHaveLength(1);
  });

  it("R2-B04: 常驻助手拒绝历史首轮复用忙线程，匹配当前线程的插话成功", async () => {
    const { f, req } = await isolatedKernel();
    const { projectId } = await f.project();
    const { botId } = await f.client.createBot({
      name: "历史隔离", projectId, entryId: "mock", mode: "persistent", recipeContent: "按用户任务执行",
    });
    const send = (body: Record<string, unknown>) => req(`/api/bots/${botId}/messages`, {
      body: { requestId: randomUUID(), ...body },
    });
    const first = await send({ text: "segments", requireFreshSession: true });
    expect(first.status).toBe(200);
    const { thread: { threadId } } = await first.json();
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("running");
    const history = await send({ text: "history-draft", requireFreshSession: true });
    expect(history.status).toBe(409);
    expect(await history.text()).toContain("不能复用为新会话");
    const live = await send({ text: "live-steer", expectedThreadId: threadId, delivery: "steer" });
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ steered: true, thread: { threadId } });
    putFile(path.join(f.root, "finish"), "1");
    await expect.poll(async () => {
      const detail = await f.client.getThreadDetail(threadId);
      return detail.thread.status === "idle" && detail.items.some(i => i.type === "user" && i.text.includes("live-steer"));
    }, { interval: 20, timeout: 10_000 }).toBe(true);
    const settled = await f.client.getThreadDetail(threadId);
    expect(settled.items.some(i => i.type === "user" && i.text.includes("history-draft"))).toBe(false);
  });

  it("R1-B15: oneshot bot runs two concurrent threads T1/T2, enforces expectedThreadId 409 guard, steers matching active thread, and replays idempotently after reset", async () => {
    const { f, req } = await isolatedKernel();
    const project = await f.project();
    const bot = await f.client.createBot({
      name: "Oneshot 并发插话助理",
      projectId: project.projectId,
      entryId: "mock",
      mode: "oneshot",
      recipeContent: "按用户任务执行",
    });

    const reqId1 = randomUUID();
    const reqId2 = randomUUID();
    const r1 = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "segments", requestId: reqId1, delivery: "queue" },
    });
    expect(r1.status).toBe(200);
    const t1 = ((await r1.json()) as { thread: { threadId: string } }).thread.threadId;
    await expect.poll(async () => (await f.client.getThreadDetail(t1)).thread.status, { interval: 10 }).toBe("running");

    const r2 = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "segments", requestId: reqId2, delivery: "queue" },
    });
    expect(r2.status).toBe(200);
    const t2 = ((await r2.json()) as { thread: { threadId: string } }).thread.threadId;
    expect(t2).not.toBe(t1);
    await expect.poll(async () => (await f.client.getThreadDetail(t2)).thread.status, { interval: 10 }).toBe("running");

    // Both oneshot threads are genuinely running concurrently.
    expect((await f.client.getThreadDetail(t1)).thread.status).toBe("running");
    expect((await f.client.getThreadDetail(t2)).thread.status).toBe("running");

    // Wrong expectedThreadId (stale T1 when bot.activeThreadId is T2) MUST return 409 and never interrupt T1 or T2.
    const wrongRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: {
        text: "wrong-target-steer",
        requestId: randomUUID(),
        delivery: "steer",
        expectedThreadId: t1,
      },
    });
    expect(wrongRes.status).toBe(409);
    expect((await f.client.getThreadDetail(t1)).thread.status).toBe("running");
    expect((await f.client.getThreadDetail(t2)).thread.status).toBe("running");

    // Matching expectedThreadId (T2) succeeds with steered delivery onto T2 without affecting T1.
    const steerRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: {
        text: "matching-target-steer",
        requestId: randomUUID(),
        delivery: "steer",
        expectedThreadId: t2,
      },
    });
    expect(steerRes.status).toBe(200);
    const steerBody = (await steerRes.json()) as { thread: { threadId: string }; steered?: boolean };
    expect(steerBody.thread.threadId).toBe(t2);
    expect(steerBody.steered).toBe(true);
    expect((await f.client.getThreadDetail(t1)).thread.status).toBe("running");

    // Release hold file, wait for both threads and steered turn to finish, reset bot, then replay reqId1 idempotently.
    putFile(path.join(f.root, "finish"), "1");
    await f.done(t1);
    await expect
      .poll(
        async () => {
          const d = await f.client.getThreadDetail(t2);
          const listRes = (await (await req("/api/bots")).json()) as { bots?: Array<{ botId: string; status?: string }> } | Array<{ botId: string; status?: string }>;
          const list = Array.isArray(listRes) ? listRes : (listRes.bots ?? []);
          const botView = list.find((b) => b.botId === bot.botId);
          return {
            t2Status: d.thread.status,
            queuedCount: d.thread.queuedCount,
            botStatus: botView?.status,
            hasSteer: d.items.some((i) => i.type === "user" && i.text.includes("matching-target-steer")),
          };
        },
        { interval: 20, timeout: 10_000 },
      )
      .toMatchObject({ t2Status: "idle", queuedCount: 0, botStatus: "idle", hasSteer: true });

    const resetRes = await req(`/api/bots/${bot.botId}/reset`, { method: "POST", body: {} });
    expect(resetRes.status).toBe(200);

    const replayRes = await req(`/api/bots/${bot.botId}/messages`, {
      body: { text: "segments", requestId: reqId1, delivery: "queue" },
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { thread: { threadId: string }; deduplicated: boolean };
    expect(replayBody.deduplicated).toBe(true);
    expect(replayBody.thread.threadId).toBe(t1);
  });
});

describe("v0.3.16 Cross-Seam E2E · 剧本 ③ 纯苦力派工与敏感工作流负例闭环", () => {
  it("prevents pure-labor default model pollution on non-lenny entries, blocks sensitive project workflows (口径 1A), and exposes finite idle TTL", () => {
    // 1. Non-lenny entry omitting modelId MUST stay undefined (no pure-labor default injection).
    for (const entryId of ["mock", "codex", "claude", "agy"]) {
      const parsed = SpawnSubagentRequest.parse({ task: "review", entryId });
      expect(parsed.entryId).toBe(entryId);
      expect(parsed.modelId).toBeUndefined();
      expect(parsed.effort).toBeUndefined();
    }

    // 2. Sensitive project workflow negative guard + 口径 1A global-only filter.
    const dir = tempDir("syn-e2e-wf-");
    const kbDir = path.join(dir, "kb");
    const pubDir = path.join(dir, "public-demo");
    const erpDir = path.join(dir, "payroll-erp");
    putFile(path.join(kbDir, "工作流", "通用规范.md"), "# 通用规范\n跑单测并汇报。\n");
    putFile(path.join(pubDir, "AGENTS.md"), "# Public\n");
    putFile(
      path.join(erpDir, "docs", "harness", "workflows", "erp-secret.md"),
      "# ERP SOP\nINTERNAL_ERP_SOP_MARKER_999\n",
    );
    const nowIso = new Date().toISOString();
    const projects = [
      { projectId: "pub", machineId: "m-e2e", name: "Public Demo", cwd: pubDir, isSystem: false, createdAt: nowIso, updatedAt: nowIso },
      { projectId: "erp", machineId: "m-e2e", name: "payroll ERP", cwd: erpDir, isSystem: false, createdAt: nowIso, updatedAt: nowIso },
    ];
    const store = new MarkdownStore(dir, kbDir);
    const wfStore = new WorkflowStore(store, () => projects);
    const all = wfStore.listWorkflows().items;
    const erpWf = all.find((w) => w.projectId === "erp" || w.body.includes("INTERNAL_ERP_SOP_MARKER_999"));
    expect(erpWf).toBeTruthy();

    const cross = (wfStore as unknown as {
      resolveWorkflowsForPrompt: (ids?: string[], opts?: { projectId?: string }) => typeof all;
    }).resolveWorkflowsForPrompt([erpWf!.id], { projectId: "pub" });
    expect(cross.some((w) => w.id === erpWf!.id)).toBe(false);

    const sanitized = buildSanitizedPureLaborWorkflowPrefix([
      ...all,
      { id: "proj-pub-wf", title: "公共项目流程", source: "project", summary: "drop", body: "drop me", scope: "project", projectId: "pub" },
    ]);
    expect(sanitized).toContain("通用规范");
    expect(sanitized).not.toContain("INTERNAL_ERP_SOP_MARKER_999");
    expect(sanitized).not.toContain("公共项目流程");

    const sens = (evaluateThreadSensitivity as unknown as (
      ctx: unknown,
      thread: unknown,
      opts?: { workflowIds?: string[] },
    ) => { sensitive: boolean })(
      {
        dir,
        kbDir,
        db: { project: (pid: string) => projects.find((p) => p.projectId === pid)!, projects: () => projects },
        workflows: wfStore,
      },
      {
        threadId: "t-pub",
        projectId: "pub",
        entryId: "lenny",
        title: "pub",
        originKind: "user",
        status: "idle",
        archived: false,
        queuedCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
      },
      { workflowIds: [erpWf!.id] },
    );
    expect(sens.sensitive).toBe(true);

    // 3. Pure-labor idle TTL is finite and short enough to reclaim empty containers before hitting 32 slots.
    expect(PURE_LABOR_IDLE_TTL_MS).toBeGreaterThan(0);
    expect(PURE_LABOR_IDLE_TTL_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it.skipIf(!hasRealPureLaborDockerImage())(
    "R1-B15: real Docker pure-labor isolation serves mock /v1/responses without touching 3460 and leaves 0 containers after close",
    async () => {
      const wsDir = tempDir("syn-labor-ws-");
      const dataDir = tempDir("syn-labor-data-");
      const containerName = `syn-pure-labor-${randomUUID()}`;
      let mockRequests = 0;

      const mockServer = http.createServer((req, res) => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          res.writeHead(404).end();
          return;
        }
        mockRequests++;
        req.resume();
        req.on("end", () => {
          const respId = "resp_mock_" + randomUUID().slice(0, 8);
          const itemId = "msg_mock_" + randomUUID().slice(0, 8);
          const replyText = "PURE_LABOR_MOCK_OK";
          const events = [
            {
              type: "response.created",
              response: { id: respId, object: "response", status: "in_progress", output: [] },
            },
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { id: itemId, type: "message", role: "assistant", status: "in_progress", content: [] },
            },
            {
              type: "response.content_part.added",
              output_index: 0,
              content_index: 0,
              item_id: itemId,
              part: { type: "output_text", text: "", annotations: [] },
            },
            {
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              item_id: itemId,
              delta: replyText,
            },
            {
              type: "response.output_text.done",
              output_index: 0,
              content_index: 0,
              item_id: itemId,
              text: replyText,
            },
            {
              type: "response.content_part.done",
              output_index: 0,
              content_index: 0,
              item_id: itemId,
              part: { type: "output_text", text: replyText, annotations: [] },
            },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                id: itemId,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: replyText, annotations: [] }],
              },
            },
            {
              type: "response.completed",
              response: {
                id: respId,
                object: "response",
                status: "completed",
                output: [
                  {
                    id: itemId,
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: replyText, annotations: [] }],
                  },
                ],
                usage: {
                  input_tokens: 12,
                  output_tokens: 5,
                  total_tokens: 17,
                  input_tokens_details: { cached_tokens: 0 },
                  output_tokens_details: { reasoning_tokens: 0 },
                },
              },
            },
          ];
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          for (const ev of events) {
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          }
          res.end();
        });
      });

      await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
      const addr = mockServer.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind mock /v1/responses server");
      const relayOrigin = `http://127.0.0.1:${addr.port}`;

      const chunks: string[] = [];
      let isolated: Awaited<ReturnType<typeof startIsolatedCodex>> | undefined;
      try {
        isolated = await startIsolatedCodex({
          containerName,
          workspaceDir: wsDir,
          dataDir,
          relayOrigin,
          token: "mock-local-token",
          model: "gpt-5.4-mini",
          effort: "low",
          readOnly: true,
          receive: (msg) => {
            const update = msg.params?.update;
            if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
              chunks.push(update.content.text);
            }
          },
          onExit: () => {},
        });
        await isolated.rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, 20_000);
        const session = (await newIsolatedCodexSession(isolated.rpc, 20_000)) as unknown as { sessionId: string };
        const promptRes = await isolated.rpc.call(
          "session/prompt",
          { sessionId: session.sessionId, prompt: [{ type: "text", text: "Reply OK" }] },
          25_000,
        );
        expect(mockRequests).toBeGreaterThanOrEqual(1);
        expect(chunks.join("")).toContain("PURE_LABOR_MOCK_OK");
        expect(promptRes?.stopReason).toBeTruthy();
      } finally {
        if (isolated) await isolated.close();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }

      const leftovers = execFileSync(
        "docker",
        ["ps", "-a", "--filter", `label=com.syn.pure-labor=${containerName}`, "--format", "{{.Names}}"],
        { encoding: "utf8", timeout: 5000 },
      ).trim();
      expect(leftovers).toBe("");
    },
    60_000,
  );
});

describe("v0.3.16 Cross-Seam E2E · 非敏感目录本地位图图片任意路径只读预览（23:23 本人拍板）", () => {
  it("allows read-only resolve/preview/raw/chunk for raster images outside the 5 fixed userRoots while blocking non-raster, SVG, sensitive dirs, and symlinks", async () => {
    const outsideBase = path.join("/var/tmp", `syn-raster-test-${randomUUID()}`);
    onTestFinished(() => fs.rmSync(outsideBase, { recursive: true, force: true }));

    const brainDir = path.join(
      outsideBase,
      ".local",
      "state",
      "lenny",
      "agy-cli-homes",
      "acct",
      ".gemini",
      "antigravity-cli",
      "brain",
      "conv",
    );
    fs.mkdirSync(brainDir, { recursive: true });
    // Sanity check: Linux /tmp is in userRoots(), so /var/tmp/... MUST be strictly outside all fixed userRoots().
    const fixedRoots = userRoots();
    const realOutside = fs.realpathSync(outsideBase);
    for (const r of fixedRoots) {
      expect(realOutside.startsWith(r + path.sep) || realOutside === r).toBe(false);
    }

    const { f, req } = await isolatedKernel();

    // Real minimal JPEG bytes (SOI + APP0 + EOI) and PNG bytes.
    const jpegBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
    ]);
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ]);

    const jpgFile = putFile(path.join(brainDir, "kf_a.jpg"), jpegBytes);
    const noteFile = putFile(path.join(brainDir, "note.txt"), "NON_IMAGE_SENTINEL");
    const svgFile = putFile(path.join(brainDir, "vector.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    const sshPng = putFile(path.join(outsideBase, ".ssh", "fake.png"), pngBytes);
    const secretPng = putFile(path.join(f.dataDir, "secrets", "fake.png"), pngBytes);
    const symlinkToNote = path.join(brainDir, "evil.jpg");
    const symlinkToSsh = path.join(brainDir, "evil-ssh.png");
    fs.symlinkSync(noteFile, symlinkToNote);
    fs.symlinkSync(sshPng, symlinkToSsh);

    // (a) Non-fixed directory raster image: resolve -> preview -> raw -> chunk all succeed.
    const resolveOkRes = await req("/api/fs/files/resolve", { body: { candidates: [jpgFile] } });
    expect(resolveOkRes.status).toBe(200);
    const resolveOk = ResolveFilesResponse.parse(await resolveOkRes.json());
    expect(resolveOk.results[0]).toMatchObject({
      status: "resolved",
      matches: [{ scope: "user_root", nodePath: fs.realpathSync(jpgFile) }],
    });

    const previewOkRes = await req(
      "/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: jpgFile }),
    );
    expect(previewOkRes.status).toBe(200);
    const previewOk = (await previewOkRes.json()) as { kind: string; fileVersion: string; mimeType: string };
    expect(previewOk.kind).toBe("image");
    expect(previewOk.mimeType).toBe("image/jpeg");

    const rawOkRes = await req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: jpgFile }),
    );
    expect(rawOkRes.status).toBe(200);
    expect(Buffer.from(await rawOkRes.arrayBuffer()).equals(jpegBytes)).toBe(true);

    const chunkOkRes = await req(
      "/api/fs/files/raw?" +
        new URLSearchParams({ scope: "user_root", path: jpgFile, offset: "0", version: previewOk.fileVersion }),
    );
    expect(chunkOkRes.status).toBe(200);
    expect(Buffer.from(await chunkOkRes.arrayBuffer()).equals(jpegBytes)).toBe(true);

    // (b) Same directory non-raster (.txt) and SVG (.svg) stay blocked.
    for (const blocked of [noteFile, svgFile]) {
      const rRes = await req("/api/fs/files/resolve", { body: { candidates: [blocked] } });
      expect(rRes.status, blocked).toBe(200);
      const rBody = ResolveFilesResponse.parse(await rRes.json());
      expect(rBody.results[0], blocked).toMatchObject({ status: "outside", errorKind: "preview_forbidden" });

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: blocked }));
      expect(pRes.status, blocked).toBe(403);
      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: blocked }));
      expect(rawRes.status, blocked).toBe(403);
    }

    // (c) Sensitive directory images (.ssh / <dataDir>/secrets) stay blocked with FILE_SENSITIVE_PATH.
    for (const sensImg of [sshPng, secretPng]) {
      const rRes = await req("/api/fs/files/resolve", { body: { candidates: [sensImg] } });
      expect(rRes.status, sensImg).toBe(200);
      const rBody = ResolveFilesResponse.parse(await rRes.json());
      expect(rBody.results[0], sensImg).toMatchObject({ status: "outside", errorCode: "FILE_SENSITIVE_PATH" });

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: sensImg }));
      expect(pRes.status, sensImg).toBe(403);
      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: sensImg }));
      expect(rawRes.status, sensImg).toBe(403);
    }

    // (d) Symlinks (pointing to non-image or sensitive file) stay blocked.
    for (const badLink of [symlinkToNote, symlinkToSsh]) {
      const rRes = await req("/api/fs/files/resolve", { body: { candidates: [badLink] } });
      expect(rRes.status, badLink).toBe(200);
      const rBody = ResolveFilesResponse.parse(await rRes.json());
      expect(rBody.results[0]?.status, badLink).toBe("outside");

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: badLink }));
      expect(pRes.status, badLink).toBe(403);
      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: badLink }));
      expect(rawRes.status, badLink).toBe(403);
    }
  });
});
