import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { FILE_ERROR_CODES, ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { isFileCandidate } from "../src/renderer/widgets/fileLinks";
import {
  adoptDesktopBaseline,
  applyDesktopPair,
  desktopUpgradeLockPath,
  rollbackDesktopPair,
  writeDesktopRecoveryLauncher,
} from "../src/shared/desktopUpgrade";
import { prepareWinUpdaterHandoff } from "../src/main/winUpdaterHandoff";
import { serializeQueue } from "../src/kernel/agent/queueJournal";
import type { EngineHost } from "../src/kernel/agent/types";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-v0317-hotfix-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe("Syn v0.3.17 Hotfix Regressions (V-B01 through V-B07 + V-N03)", () => {
  it("V-B01: non-desktop callers (cli/mcp/bot/plain-remote) cannot mint desktop or any tokens via /api/tokens/issue or issue_token", async () => {
    const desktopToken = "v0317-dt-" + randomUUID();
    const f = await fixture({ authToken: desktopToken });
    const post = (route: string, token: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
      fetch(f.url + route, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });

    // Desktop issues cli, mcp, bot, and remote tokens legitimately.
    const issuedTokens: Record<string, string> = {};
    for (const caller of ["cli", "mcp", "bot", "remote"] as const) {
      const res = await post("/api/tokens/issue", desktopToken, { caller, label: `v0317-${caller}` });
      expect(res.status, `desktop issue ${caller}`).toBe(200);
      issuedTokens[caller] = ((await res.json()) as { token: string }).token;
      expect(issuedTokens[caller]).toBeTruthy();
    }

    // None of cli / mcp / bot / plain remote (without desktop header) may issue a desktop token!
    for (const caller of ["cli", "mcp", "bot", "remote"] as const) {
      const directRes = await post("/api/tokens/issue", issuedTokens[caller], {
        caller: "desktop",
        label: `escalate-${caller}`,
      });
      expect(directRes.status, `${caller} direct /api/tokens/issue`).toBe(403);

      const capRes = await post("/api/capabilities/issue_token/invoke", issuedTokens[caller], {
        input: { caller: "desktop", label: `cap-escalate-${caller}` },
      });
      expect(capRes.status, `${caller} capability issue_token`).toBe(403);
    }

    // Remote token with forged desktop UI header via capability route is STILL blocked (monotonic downgrade).
    const spoofCapRes = await post(
      "/api/capabilities/issue_token/invoke",
      issuedTokens.remote,
      { input: { caller: "desktop", label: "spoof-remote-cap" } },
      { "x-syn-desktop-ui": "1" },
    );
    expect(spoofCapRes.status).toBe(403);

    // Remote desktop UI (direct route with x-syn-desktop-ui: 1, e.g. Mac MachineModal -> WSL) remains allowed.
    const remoteDesktopRes = await post(
      "/api/tokens/issue",
      issuedTokens.remote,
      { caller: "cli", label: "mac-desktop-ui-issued" },
      { "x-syn-desktop-ui": "1" },
    );
    expect(remoteDesktopRes.status).toBe(200);

    // Non-desktop callers (cli/mcp/bot/plain remote) CANNOT read raw peer tokens via GET /api/nodes/configs
    // and CANNOT revoke another caller's token via POST /api/tokens/revoke.
    const allTokensRes = await fetch(f.url + "/api/tokens", {
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    const allTokens = (await allTokensRes.json()) as Array<{ id: string; caller: string }>;
    const desktopRow = allTokens.find((t) => t.caller === "desktop") ?? allTokens[0]!;
    for (const caller of ["cli", "mcp", "bot", "remote"] as const) {
      const cfgRes = await fetch(f.url + "/api/nodes/configs", {
        headers: { authorization: `Bearer ${issuedTokens[caller]}` },
      });
      expect(cfgRes.status, `${caller} GET /api/nodes/configs`).toBe(403);

      const revokeRes = await post("/api/tokens/revoke", issuedTokens[caller], { tokenId: desktopRow.id });
      expect(revokeRes.status, `${caller} revoke other token`).toBe(403);
    }

    // Plain remote (without x-syn-desktop-ui: 1) CANNOT confirm a Gavel ticket.
    const { threadId } = await f.thread();
    const gavelErr = await f.client.invokeCapability("update_thread", { threadId, archived: true }).catch((e) => e);
    expect(gavelErr.code).toBe("GAVEL_REQUIRED");
    const plainRemoteConfirm = await post(`/api/gavel/${gavelErr.ticket.id}/confirm`, issuedTokens.remote, { autoExecute: false });
    expect(plainRemoteConfirm.status).toBe(403);
    const desktopUiRemoteConfirm = await post(
      `/api/gavel/${gavelErr.ticket.id}/confirm`,
      issuedTokens.remote,
      { autoExecute: false },
      { "x-syn-desktop-ui": "1" },
    );
    expect(desktopUiRemoteConfirm.status).toBe(200);
  });

  it("V-B02 (ALS lifetime & mutual exclusion): detached descendants lose lock ownership after action returns and cannot bypass subsequent lock holders", async () => {
    const fakeHost = {} as EngineHost;
    const events: string[] = [];
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((r) => { releaseSecond = r; });
    let detachedPromise!: Promise<void>;

    // Lock holder #1 spawns a detached descendant (like `void host.launch(...)`) and also re-enters synchronously.
    await serializeQueue(fakeHost, "t-als", async () => {
      events.push("h1:start");
      await serializeQueue(fakeHost, "t-als", async () => {
        events.push("h1:reentrant");
      });
      detachedPromise = (async () => {
        await secondReady;
        // At this point h1 has returned and h2 holds the lock; this detached descendant MUST wait for h2!
        await serializeQueue(fakeHost, "t-als", async () => {
          events.push("detached:ran");
        });
      })();
      events.push("h1:end");
    });

    // Lock holder #2 acquires the lock, wakes the detached descendant, waits briefly, then exits.
    await serializeQueue(fakeHost, "t-als", async () => {
      events.push("h2:start");
      releaseSecond();
      await new Promise((r) => setTimeout(r, 40));
      events.push("h2:end");
    });
    await detachedPromise;
    expect(events).toEqual(["h1:start", "h1:reentrant", "h1:end", "h2:start", "h2:end", "detached:ran"]);
  });

  it("V-B02: PATCH /queue(op:steer) + concurrent POST /cancel(clearQueue:true) converges cleanly without deadlocking serializeQueue", async () => {
    const token = "v0317-b02-" + randomUUID();
    const f = await fixture({ authToken: token });
    const project = await f.client.createProject({ name: "B02-Deadlock", cwd: f.root });
    const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
    await f.message(thread.threadId, "segments");
    const qReqId = randomUUID();
    await f.client.queueMessage(thread.threadId, { text: "queued-to-steer", requestId: qReqId });

    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const steerPromise = fetch(`${f.url}/api/threads/${thread.threadId}/queue`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ op: "steer", requestId: qReqId }),
    }).then((r) => r.status);
    await new Promise((r) => setTimeout(r, 80));
    const cancelPromise = fetch(`${f.url}/api/threads/${thread.threadId}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clearQueue: true }),
    }).then((r) => r.status);

    // Without V-B02 fix, this self-deadlocks forever. With the fix, both settle cleanly within <3s.
    const settled = await Promise.race([
      Promise.all([steerPromise, cancelPromise]).then(([steerStatus, cancelStatus]) => ({
        timedOut: false as const,
        steerStatus,
        cancelStatus,
      })),
      new Promise<{ timedOut: true }>((resolve) => setTimeout(() => resolve({ timedOut: true }), 4000)),
    ]);
    expect(settled.timedOut).toBe(false);
    if (!settled.timedOut) {
      expect(settled.cancelStatus).toBe(200);
      expect([200, 409]).toContain(settled.steerStatus);
    }

    // Subsequent queue mutations on the same thread MUST NOT hang.
    const followUp = await Promise.race([
      fetch(`${f.url}/api/threads/${thread.threadId}/queue`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ op: "reorder", requestIds: [] }),
      }).then((r) => ({ timedOut: false as const, status: r.status })),
      new Promise<{ timedOut: true }>((resolve) => setTimeout(() => resolve({ timedOut: true }), 1500)),
    ]);
    expect(followUp.timedOut).toBe(false);
    if (!followUp.timedOut) expect(followUp.status).toBe(200);
  });

  it("V-B03: bot replay with same requestId after restart preserves discardedOnFailure and never fakes running", async () => {
    const f = await fixture();
    const project = await f.client.createProject({ name: "B03-Bot", cwd: f.root });
    const bot = await f.client.createBot({
      name: "B03 Persistent Bot",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const first = await f.client.sendBotMessage(bot.botId, {
      text: "segments",
      requestId: randomUUID(),
      delivery: "queue",
    });
    const queuedReqId = randomUUID();
    const second = await f.client.sendBotMessage(bot.botId, {
      text: "restart-interrupted-cmd",
      requestId: queuedReqId,
      delivery: "queue",
    });
    expect(second.queued).toBe(true);

    await f.restart();

    const replay = await f.client.sendBotMessage(bot.botId, {
      text: "restart-interrupted-cmd",
      requestId: queuedReqId,
      delivery: "queue",
    });
    expect(replay.queued).toBe(false);
    expect(replay.deduplicated).toBe(true);
    expect(replay.discardedOnFailure).toBe(true);
    expect(replay.bot.status).not.toBe("running");

    // Verify DB receipt kept discardedOnFailure === true (not overwritten by fake success).
    const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
        .get("bot:" + bot.botId, queuedReqId) as { response_json?: string } | undefined;
      expect(row?.response_json).toBeTruthy();
      expect(JSON.parse(row!.response_json!).discardedOnFailure).toBe(true);
    } finally {
      db.close();
    }

    // Also test bot-row queued:true + thread-row discardedOnFailure:true divergence:
    // 1st replay AND 2nd replay MUST both preserve discardedOnFailure without deleting receipts or re-dispatching!
    const dbRw = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
    try {
      dbRw
        .prepare(
          `UPDATE idempotency_requests SET response_json = json_set(response_json, '$.queued', json('true'), '$.discardedOnFailure', json('false'))
           WHERE thread_id=? AND request_id=?`,
        )
        .run("bot:" + bot.botId, queuedReqId);
    } finally {
      dbRw.close();
    }
    const replayDiverged1 = await f.client.sendBotMessage(bot.botId, {
      text: "restart-interrupted-cmd",
      requestId: queuedReqId,
      delivery: "queue",
    });
    expect(replayDiverged1.queued).toBe(false);
    expect(replayDiverged1.deduplicated).toBe(true);
    expect(replayDiverged1.discardedOnFailure).toBe(true);

    const replayDiverged2 = await f.client.sendBotMessage(bot.botId, {
      text: "restart-interrupted-cmd",
      requestId: queuedReqId,
      delivery: "queue",
    });
    expect(replayDiverged2.queued).toBe(false);
    expect(replayDiverged2.deduplicated).toBe(true);
    expect(replayDiverged2.discardedOnFailure).toBe(true);

    const detail = await f.client.getThreadDetail(first.thread.threadId);
    expect(detail.items.some((i) => i.type === "user" && i.text === "restart-interrupted-cmd")).toBe(false);
  });

  it("V-B04: cross-node morning authorize_once delivers approval cleanly over paired remote token (and reports unauthorized rather than offline on 403)", async () => {
    const tokenA = "v0317-a-" + randomUUID();
    const tokenB = "v0317-b-" + randomUUID();
    const nodeA = await fixture({ authToken: tokenA });
    const nodeB = await fixture({ authToken: tokenB });

    // Issue a real paired remote token on node B.
    const remoteRes = await fetch(nodeB.url + "/api/tokens/issue", {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({ caller: "remote", label: "pair-from-A" }),
    });
    expect(remoteRes.status).toBe(200);
    const remoteTokenOnB = ((await remoteRes.json()) as { token: string }).token;

    const healthB = await nodeB.client.health();
    fs.writeFileSync(
      path.join(nodeA.dataDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "local-a", label: "Node A", baseUrl: nodeA.url, isLocal: true, token: "" },
        { nodeId: "peer-b", label: "Node B", baseUrl: nodeB.url, isLocal: false, token: remoteTokenOnB },
      ]),
    );

    const projB = await nodeB.client.createProject({ name: "CrossProj", cwd: nodeB.root });
    const threadB = await nodeB.client.createThread({ projectId: projB.projectId, entryId: "mock" });
    await nodeB.message(threadB.threadId, "permission");
    await expect
      .poll(async () => (await nodeB.client.getThreadDetail(threadB.threadId)).thread.status)
      .toBe("waiting_approval");
    const pendingB = (await nodeB.client.getThreadDetail(threadB.threadId)).pendingApprovals[0]!;

    const today = new Date().toISOString().slice(0, 10);
    const kbDirA = path.join(nodeA.dataDir, "kb-sandbox");
    putFile(path.join(kbDirA, "总览.md"), "# 总览\n");
    putFile(path.join(kbDirA, "项目卡-CrossProj.md"), "# 项目卡-CrossProj\n\n## 关键决定\n\n");
    putFile(path.join(kbDirA, "晨报", `${today}.md`), `# ${today} 晨报\n`);
    putFile(
      path.join(kbDirA, "晨报", `${today}.companion.json`),
      JSON.stringify({
        schemaVersion: 1,
        date: today,
        finalizedAt: `${today}T08:00:00Z`,
        editorModel: "gemini-4-neon",
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
        featuredDecisions: [
          {
            decisionId: "dec-v0317-b04",
            category: "authorize_once",
            title: "跨机单次授权：允许执行工具",
            summary: "验证从 A 桌面审批 B 节点待审批对话",
            options: [
              { optionId: "allow", label: "仅允许本次执行", decisionText: "仅允许本次执行", kind: "authorize_once", resolution: "confirmed" },
            ],
            locator: {
              projectName: "CrossProj",
              projectCardPath: "项目卡-CrossProj.md",
              nodeId: "peer-b",
              sourceMachineId: healthB.machine.machineId,
              threadId: threadB.threadId,
              approvalId: pendingB.approvalId,
            },
          },
        ],
      }),
    );

    // Probe peer so node A sees peer-b online with real machineId.
    const nodesProbe = await fetch(nodeA.url + "/api/nodes", { headers: { authorization: `Bearer ${tokenA}` } });
    expect(nodesProbe.status).toBe(200);

    // Human desktop approves on node A -> must actually resolve approval on node B!
    const decideRes = await fetch(nodeA.url + "/api/overview/morning-report/decide", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
      },
      body: JSON.stringify({
        reportDate: today,
        source: "companion",
        decisionId: "dec-v0317-b04",
        optionId: "allow",
        decision: "仅允许本次执行",
        kind: "authorize_once",
        resolution: "confirmed",
      }),
    });
    expect(decideRes.status).toBe(200);
    const decideJson = (await decideRes.json()) as {
      decisionReceipt?: { threadDelivery?: { delivered: boolean; deliveryKind?: string; skippedReason?: string } };
    };
    expect(decideJson.decisionReceipt?.threadDelivery?.delivered).toBe(true);
    expect(decideJson.decisionReceipt?.threadDelivery?.deliveryKind).toBe("approval_resolution");

    const settledB = await nodeB.done(threadB.threadId);
    expect(settledB.pendingApprovals).toHaveLength(0);
    expect(settledB.thread.status).toBe("idle");

    // 403 unauthorized path: when peer token is a non-authorizing cli token, remote 403 must surface as "unauthorized" (NOT "offline").
    const cliResB = await fetch(nodeB.url + "/api/tokens/issue", {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({ caller: "cli", label: "low-priv-peer" }),
    });
    expect(cliResB.status).toBe(200);
    const cliTokenOnB = ((await cliResB.json()) as { token: string }).token;
    fs.writeFileSync(
      path.join(nodeA.dataDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "local-a", label: "Node A", baseUrl: nodeA.url, isLocal: true, token: "" },
        { nodeId: "peer-b", label: "Node B", baseUrl: nodeB.url, isLocal: false, token: cliTokenOnB },
      ]),
    );
    const threadB2 = await nodeB.client.createThread({ projectId: projB.projectId, entryId: "mock" });
    await nodeB.message(threadB2.threadId, "permission");
    await expect
      .poll(async () => (await nodeB.client.getThreadDetail(threadB2.threadId)).thread.status)
      .toBe("waiting_approval");
    const pendingB2 = (await nodeB.client.getThreadDetail(threadB2.threadId)).pendingApprovals[0]!;
    putFile(
      path.join(kbDirA, "晨报", `${today}.companion.json`),
      JSON.stringify({
        schemaVersion: 1,
        date: today,
        finalizedAt: `${today}T08:05:00Z`,
        editorModel: "gemini-4-neon",
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
        featuredDecisions: [
          {
            decisionId: "dec-v0317-b04-403",
            category: "authorize_once",
            title: "跨机单次授权权限不足验证",
            summary: "验证远端 403 不被误判为 offline",
            options: [
              { optionId: "allow", label: "仅允许本次执行", decisionText: "仅允许本次执行", kind: "authorize_once", resolution: "confirmed" },
            ],
            locator: {
              projectName: "CrossProj",
              projectCardPath: "项目卡-CrossProj.md",
              nodeId: "peer-b",
              sourceMachineId: healthB.machine.machineId,
              threadId: threadB2.threadId,
              approvalId: pendingB2.approvalId,
            },
          },
        ],
      }),
    );
    const decide403Res = await fetch(nodeA.url + "/api/overview/morning-report/decide", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
      },
      body: JSON.stringify({
        reportDate: today,
        source: "companion",
        decisionId: "dec-v0317-b04-403",
        optionId: "allow",
        decision: "仅允许本次执行",
        kind: "authorize_once",
        resolution: "confirmed",
      }),
    });
    expect(decide403Res.status).toBe(200);
    const decide403Json = (await decide403Res.json()) as {
      decisionReceipt?: { threadDelivery?: { attempted: boolean; delivered: boolean; skippedReason?: string } };
    };
    expect(decide403Json.decisionReceipt?.threadDelivery).toMatchObject({
      attempted: true,
      delivered: false,
      skippedReason: "unauthorized",
    });
    // Approval on node B must remain pending (not bypassed).
    expect((await nodeB.client.getThreadDetail(threadB2.threadId)).pendingApprovals).toHaveLength(1);
  });

  it("V-B05 & V-N03: outside raster preview blocks hardlinks and non-image magic payloads while allowing real raster images (including .ico candidate extraction)", async () => {
    const token = "v0317-b05-" + randomUUID();
    const f = await fixture({ authToken: token });
    const outsideBase = path.join("/var/tmp", `syn-v0317-b05-${randomUUID()}`);
    onTestFinished(() => fs.rmSync(outsideBase, { recursive: true, force: true }));

    // 1. Place a real secret on the SAME filesystem (/var/tmp) as an outside .png hard link.
    const fakeSecretDir = path.join(outsideBase, ".ssh");
    const secretKey = putFile(path.join(fakeSecretDir, "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nTOP_SECRET_HARDLINK\n");
    const hardlinkPng = path.join(outsideBase, "pics", "cat.png");
    fs.mkdirSync(path.dirname(hardlinkPng), { recursive: true });
    fs.linkSync(secretKey, hardlinkPng);

    // 2. Plaintext / malformed / spoofed files disguised with raster extensions (nlink === 1).
    const disguisedPng = putFile(path.join(outsideBase, "pics", "disguised.png"), "NOT_A_REAL_PNG_PLAINTEXT_SECRET");
    // High-bit GIF spoof (0xC7 & 0x7F === 0x47 'G' under lossy ASCII decoding)
    const highBitGif = putFile(path.join(outsideBase, "pics", "highbit.gif"), Buffer.from([0xc7, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]));
    // Cursor (.cur, type=2) and truncated 16-byte .ico
    const curAsIco = putFile(path.join(outsideBase, "pics", "cursor.ico"), Buffer.concat([Buffer.from([0x00, 0x00, 0x02, 0x00, 0x01, 0x00]), Buffer.alloc(32, 1)]));
    const truncatedIco = putFile(path.join(outsideBase, "pics", "trunc.ico"), Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00, 0x00, 0x00]));
    // Generic HEIF mif1 without avif/avis compatible brand
    const heifNotAvif = putFile(path.join(outsideBase, "pics", "notavif.avif"), Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00, 0x68, 0x65, 0x69, 0x63]));

    // 3. Genuine minimal PNG and valid 1x1 PNG-embedded ICO files outside fixed userRoots.
    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64");
    const icoHeader = Buffer.alloc(22);
    icoHeader.writeUInt16LE(0, 0); // reserved
    icoHeader.writeUInt16LE(1, 2); // type = icon (1)
    icoHeader.writeUInt16LE(1, 4); // count = 1
    icoHeader[6] = 1; // width
    icoHeader[7] = 1; // height
    icoHeader.writeUInt16LE(1, 10); // planes
    icoHeader.writeUInt16LE(32, 12); // bitCount
    icoHeader.writeUInt32LE(pngBytes.length, 14); // bytesInRes
    icoHeader.writeUInt32LE(22, 18); // imageOffset
    const validIco = putFile(path.join(outsideBase, "pics", "favicon.ico"), Buffer.concat([icoHeader, pngBytes]));
    const validPng = putFile(path.join(outsideBase, "pics", "real.png"), pngBytes);

    // V-N03: .ico is recognized by chat file candidate extractor.
    expect(isFileCandidate(validIco)).toBe(true);

    const req = (route: string, body?: unknown) =>
      fetch(f.url + route, {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Hardlink & all malformed/disguised payloads MUST be blocked across resolve / preview / raw.
    for (const bad of [hardlinkPng, disguisedPng, highBitGif, curAsIco, truncatedIco, heifNotAvif]) {
      const rRes = await req("/api/fs/files/resolve", { candidates: [bad], allowCrossNode: false });
      expect(rRes.status).toBe(200);
      const parsed = ResolveFilesResponse.parse(await rRes.json());
      expect(parsed.results[0], bad).toMatchObject({ status: "outside", errorCode: FILE_ERROR_CODES.SENSITIVE_PATH });

      const pRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: bad }));
      expect(pRes.status, `preview ${bad}`).toBe(403);
      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: bad }));
      expect(rawRes.status, `raw ${bad}`).toBe(403);
    }

    // Genuine raster .png & .ico MUST resolve and return 200.
    for (const good of [validPng, validIco]) {
      const rRes = await req("/api/fs/files/resolve", { candidates: [good], allowCrossNode: false });
      expect(rRes.status).toBe(200);
      const parsed = ResolveFilesResponse.parse(await rRes.json());
      expect(parsed.results[0], good).toMatchObject({ status: "resolved" });

      const rawRes = await req("/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: good }));
      expect(rawRes.status, `raw ${good}`).toBe(200);
    }
  });

  it("V-B06 & V-B07: kernel apply/rollback, MJS recovery, and Windows PS1 updater/recovery all share the exact same install-dir lockfile, and macOS .app stays in dataDir; packWinDelta waits for flushed ASAR", async () => {
    const dir = tempDir("syn-v0317-b06-");
    const repoRoot = path.join(dir, "repo");
    const installDir = path.join(dir, "Syn Desktop");
    const macAppDir = path.join(dir, "Syn v2.app");
    const dataDir = path.join(dir, "data");
    const packageDir = path.join(dir, "delta");
    const version = "0.3.17";
    const electron = "43.1.0";
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(macAppDir, { recursive: true });

    // Lock path contract: non-macOS installs use `<installDir>/.syn-recovery/desktop-upgrade.lock`,
    // while signed macOS `.app` bundles MUST keep lock in `<dataDir>/upgrade/desktop-upgrade.lock`.
    const expectedWinLock = path.join(installDir, ".syn-recovery", "desktop-upgrade.lock");
    expect(desktopUpgradeLockPath(dataDir, installDir, "resources/app.asar")).toBe(expectedWinLock);
    expect(desktopUpgradeLockPath(dataDir, macAppDir, "Contents/Resources/app.asar")).toBe(
      path.join(dataDir, "upgrade", "desktop-upgrade.lock"),
    );

    // Pack real ASAR via packWinDelta (verifies V-B07 flushed-ASAR wait).
    putFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "syn-v2", version, main: "dist/main/main.cjs" }));
    const { WIN_DELTA_CORE_ARTIFACTS } = await import(new URL("../build/release-artifacts.mjs", import.meta.url).href);
    for (const file of WIN_DELTA_CORE_ARTIFACTS) putFile(path.join(repoRoot, file), "// v0.3.17 bundle");
    const { packWinDelta } = await import(new URL("../scripts/pack-win-delta.mjs", import.meta.url).href);
    await packWinDelta({ repoRoot, outDir: packageDir, version, expectedElectronVersion: electron });

    const handoff = prepareWinUpdaterHandoff(
      { packageDir, installDir, targetVersion: version },
      { dataDir, updaterDir: path.join(dir, "updater"), currentElectronVersion: electron },
    );
    expect(handoff.ok, handoff.error).toBe(true);

    // MJS and PS1 recovery launchers share `<installDir>/.syn-recovery/desktop-upgrade.lock`,
    // the `.reclaim` stale-reclamation sidecar, cross-OS ownerPlatform checks, and post-lock target revalidation.
    const mjsPath = writeDesktopRecoveryLauncher(dataDir);
    const mjsSource = fs.readFileSync(mjsPath, "utf8");
    expect(mjsSource).toContain('resolvedLockDir = path.join(resolvedLockInstall, ".syn-recovery")');
    expect(mjsSource).toContain('const lockPath = path.join(targetLockDir, "desktop-upgrade.lock")');
    expect(mjsSource).toContain('const reclaimPath = targetLockPath + ".reclaim"');
    const ps1Path = path.join(path.dirname(mjsPath), "desktop-recovery.ps1");
    const ps1Source = fs.readFileSync(ps1Path, "utf8");
    expect(ps1Source).toContain('$ReclaimPath = "$LockPath.reclaim"');
    expect(ps1Source).toContain('$CanonicalLockPath = [System.IO.Path]::GetFullPath((Join-Path $CanonicalLockDir "desktop-upgrade.lock"))');
    expect(ps1Source).toContain('ownerPlatform = "win32"');

    // Foreign OS PID namespace lock (e.g. win32 lock read from Linux/WSL) MUST fail closed even if PID does not exist locally!
    putFile(path.join(packageDir, "syn-v2.exe"), Buffer.from("EXE-V0317"));
    putFile(path.join(installDir, "syn-v2.exe"), Buffer.from("EXE-V0316"));
    fs.mkdirSync(path.join(installDir, "resources"), { recursive: true });
    fs.copyFileSync(path.join(packageDir, "resources", "app.asar"), path.join(installDir, "resources", "app.asar"));
    const foreignPlatform = process.platform === "win32" ? "linux" : "win32";
    putFile(
      expectedWinLock,
      JSON.stringify({ pid: 999999999, ownerPlatform: foreignPlatform, ownerHost: "OTHER-HOST", lockToken: "foreign-holder", acquiredAt: new Date().toISOString() }),
    );
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir, version }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "UPGRADE_LOCK_BUSY" }));
    expect(() =>
      rollbackDesktopPair({ dataDir, installDir }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "UPGRADE_LOCK_BUSY" }));
    expect(() =>
      adoptDesktopBaseline({ dataDir, installDir, version: "0.3.16" }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "UPGRADE_LOCK_BUSY" }));
    // Lockfile must remain untouched (NOT unlinked as stale!).
    expect(fs.existsSync(expectedWinLock)).toBe(true);

    // Actually execute generated `desktop-recovery.mjs --dry-run --install-dir <installDir>`: must exit non-zero when foreign lock is held!
    let mjsExit = 0;
    try {
      execFileSync(process.execPath, [mjsPath, "--dry-run", "--install-dir", installDir], { stdio: "pipe" });
    } catch (err) {
      mjsExit = (err as { status?: number }).status ?? 1;
    }
    expect(mjsExit).toBe(1);
    expect(fs.existsSync(expectedWinLock)).toBe(true);
    fs.unlinkSync(expectedWinLock);

    // Same-platform live lock blocks apply/rollback/adopt, and releasing allows baseline adoption cleanly.
    putFile(
      expectedWinLock,
      JSON.stringify({ pid: process.pid, ownerPlatform: process.platform, ownerHost: os.hostname(), lockToken: "live-holder", acquiredAt: new Date().toISOString() }),
    );
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir, version }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "UPGRADE_LOCK_BUSY" }));
    fs.unlinkSync(expectedWinLock);
    const adopted = adoptDesktopBaseline({ dataDir, installDir, version: "0.3.16" });
    expect(adopted.adopted).toBe(true);
  });
});
