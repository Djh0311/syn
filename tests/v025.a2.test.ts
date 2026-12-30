// @vitest-environment happy-dom
import { probeFixture } from "./helpers/nodeProbe";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import NodeWebSocket from "ws";
import {
  AssistantContentBlock,
  ErrorEnvelope,
  KernelSnapshot,
  LEGACY_ATTACHMENT_COMPAT_PRODUCER,
  PROTOCOL_VERSION,
  QuotaAccount,
  TranscriptItem,
  appendImageBlock,
  appendTextBlock,
  buildErrorEnvelope,
  foldUserAttachmentMarkers,
  isImageAttachment,
  projectBlocksText,
} from "../src/shared/protocol";
import { createPublicStreamSanitizer } from "../src/shared/redaction";
import { createBlackboxLogger, pipeStreamToBlackbox } from "../src/shared/blackbox";
import { PassThrough } from "node:stream";
import { LennyAutoResume, quotaFailure } from "../src/kernel/lennyAutoResume";
import { rpcFailure } from "../src/kernel/acpRpc";
import {
  MAX_ASSISTANT_TURN_IMAGES,
  MAX_ASSISTANT_TURN_IMAGE_BYTES,
  inspectPromptAttachments,
  promptImages,
  saveAssistantImageAttachment,
  saveAssistantImageAttachmentDetailed,
  writeVerifiedAttachmentFile,
  type AttachmentFsOps,
} from "../src/kernel/filePreview";
import { resolveLocalNodeFileCandidates } from "../src/kernel/nodeFileLocator";
import { makeLocalLocatorCtx } from "./helpers/nodeFileLocatorFixture";
import { AccountVault } from "../src/account-gateway/accountVault";
import { startGateway } from "../src/account-gateway/server";
import { updateSelector } from "../src/infra/gateway/selector";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { updateItems } from "../src/renderer/store/projection";
import MarkdownBody, { ProjectImage } from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { ChatTranscript, summarizeToolOutput } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { ChatView, clearDraftAttachments, getDraftAttachments } from "../src/renderer/features/chat/ChatView";
import { FollowUpQueueBar } from "../src/renderer/widgets/ChatCore/FollowUpQueueBar";
import * as wb from "../src/renderer/store/workbenchStore";
import { fixture } from "./kernelFixture";
import { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { droppedPdf, imageCases, pngBytes } from "./fixtures/v025/imageFixtures";
import { fakeSecret, faults, syntheticSentinels } from "./fixtures/v025/errorFixtures";
import { ensureTestStorage } from "./testStorage";

function makePngWithExactPayload(rgb: [number, number, number], padBytes = 0): Buffer {
  function chunk(type: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    let crc = -1;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const size = Buffer.alloc(4);
    const check = Buffer.alloc(4);
    size.writeUInt32BE(data.length, 0);
    check.writeUInt32BE((~crc) >>> 0, 0);
    return Buffer.concat([size, body, check]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([
    0, rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2],
    0, rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2],
  ]);
  const parts = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
  ];
  if (padBytes > 0) {
    // Uncompressed tEXt padding to build valid 4-6 MiB PNGs fast and deterministically
    const keyword = Buffer.from("comment\0", "latin1");
    const payload = Buffer.alloc(Math.max(0, padBytes), 0x41);
    parts.push(chunk("tEXt", Buffer.concat([keyword, payload])));
  }
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function makeGifBytes(): Buffer {
  // Minimal valid 1x1 GIF89a
  return Buffer.from("47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b", "hex");
}

const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

const mounts: Array<() => void> = [];
beforeEach(() => {
  (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;
  clearDraftAttachments();
});
afterEach(() => {
  while (mounts.length) mounts.pop()!();
  clearDraftAttachments();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(node: ReturnType<typeof h>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounts.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

describe("A2 · I-5a (C1 ordered assistant contentBlocks, session/load, replay SHA-256 dedup, budgets, and T1-02/T1-03/T3-06/T4-01)", () => {
  it("keeps PROTOCOL_VERSION = 1, merges adjacent text without merging across images, and projects deltas onto trailing blocks", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    let blocks: AssistantContentBlock[] = [];
    blocks = appendTextBlock(blocks, "文A-1");
    blocks = appendTextBlock(blocks, "文A-2");
    blocks = appendImageBlock(blocks, { relPath: ".syn/attachments/p.png", mimeType: "image/png", sizeBytes: 68 });
    blocks = appendTextBlock(blocks, "文B-1");
    blocks = appendTextBlock(blocks, "文B-2");
    expect(blocks).toEqual([
      { type: "text", text: "文A-1文A-2" },
      { type: "image", attachment: { relPath: ".syn/attachments/p.png", mimeType: "image/png", sizeBytes: 68 } },
      { type: "text", text: "文B-1文B-2" },
    ]);
    expect(projectBlocksText(blocks)).toBe("文A-1文A-2文B-1文B-2");
    expect(projectBlocksText(appendImageBlock([], { relPath: ".syn/attachments/only.png", mimeType: "image/png", sizeBytes: 68 }))).toBe("");

    const legacy = TranscriptItem.parse({
      type: "assistant",
      threadId: "t1",
      itemId: "a-legacy",
      createdAt: "2026-01-01T00:00:00Z",
      text: "legacy markdown body",
    });
    expect(legacy.type === "assistant" && legacy.contentBlocks).toBeUndefined();

    const streamed = updateItems(
      [
        {
          type: "assistant",
          threadId: "t1",
          itemId: "a-live",
          createdAt: "2026-01-01T00:00:00Z",
          text: "A",
          contentBlocks: [
            { type: "text", text: "A" },
            { type: "image", attachment: { relPath: ".syn/attachments/p.png", mimeType: "image/png", sizeBytes: 68 } },
          ],
          status: "streaming",
        },
      ],
      { type: "assistant-delta", threadId: "t1", itemId: "a-live", delta: "B" },
    );
    expect(streamed[0]).toMatchObject({
      text: "AB",
      contentBlocks: [
        { type: "text", text: "A" },
        { type: "image", attachment: { relPath: ".syn/attachments/p.png", mimeType: "image/png", sizeBytes: 68 } },
        { type: "text", text: "B" },
      ],
    });
  });

  it("T1-04 & T2-04: anchors attachment writes to canonical directory (dev, ino), rejects symlinks/bombs/missing-MIME, and enforces turn/replay budgets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t104-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const proj = path.join(tmp, "proj");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideSentinel = path.join(outside, "sentinel.txt");
    fs.writeFileSync(outsideSentinel, "untouched");

    // 1. Symlinked .syn/attachments pointing outside OR inside project is rejected before writing any bytes
    fs.mkdirSync(path.join(proj, ".syn"), { recursive: true });
    fs.symlinkSync(outside, path.join(proj, ".syn", "attachments"));
    expect(() => writeVerifiedAttachmentFile(proj, `${randomUUID()}-a.png`, pngBytes())).toThrow();
    expect(fs.readdirSync(outside)).toEqual(["sentinel.txt"]);
    expect(fs.readFileSync(outsideSentinel, "utf8")).toBe("untouched");

    fs.unlinkSync(path.join(proj, ".syn", "attachments"));
    const internalAlias = path.join(proj, "alias-dir");
    fs.mkdirSync(internalAlias, { recursive: true });
    fs.symlinkSync(internalAlias, path.join(proj, ".syn", "attachments"));
    expect(() => writeVerifiedAttachmentFile(proj, `${randomUUID()}-b.png`, pngBytes())).toThrow();
    expect(fs.readdirSync(internalAlias)).toEqual([]);
    fs.unlinkSync(path.join(proj, ".syn", "attachments"));

    // 2. Controlled FS double simulating mid-write parent directory identity drift & write failure -> 0 published refs, 0 temp files
    let swapIno = false;
    const fakeOps: AttachmentFsOps = {
      ...fs,
      lstatSync: ((p: fs.PathLike, opts?: unknown) => {
        const st = fs.lstatSync(p, opts as never);
        if (swapIno && String(p).endsWith(path.join(".syn", "attachments"))) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: Number(st.ino) + 999999 });
        }
        return st;
      }) as typeof fs.lstatSync,
      writeSync: ((fd: number, buf: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
        const written = fs.writeSync(fd, buf, offset, length, position);
        swapIno = true;
        return written;
      }) as typeof fs.writeSync,
    };
    expect(() => writeVerifiedAttachmentFile(proj, `${randomUUID()}-drift.png`, pngBytes(), fakeOps)).toThrow(/identity drifted/i);
    expect(fs.readdirSync(path.join(proj, ".syn", "attachments"))).toEqual([]);

    const enospcOps: AttachmentFsOps = {
      ...fs,
      writeSync: (() => {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }) as typeof fs.writeSync,
    };
    expect(() => writeVerifiedAttachmentFile(proj, `${randomUUID()}-fail.png`, pngBytes(), enospcOps)).toThrow(/ENOSPC/);
    expect(fs.readdirSync(path.join(proj, ".syn", "attachments"))).toEqual([]);

    // 3. T2-04: Missing MIME, >10 MiB raw string, decompression bomb header (50000x50000), and 20-image / 32 MiB turn budgets
    expect(saveAssistantImageAttachmentDetailed(proj, undefined, pngBytes().toString("base64"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("MIME"),
    });
    const hugeRaw = "A".repeat(15 * 1024 * 1024);
    expect(saveAssistantImageAttachmentDetailed(proj, "image/png", hugeRaw)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("10 MiB"),
    });
    // Craft PNG header with 50000 x 50000 dimensions
    const bombPng = Buffer.from(makePngWithExactPayload([1, 2, 3]));
    bombPng.writeUInt32BE(50000, 16);
    bombPng.writeUInt32BE(50000, 20);
    expect(saveAssistantImageAttachmentDetailed(proj, "image/png", bombPng.toString("base64"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("像素尺寸异常"),
    });

    const budget = { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES, remainingCount: MAX_ASSISTANT_TURN_IMAGES };
    for (let i = 0; i < MAX_ASSISTANT_TURN_IMAGES; i++) {
      expect(saveAssistantImageAttachmentDetailed(proj, "image/png", pngBytes().toString("base64"), budget).ok).toBe(true);
    }
    expect(saveAssistantImageAttachmentDetailed(proj, "image/png", pngBytes().toString("base64"), budget)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("上限"),
    });
    expect(saveAssistantImageAttachment(proj, "image/jpeg", pngBytes().toString("base64"))).toBeUndefined();
  });

  it("T1-02/F-26: elides cross-chunk images everywhere, keeps unregistered tokens verbatim on functional surfaces, and redacts diagnostic logs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t102-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const rawB64 = makePngWithExactPayload([12, 34, 56], 180).toString("base64");
    const b64Mid = Math.floor(rawB64.length / 2);

    // Unit check on stream sanitizer + blackbox multiline image continuation
    const stream = createPublicStreamSanitizer();
    const sOut =
      stream.push("prefix data:image/p") +
      stream.push("ng;base64," + rawB64.slice(0, 30)) +
      stream.push(rawB64.slice(30) + " mid Bearer ") +
      stream.push(syntheticSentinels.bearer + " Cookie: sid=") +
      stream.push(syntheticSentinels.cookie + " https://x.invalid/cb?access_token=") +
      stream.push(syntheticSentinels.queryToken + " tail") +
      stream.flush();
    expect(sOut).toContain("[image omitted]");
    expect(sOut).toContain("tail");
    for (const secret of [rawB64.slice(0, 24), rawB64.slice(30, 60), syntheticSentinels.bearer, syntheticSentinels.cookie, syntheticSentinels.queryToken]) {
      expect(sOut).not.toContain(secret);
    }

    const stderrStream = new PassThrough();
    pipeStreamToBlackbox(stderrStream, createBlackboxLogger({ name: "stderr-test", dataDir: tmp }), "acp/stderr");
    stderrStream.write(`warn payload data:image/png;base64,${rawB64.slice(0, b64Mid)}\n`);
    stderrStream.write(`${rawB64.slice(b64Mid)}\n`);
    stderrStream.write(`after-line Cookie: session=${syntheticSentinels.cookie}\n`);
    stderrStream.end();
    await new Promise((r) => setTimeout(r, 30));
    const bbLog = fs.readFileSync(path.join(tmp, "logs", "stderr-test.log"), "utf8");
    expect(bbLog).toContain("[image omitted]");
    expect(bbLog).not.toContain(rawB64.slice(b64Mid, b64Mid + 32));
    expect(bbLog).not.toContain(syntheticSentinels.cookie);

    // Full AcpEngine test with ZERO registered MCP secrets
    const agentScript = path.join(tmp, "split-leak-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") return emit({ id, result: { protocolVersion: 1 } });
        if (method === "session/new") return emit({ id, result: { sessionId: "sid-t102" } });
        if (method !== "session/prompt") return emit({ id, result: {} });
        const sid = params.sessionId;
        const up = (u) => emit({ method: "session/update", params: { sessionId: sid, update: u } });
        console.error("stderr-img data:image/png;base64,${rawB64.slice(0, b64Mid)}");
        console.error("${rawB64.slice(b64Mid)}");
        up({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think Cookie: tok=" } });
        up({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "${syntheticSentinels.cookie} done " } });
        up({ sessionUpdate: "tool_call", toolCallId: "tc-title", title: "curl -H Authorization: Bearer ${syntheticSentinels.bearer} https://u.invalid?token=${syntheticSentinels.queryToken}", status: "completed" });
        up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "start data:image/pn" } });
        up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "g;base64,${rawB64.slice(0, b64Mid)}" } });
        up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${rawB64.slice(b64Mid)} link https://a.invalid?api_key=" } });
        up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${syntheticSentinels.queryToken} finish" } });
        emit({ id, result: { stopReason: "end_turn" } });
      });
      `,
      { mode: 0o600 },
    );

    const f = await fixture({
      authToken: "t102-tok",
      entries: [
        { id: "plain-acp", label: "Plain", installed: true, command: process.execPath, args: [agentScript], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] },
      ],
    });
    const rawWsFrames: string[] = [];
    const { epoch, seq } = await f.client.snapshot();
    const wsAbort = new AbortController();
    const rawWs = await f.client.openSocket(epoch, seq, wsAbort.signal);
    rawWs.addEventListener("message", (ev) => rawWsFrames.push(String(ev.data)));
    await new Promise<void>((resolve, reject) => {
      rawWs.addEventListener("open", () => resolve(), { once: true });
      rawWs.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    onTestFinished(() => {
      wsAbort.abort();
      rawWs.close();
    });

    const { threadId } = await f.thread("plain-acp");
    await f.message(threadId, "go");
    const detail = await f.done(threadId);
    await expect.poll(() => rawWsFrames.some((fr) => fr.includes("finish"))).toBe(true);

    const diskJsonl = fs.readFileSync(path.join(f.dataDir, "threads", `${threadId}.jsonl`), "utf8");
    const kernelLog = fs.readFileSync(path.join(f.dataDir, "logs", "kernel.log"), "utf8");
    const functionalWs = rawWsFrames.join("\n");
    const functionalDetail = JSON.stringify(detail);
    const functionalTranscript = [functionalWs, diskJsonl, functionalDetail].join("\n");
    for (const sentinel of [syntheticSentinels.bearer, syntheticSentinels.cookie, syntheticSentinels.queryToken]) {
      expect(functionalWs).toContain(sentinel);
      expect(diskJsonl).toContain(sentinel);
      expect(functionalDetail).toContain(sentinel);
      expect(kernelLog).not.toContain(sentinel);
    }
    for (const imageFragment of [rawB64.slice(0, 32), rawB64.slice(b64Mid, b64Mid + 32)]) {
      expect(functionalTranscript).not.toContain(imageFragment);
      expect(kernelLog).not.toContain(imageFragment);
    }
  });

  it("T1-05 & T1-06: recovers pre-response session/load A/img/B & pure-image turns without duplicating on reload, and deduplicates replay by turn boundary + SHA-256", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t105-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Two distinct PNGs with IDENTICAL byte length!
    const pngRed = makePngWithExactPayload([240, 20, 20], 32);
    const pngBlue = makePngWithExactPayload([20, 40, 240], 32);
    expect(pngRed.length).toBe(pngBlue.length);
    expect(sha256(pngRed)).not.toBe(sha256(pngBlue));

    const stateFile = path.join(tmp, "agent-mode.json");
    fs.writeFileSync(stateFile, JSON.stringify({ mode: "init", promptTurn: 0 }));

    const agentScript = path.join(tmp, "load-replay-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
      const fs = require("node:fs");
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      const redB64 = ${JSON.stringify(pngRed.toString("base64"))};
      const blueB64 = ${JSON.stringify(pngBlue.toString("base64"))};
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
        if (method === "initialize") {
          return emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        }
        if (method === "session/new") {
          return emit({ id, result: { sessionId: "sid-persist" } });
        }
        if (method === "session/load") {
          const sid = params.sessionId;
          const up = (u) => emit({ method: "session/update", params: { sessionId: sid, update: u } });
          if (st.mode === "fail_load") {
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "ghost-turn" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
            return emit({ id, error: { code: "load_error", message: "cannot load session" } });
          }
          // Emit existing turn-1 PLUS two missing historical turns (A/img/B and pure img) BEFORE replying to session/load!
          up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "seed-1" } });
          up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "seed-reply" } });
          up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "missing-ab" } });
          up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A" } });
          up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
          up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
          up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "missing-pure" } });
          up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
          return emit({ id, result: { sessionId: sid } });
        }
        if (method === "session/prompt") {
          st.promptTurn += 1;
          fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
          const sid = params.sessionId;
          const up = (u) => emit({ method: "session/update", params: { sessionId: sid, update: u } });
          const promptText = params.prompt[0].text;
          if (promptText.endsWith("seed-1")) {
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "seed-reply" } });
          } else if (promptText.endsWith("after-load-1") || promptText.endsWith("after-load-2")) {
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + st.promptTurn } });
          } else if (promptText.endsWith("eq-size-turn-1")) {
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
          } else if (promptText.endsWith("eq-size-turn-2")) {
            // Replay turn 1 (redB64) then emit turn 2 (blueB64 — SAME byte size, different pixels!)
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "eq-size-turn-1" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
          } else if (promptText.endsWith("same-img-resend")) {
            // Replay previous turn (blueB64) then intentionally re-send the EXACT SAME blueB64 in the new turn!
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "eq-size-turn-2" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
          } else if (promptText.endsWith("ab-swap-1")) {
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
          } else if (promptText.endsWith("ab-swap-2")) {
            // Single-segment prefix replay or two-segment replay with same A/B text and swapped image!
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "ab-swap-1" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
            up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
          } else if (promptText.endsWith("same-user-text")) {
            st.sameUserCount = (st.sameUserCount || 0) + 1;
            fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
            if (st.sameUserCount === 1) {
              up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
            } else {
              // Replay the previous identical user turn first, then the real current identical user turn.
              up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
              up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: redB64 } });
              up({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
              up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: blueB64 } });
            }
          } else if (promptText.endsWith("bad-inline-img")) {
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前文-" } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: Buffer.from("corrupt").toString("base64") } });
            up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "-有效后文" } });
          }
          emit({ id, result: { stopReason: "end_turn" } });
        }
      });
      `,
      { mode: 0o600 },
    );

    const f = await fixture({
      entries: [
        { id: "lr", label: "LR", installed: true, command: process.execPath, args: [agentScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      ],
    });
    const { threadId, projectId } = await f.thread("lr");

    // 1. Seed Turn 1, restart kernel so next turn triggers real session/load
    await f.message(threadId, "seed-1");
    await f.done(threadId);
    await f.restart();

    // First test failed session/load -> 0 ghost items & 0 staged files left behind
    fs.writeFileSync(stateFile, JSON.stringify({ mode: "fail_load", promptTurn: 1 }));
    await f.message(threadId, "trigger-fail-load");
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("load_error");
    const attDir = path.join(f.root, ".syn", "attachments");
    if (fs.existsSync(attDir)) {
      expect(fs.readdirSync(attDir)).toEqual([]);
    }
    const afterFailItems = (await f.client.getThreadDetail(threadId)).items;
    expect(afterFailItems.some((i) => i.type === "user" && i.text === "ghost-turn")).toBe(false);

    // Recover via retryLoad("retry") with valid session/load streaming missing A/img/B + pure image BEFORE load response!
    fs.writeFileSync(stateFile, JSON.stringify({ mode: "ok_load", promptTurn: 1 }));
    await f.client.retryLoad(threadId, { mode: "retry" });
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("idle");
    const loaded1 = await f.client.getThreadDetail(threadId);
    const recoveredAB = loaded1.items.find(
      (i): i is Extract<TranscriptItem, { type: "assistant" }> => i.type === "assistant" && i.text === "AB",
    )!;
    expect(recoveredAB).toBeTruthy();
    expect(recoveredAB.contentBlocks?.map((b) => b.type)).toEqual(["text", "image", "text"]);
    if (recoveredAB.contentBlocks?.[1]?.type === "image") {
      const raw1 = await f.client.getFileRaw(projectId, recoveredAB.contentBlocks[1].attachment.relPath, undefined, threadId);
      expect(Buffer.from(raw1.data)).toEqual(pngRed);
    }
    const recoveredPure = loaded1.items.find(
      (i): i is Extract<TranscriptItem, { type: "assistant" }> =>
        i.type === "assistant" && i.text === "" && i.contentBlocks?.length === 1,
    )!;
    expect(recoveredPure).toBeTruthy();
    if (recoveredPure.contentBlocks?.[0]?.type === "image") {
      const raw2 = await f.client.getFileRaw(projectId, recoveredPure.contentBlocks[0].attachment.relPath, undefined, threadId);
      expect(Buffer.from(raw2.data)).toEqual(pngBlue);
    }

    // Restart and run session/load a SECOND time -> 0 duplicate recovered items, 0 leftover .staged-* files!
    const countBeforeSecondLoad = loaded1.items.length;
    await f.restart();
    await f.message(threadId, "after-load-1");
    const loaded2 = await f.done(threadId);
    expect(loaded2.items.filter((i) => i.type === "assistant" && i.text === "AB")).toHaveLength(1);
    expect(loaded2.items.filter((i) => i.type === "assistant" && i.text === "" && i.contentBlocks?.length === 1)).toHaveLength(1);
    expect(loaded2.items.length).toBe(countBeforeSecondLoad + 2); // Only the new user + ok-2 assistant!
    expect(fs.readdirSync(attDir).filter((n) => n.startsWith(".staged-"))).toEqual([]);

    // 2. T1-06: Equal-byte-length different-pixel PNGs, intentional same-image resend, and same A/B text with swapped image
    const { threadId: tReplay, projectId: pReplay } = await f.thread("lr");
    await f.message(tReplay, "eq-size-turn-1");
    await f.done(tReplay);
    await f.message(tReplay, "eq-size-turn-2");
    await f.done(tReplay);
    await f.message(tReplay, "same-img-resend");
    await f.done(tReplay);
    await f.message(tReplay, "ab-swap-1");
    await f.done(tReplay);
    await f.message(tReplay, "ab-swap-2");
    await f.done(tReplay);
    await f.message(tReplay, "same-user-text");
    await f.done(tReplay);
    await f.message(tReplay, "same-user-text");
    await f.done(tReplay);
    await f.message(tReplay, "bad-inline-img");
    const replayDetail = await f.done(tReplay);

    const replayAssistants = replayDetail.items.filter(
      (i): i is Extract<TranscriptItem, { type: "assistant" }> => i.type === "assistant",
    );
    expect(replayAssistants).toHaveLength(8);
    const getFirstImgSha = async (item: Extract<TranscriptItem, { type: "assistant" }>) => {
      const imgBlock = item.contentBlocks?.find((b) => b.type === "image");
      expect(imgBlock?.type).toBe("image");
      const raw = await f.client.getFileRaw(pReplay, imgBlock?.type === "image" ? imgBlock.attachment.relPath : "", undefined, tReplay);
      return sha256(Buffer.from(raw.data));
    };
    expect(await getFirstImgSha(replayAssistants[0])).toBe(sha256(pngRed));
    expect(await getFirstImgSha(replayAssistants[1])).toBe(sha256(pngBlue)); // Equal-byte-size second image NOT swallowed!
    expect(await getFirstImgSha(replayAssistants[2])).toBe(sha256(pngBlue)); // Intentional same-image resend NOT swallowed!
    expect(await getFirstImgSha(replayAssistants[3])).toBe(sha256(pngRed));
    expect(await getFirstImgSha(replayAssistants[4])).toBe(sha256(pngBlue)); // Same A/B text with swapped image!
    expect(await getFirstImgSha(replayAssistants[5])).toBe(sha256(pngRed)); // First identical user text keeps its own image!
    expect(await getFirstImgSha(replayAssistants[6])).toBe(sha256(pngBlue)); // Identical-text replay boundary keeps only the new image!
    // T2-04: Invalid inline image leaves readable reason in-place and preserves subsequent valid text!
    expect(replayAssistants[7].text).toContain("前文-[图片未显示：");
    expect(replayAssistants[7].text).toContain("]-有效后文");
  });

  it("T1-03, T3-06 & T4-01: projects only public ACP tool content (blocking private rawOutput), hides cross-image <think> in compact view, reports UTF-8 bytes, and hides Copy Markdown on pure-image messages", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t103-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const privateSentinelA = "PRIVATE_RAW_DEBUG_SENTINEL_9001";
    const privateSentinelB = "PRIVATE_ONLY_OBJECT_SENTINEL_9002";
    const agentScript = path.join(tmp, "tool-public-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") return emit({ id, result: { protocolVersion: 1 } });
        if (method === "session/new") return emit({ id, result: { sessionId: "sid-tool" } });
        if (method !== "session/prompt") return emit({ id, result: {} });
        const sid = params.sessionId;
        const up = (u) => emit({ method: "session/update", params: { sessionId: sid, update: u } });
        // Tool 1: has ACP public content + private rawOutput object -> public content shown, private rawOutput excluded!
        up({
          sessionUpdate: "tool_call",
          toolCallId: "t-both",
          title: "执行构建",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "公开构建完成 120ms" } }],
          rawOutput: { internalDebug: "${privateSentinelA}", rawHandle: { secretState: 42 } },
        });
        // Tool 2: ONLY ACP public content (no rawOutput) -> still displayed!
        up({
          sessionUpdate: "tool_call",
          toolCallId: "t-content-only",
          title: "语法检查",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "0 warnings, 0 errors" } }],
        });
        // Tool 3: no content, rawOutput has mixed public summary + private debug field -> private debug stripped!
        up({
          sessionUpdate: "tool_call",
          toolCallId: "t-mixed-obj",
          title: "混合输出工具",
          status: "failed",
          rawOutput: { error: "公开失败原因：连接拒绝", privateTrace: "${privateSentinelB}" },
        });
        up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "完成" } });
        emit({ id, result: { stopReason: "end_turn" } });
      });
      `,
      { mode: 0o600 },
    );

    const f = await fixture({
      entries: [
        { id: "tp", label: "TP", installed: true, command: process.execPath, args: [agentScript], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] },
      ],
    });
    const { threadId } = await f.thread("tp");
    await f.message(threadId, "run");
    const detail = await f.done(threadId);
    const jsonl = fs.readFileSync(path.join(f.dataDir, "threads", `${threadId}.jsonl`), "utf8");
    expect(jsonl).not.toContain(privateSentinelA);
    expect(jsonl).not.toContain(privateSentinelB);
    expect(JSON.stringify(detail)).not.toContain(privateSentinelA);
    expect(JSON.stringify(detail)).not.toContain(privateSentinelB);

    const { host: fullHost } = await mount(h(ChatTranscript, { items: detail.items, nodeId: "n", projectId: "p", threadId }));
    expect(fullHost.textContent).not.toContain(privateSentinelA);
    expect(fullHost.textContent).not.toContain(privateSentinelB);
    await act(async () => {
      fullHost.querySelector("details[data-chat-process] summary")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(fullHost.textContent).toContain("公开构建完成 120ms");
    expect(fullHost.textContent).toContain("0 warnings, 0 errors");
    expect(fullHost.textContent).toContain("公开失败原因：连接拒绝");
    expect(fullHost.textContent).not.toContain(privateSentinelA);
    expect(fullHost.textContent).not.toContain(privateSentinelB);

    // T3-06: Same character length (620) in ASCII vs Chinese reports true UTF-8 byte counts (620 vs 1860)
    const asciiSummary = summarizeToolOutput("a".repeat(620));
    const zhSummary = summarizeToolOutput("中".repeat(620));
    expect(asciiSummary).toMatchObject({ truncated: true, bytes: 620 });
    expect(zhSummary).toMatchObject({ truncated: true, bytes: 1860 });

    // T1-03: Cross-image <think> span hidden in compact view
    vi.spyOn(wb, "loadFileRawBlobUrl").mockResolvedValue("blob:http://localhost/pic");
    const crossThinkItem: TranscriptItem = {
      type: "assistant",
      threadId: "t",
      itemId: "a-think",
      createdAt: "2026-01-01T00:00:00Z",
      text: "公开开头 <think>私密前半段私密后半段</think> 公开结尾",
      contentBlocks: [
        { type: "text", text: "公开开头 <think>私密前半段" },
        { type: "image", attachment: { relPath: ".syn/attachments/secret-think.png", mimeType: "image/png", sizeBytes: 68 } },
        { type: "text", text: "私密后半段</think> 公开结尾" },
      ],
    };
    const { host: compactHost } = await mount(
      h(ChatTranscript, { items: [crossThinkItem], compact: true, nodeId: "n", projectId: "p", threadId: "t" }),
    );
    expect(compactHost.textContent).toContain("公开开头");
    expect(compactHost.textContent).toContain("公开结尾");
    expect(compactHost.textContent).not.toContain("私密前半段");
    expect(compactHost.textContent).not.toContain("私密后半段");
    expect(compactHost.querySelector('[data-content-block="image"]')).toBeNull();

    // T4-01: Pure-image message hides "复制全文", while mixed text+image message keeps "复制全文"
    const pureImageAssistant: TranscriptItem = {
      type: "assistant",
      threadId: "t",
      itemId: "a-pure-img",
      createdAt: "2026-01-01T00:00:01Z",
      text: "",
      contentBlocks: [{ type: "image", attachment: { relPath: ".syn/attachments/only.png", mimeType: "image/png", sizeBytes: 68 } }],
    };
    const mixedAssistant: TranscriptItem = {
      type: "assistant",
      threadId: "t",
      itemId: "a-mixed-img",
      createdAt: "2026-01-01T00:00:02Z",
      text: "带图说明",
      contentBlocks: [
        { type: "text", text: "带图说明" },
        { type: "image", attachment: { relPath: ".syn/attachments/with-text.png", mimeType: "image/png", sizeBytes: 68 } },
      ],
    };
    const { host: copyCheckHost } = await mount(
      h(ChatTranscript, { items: [pureImageAssistant, mixedAssistant], nodeId: "n", projectId: "p", threadId: "t", onFork: () => {} }),
    );
    expect(copyCheckHost.querySelector('[data-item-id="a-pure-img"] button[aria-label="复制全文"]')).toBeNull();
    expect(copyCheckHost.querySelector('[data-item-id="a-mixed-img"] button[aria-label="复制全文"]')).toBeTruthy();
  });
});

describe("A2 · I-5b (5 standard syntaxes + T2-03 linked remote images + T3-01 bare/ref images + T3-02 resolve retry + N2-03 extensionless image)", () => {
  it("resolves 5 standard syntaxes + bare relative + reference defs, neutralizes linked/ref remote images with 0 openExternal calls, recovers resolve errors, and handles N2-03", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-img-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const proj = path.join(tmp, "proj");
    fs.mkdirSync(path.join(proj, "assets"), { recursive: true });
    const cases = imageCases(proj);
    for (const rel of cases.files) {
      const full = path.join(proj, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, pngBytes());
    }
    fs.writeFileSync(path.join(proj, "assets/bare.png"), pngBytes());
    fs.writeFileSync(cases.outsideFile, pngBytes());
    fs.writeFileSync(path.join(proj, "README.md"), "# readme");

    ensureTestStorage();
    const snap = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n", displayName: "Node", hostname: "h", osKind: "linux" },
      entries: [],
      projects: [{ projectId: "p", machineId: "n", name: "Proj", cwd: proj, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }],
      threads: [{ threadId: "t", projectId: "p", entryId: "ag", title: "T", status: "idle", archived: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", lastActivityAt: "2026-01-01T00:00:00Z" }],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    wb.useWorkbench.setState({
      nodes: { n: { config: { nodeId: "n", label: "Node", baseUrl: "http://127.0.0.1:9", token: "", isLocal: false }, status: "online", snapshot: snap } },
      selected: { nodeId: "n", threadId: "t" },
      pendingFilePreview: undefined,
    });

    const externalOpened: string[] = [];
    (window as unknown as { synDesktop: unknown }).synDesktop = {
      platform: "linux",
      saveNodes: async () => {},
      deleteNode: async () => {},
      openExternal: vi.fn(async (url: string) => {
        externalOpened.push(url);
      }),
    };
    onTestFinished(() => {
      delete (window as unknown as { synDesktop?: unknown }).synDesktop;
    });

    let scanCalls = 0;
    let failNextResolve = false;
    const resolveSpy = vi.spyOn(wb, "resolveProjectFiles").mockImplementation(async (_n, _p, body) => {
      scanCalls++;
      if (failNextResolve) {
        failNextResolve = false;
        throw new Error("simulated resolve transport error");
      }
      return resolveLocalNodeFileCandidates(makeLocalLocatorCtx(), proj, body.candidates);
    });
    const rawRequests: Array<{ relPath: string; fallbackMime?: string }> = [];
    vi.spyOn(wb, "loadFileRawBlobUrl").mockImplementation(async (_n, _p, relPath, _sig, _tid, fallbackMime) => {
      rawRequests.push({ relPath, fallbackMime });
      return `blob:http://localhost/${encodeURIComponent(relPath)}`;
    });
    const fetchSpy = vi.fn(() => Promise.reject(new Error("unexpected network fetch")));
    vi.stubGlobal("fetch", fetchSpy);

    // 1. Standard 5 syntaxes + bare relative `assets/bare.png` + `./media/pixel.png` + reference-style local image `![ref][loc]`
    const extendedLocalSyntaxes = [
      ...cases.local,
      "assets/bare.png",
      "./media/pixel.png",
      "![ref-local][loc]\n\n[loc]: media/pixel.png",
    ];
    for (const [idx, syntax] of extendedLocalSyntaxes.entries()) {
      const { host } = await mount(
        h(MarkdownBody, { text: `前 ${syntax} 后`, messageId: `loc-ext-${idx}`, nodeId: "n", projectId: "p", threadId: "t" }),
      );
      await act(async () => { await Promise.resolve(); });
      const img = host.querySelector<HTMLImageElement>('img[data-lightbox-image="true"]');
      expect(img?.src, `local syntax #${idx}: ${syntax}`).toMatch(/^blob:http:\/\/localhost\//);
    }

    // 2. T2-03 + T3-01: Standard HTTP/HTTPS, link-wrapped remote image, and reference-style remote image
    // Aligned with owner decision 2026-12-30 21:21 (v0.3.26): all chat remote images display directly via <img> (no-referrer, lazy), never wrapped in bare <a> or triggering openExternal on image click.
    externalOpened.length = 0;
    rawRequests.length = 0;
    const remoteVariants = [
      cases.remote,
      "![http](http://remote.invalid/p.png)",
      "[![linked](https://cdn.fixture.invalid/banner.png)](https://cdn.fixture.invalid/banner.png)",
      "[![linked-other](https://img.fixture.invalid/pic.webp)](https://landing.fixture.invalid/click)",
      "![ref-remote][rem]\n\n[rem]: https://ref.fixture.invalid/hero.png",
      "[![ref-wrapped][rem2]][lnk2]\n\n[rem2]: https://wrap.fixture.invalid/a.png\n[lnk2]: https://wrap.fixture.invalid/a.png",
    ];
    for (const [idx, md] of remoteVariants.entries()) {
      const { host } = await mount(
        h(MarkdownBody, { text: `A\n\n${md}\n\nB`, messageId: `rem-v-${idx}`, nodeId: "n", projectId: "p", threadId: "t", allowRemoteImages: true }),
      );
      expect(host.querySelector("[data-remote-image]"), `remote variant #${idx} must not render legacy placeholder`).toBeNull();
      expect(host.querySelector("a"), `remote variant #${idx} must not render <a>`).toBeNull();
      const img = host.querySelector<HTMLImageElement>('img[data-lightbox-image="true"]');
      expect(img, `remote variant #${idx} renders <img>`).toBeTruthy();
      expect(img?.getAttribute("referrerpolicy"), `remote variant #${idx} referrerpolicy`).toBe("no-referrer");
      expect(img?.getAttribute("loading"), `remote variant #${idx} loading`).toBe("lazy");
      const trigger = img?.closest("button") ?? img!;
      await act(async () => {
        trigger.click();
      });
      // Close lightbox so subsequent iterations start clean
      const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]');
      expect(closeBtn).toBeTruthy();
      await act(async () => {
        closeBtn!.click();
      });
    }
    expect(externalOpened).toEqual([]);
    expect(rawRequests).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Positive control for openExternal: ordinary web link DOES call openExternal!
    const { host: webLinkHost } = await mount(
      h(MarkdownBody, { text: "[普通网页链接](https://docs.fixture.invalid/guide)", messageId: "web-pos", nodeId: "n", projectId: "p", threadId: "t" }),
    );
    await act(async () => {
      webLinkHost.querySelector("a")!.click();
    });
    expect(externalOpened).toEqual(["https://docs.fixture.invalid/guide"]);

    // 3. T3-02: Resolve transport failure renders explicit retry without background storm, and single click recovers in place
    failNextResolve = true;
    const scansBeforeErr = scanCalls;
    const { host: errResolveHost } = await mount(
      h(MarkdownBody, { text: "请看 `media/pixel.png`", messageId: "res-err-1", nodeId: "n", projectId: "p", threadId: "t" }),
    );
    await act(async () => { await Promise.resolve(); });
    expect(scanCalls - scansBeforeErr).toBe(1);
    expect(errResolveHost.querySelector('[data-image-rejected="resolve-error"]')?.textContent).toContain("media/pixel.png");
    await new Promise((r) => setTimeout(r, 30));
    expect(scanCalls - scansBeforeErr).toBe(1); // Zero background retry storm!
    await act(async () => {
      errResolveHost.querySelector<HTMLButtonElement>('[data-image-rejected="resolve-error"] button')!.click();
    });
    await act(async () => { await Promise.resolve(); });
    expect(scanCalls - scansBeforeErr).toBe(2);
    expect(errResolveHost.querySelectorAll('img[data-lightbox-image="true"]')).toHaveLength(1);

    // 4. N2-03: Extensionless structured image attachment with mimeType="image/png" loads & decodes; unpreviewable slot shows visible filename
    rawRequests.length = 0;
    const extlessPath = `.syn/attachments/${randomUUID()}-clipboard-image`;
    const { host: extlessHost } = await mount(
      h(ProjectImage, { src: extlessPath, alt: "clipboard-image", mimeType: "image/png", contextNodeId: "n", contextProjectId: "p", contextThreadId: "t" }),
    );
    await act(async () => { await Promise.resolve(); });
    expect(rawRequests).toEqual([{ relPath: extlessPath, fallbackMime: "image/png" }]);
    expect(extlessHost.querySelector('img[data-lightbox-image="true"]')).toBeTruthy();

    const { host: unpreviewableHost } = await mount(
      h(ProjectImage, { src: ".syn/attachments/no-ext-unknown", alt: "readable-attachment-name", contextNodeId: "n", contextProjectId: "p", contextThreadId: "t" }),
    );
    expect(unpreviewableHost.querySelector("[data-image-unpreviewable]")?.textContent).toContain("readable-attachment-name");

    // 5. Retain 10 vs 100 streaming token guardrail
    const streamTarget = cases.local.join(" ");
    for (const chunks of [10, 100]) {
      const before = scanCalls;
      const { root } = await mount(
        h(MarkdownBody, { text: "", messageId: `s-${chunks}`, nodeId: "n", projectId: "p", threadId: "t", isStreaming: true }),
      );
      for (let i = 1; i <= chunks; i++) {
        const prefix = streamTarget.slice(0, Math.ceil((streamTarget.length * i) / chunks));
        await act(async () => {
          root.render(h(MarkdownBody, { text: prefix, messageId: `s-${chunks}`, nodeId: "n", projectId: "p", threadId: "t", isStreaming: true }));
        });
      }
      expect(scanCalls - before).toBe(0);
      await act(async () => {
        root.render(h(MarkdownBody, { text: streamTarget, messageId: `s-${chunks}`, nodeId: "n", projectId: "p", threadId: "t", isStreaming: false }));
      });
      await act(async () => { await Promise.resolve(); });
      expect(scanCalls - before).toBe(1);
      expect(resolveSpy).toHaveBeenCalled();
    }
  });
});

describe("A2 · I-6 + E-1 (Over-limit vision fixtures, picker/drop parity, authoritative user text, draft persistence & queue edit)", () => {
  it("T2-07 + E-1: enforces all 4 E-1 over-limit fixtures with 0 silent path-only downgrades, avoids eager base64 on non-vision, and restricts post-error fallback to unsupported_image", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-e1-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const smallPngs = [1, 2, 3, 4, 5].map((n) => makePngWithExactPayload([n * 30, 80, 120], 64));
    const png45MiB = makePngWithExactPayload([90, 10, 10], Math.floor(4.5 * 1024 * 1024));
    const png33MiB_A = makePngWithExactPayload([10, 90, 10], Math.floor(3.3 * 1024 * 1024));
    const png33MiB_B = makePngWithExactPayload([10, 10, 90], Math.floor(3.3 * 1024 * 1024));
    const png33MiB_C = makePngWithExactPayload([90, 90, 10], Math.floor(3.3 * 1024 * 1024));
    const png33MiB_D = makePngWithExactPayload([90, 10, 90], Math.floor(3.3 * 1024 * 1024));
    const gifBytes = makeGifBytes();
    const csvBytes = Buffer.from("col1,col2\n1,2\n", "utf8");

    const callsLog = path.join(tmp, "acp-prompts.jsonl");
    const agentScript = path.join(tmp, "e1-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const supportsImage = process.argv[2] === "true";
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      let promptCalls = 0;
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") {
          return emit({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: supportsImage } } } });
        }
        if (method === "session/new") {
          emit({ method: "session/update", params: { sessionId: "sid-e1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", input: { hint: "路径" } }] } } });
          return emit({ id, result: { sessionId: "sid-e1" } });
        }
        if (method === "session/set_model") return emit({ id, result: {} });
        if (method !== "session/prompt") return emit({ id, result: {} });
        promptCalls += 1;
        const textBlock = params.prompt.find((b) => b.type === "text")?.text ?? "";
        const imgs = params.prompt.filter((b) => b.type === "image").map((b) => ({
          mimeType: b.mimeType,
          sha256: crypto.createHash("sha256").update(Buffer.from(b.data, "base64")).digest("hex"),
        }));
        fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ call: promptCalls, textBlock, imgs }) + "\\n");
        if (textBlock.includes("TRIGGER_VISION_WORD_OVERLOAD")) {
          return emit({ id, error: { code: "rate_limit", message: "vision multimodal model server busy", data: { code: "rate_limit", status: 429 } } });
        }
        if (textBlock.includes("TRIGGER_TRUE_UNSUPPORTED_IMAGE") && imgs.length > 0) {
          return emit({ id, error: { code: "unsupported_modality", message: "selected model does not support images", data: { code: "unsupported_modality", status: 400 } } });
        }
        emit({ method: "session/update", params: { sessionId: "sid-e1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        emit({ id, result: { stopReason: "end_turn" } });
      });
      `,
      { mode: 0o600 },
    );

    const f = await fixture({
      entries: [
        { id: "vision", label: "Vision", installed: true, command: process.execPath, args: [agentScript, "true"], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] },
        { id: "agy", label: "AGY", installed: true, command: process.execPath, args: [agentScript, "true"], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [{ modelId: "gemini-3-pro", name: "Gemini" }] },
        { id: "blind", label: "Blind", installed: true, command: process.execPath, args: [agentScript, "false"], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] },
      ],
    });

    const readPromptCalls = () =>
      fs.existsSync(callsLog)
        ? fs.readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];

    // E-1 ①: 5 images at once -> first 4 delivered as image blocks in exact SHA-256 order + explicit notice naming img-5.png (数量限制)
    const tFive = await f.thread("vision");
    const fiveUploaded = [];
    for (let i = 0; i < 5; i++) {
      const u = await f.client.uploadAttachment(tFive.projectId, {
        threadId: tFive.threadId,
        fileName: `img-${i + 1}.png`,
        mimeType: "image/png",
        contentBase64: smallPngs[i].toString("base64"),
      });
      fiveUploaded.push({ ...u, name: `img-${i + 1}.png` });
    }
    await f.client.sendMessage(tFive.threadId, { requestId: randomUUID(), text: "五图测试", attachments: fiveUploaded });
    const dFive = await f.done(tFive.threadId);
    const callFive = readPromptCalls().at(-1)!;
    expect(callFive.imgs).toEqual(smallPngs.slice(0, 4).map((b) => ({ mimeType: "image/png", sha256: sha256(b) })));
    expect(dFive.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringMatching(/img-5\.png.*数量限制/) },
    ]);

    // E-1 ②: Single 4.5 MiB PNG -> 0 image blocks + explicit notice naming retina-45mb.png (单张图片超过 3.5 MiB)
    const tBigSingle = await f.thread("vision");
    const upBig = await f.client.uploadAttachment(tBigSingle.projectId, {
      threadId: tBigSingle.threadId,
      fileName: "retina-45mb.png",
      mimeType: "image/png",
      contentBase64: png45MiB.toString("base64"),
    });
    await f.client.sendMessage(tBigSingle.threadId, {
      requestId: randomUUID(),
      text: "单张大图",
      attachments: [{ ...upBig, name: "retina-45mb.png" }],
    });
    const dBigSingle = await f.done(tBigSingle.threadId);
    expect(readPromptCalls().at(-1)!.imgs).toEqual([]);
    expect(readPromptCalls().at(-1)!.textBlock).toContain(upBig.relPath);
    expect(dBigSingle.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringMatching(/retina-45mb\.png.*3\.5 MiB/) },
    ]);

    // E-1 ③: 4 × 3.3 MiB PNGs (>12 MiB total) -> first 3 delivered as image blocks + explicit notice naming batch-4.png (累计超过 12 MiB)
    const tTotalOver = await f.thread("vision");
    const batchBufs = [png33MiB_A, png33MiB_B, png33MiB_C, png33MiB_D];
    const batchUploaded = [];
    for (let i = 0; i < 4; i++) {
      const u = await f.client.uploadAttachment(tTotalOver.projectId, {
        threadId: tTotalOver.threadId,
        fileName: `batch-${i + 1}.png`,
        mimeType: "image/png",
        contentBase64: batchBufs[i].toString("base64"),
      });
      batchUploaded.push({ ...u, name: `batch-${i + 1}.png` });
    }
    await f.client.sendMessage(tTotalOver.threadId, { requestId: randomUUID(), text: "总大小超限", attachments: batchUploaded });
    const dTotalOver = await f.done(tTotalOver.threadId);
    expect(readPromptCalls().at(-1)!.imgs).toEqual(batchBufs.slice(0, 3).map((b) => ({ mimeType: "image/png", sha256: sha256(b) })));
    expect(dTotalOver.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringMatching(/batch-4\.png.*12 MiB/) },
    ]);

    // E-1 ④: GIF sent to AGY entry -> 0 image blocks + explicit notice naming anim.gif (不支持 GIF 格式直传)
    const tAgyGif = await f.thread("agy");
    const upGif = await f.client.uploadAttachment(tAgyGif.projectId, {
      threadId: tAgyGif.threadId,
      fileName: "anim.gif",
      mimeType: "image/gif",
      contentBase64: gifBytes.toString("base64"),
    });
    const upCsv = await f.client.uploadAttachment(tAgyGif.projectId, {
      threadId: tAgyGif.threadId,
      fileName: "metrics.csv",
      mimeType: "text/csv",
      contentBase64: csvBytes.toString("base64"),
    });
    await f.client.sendMessage(tAgyGif.threadId, {
      requestId: randomUUID(),
      text: "请看 GIF 和 CSV",
      attachments: [
        { ...upGif, name: "anim.gif" },
        { ...upCsv, name: "metrics.csv" },
      ],
    });
    const dAgyGif = await f.done(tAgyGif.threadId);
    expect(readPromptCalls().at(-1)!.imgs).toEqual([]);
    expect(readPromptCalls().at(-1)!.textBlock).toContain(upGif.relPath);
    expect(readPromptCalls().at(-1)!.textBlock).toContain(upCsv.relPath);
    expect(dAgyGif.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringMatching(/anim\.gif.*GIF/) },
    ]);

    // T2-07: 4.5 MiB PNG sent to non-vision `blind` entry STILL emits proactive non-vision notice (without base64-encoding the 4.5 MiB file!)
    const inspectBlind = inspectPromptAttachments(f.root, [{ ...upBig, name: "retina-45mb.png" }], {
      supportsImages: false,
      allowGif: true,
    });
    expect(inspectBlind.imageBlocks).toEqual([]);
    expect(inspectBlind.noticeMessage).toContain("不支持直接识图");

    const tBlindBig = await f.thread("blind");
    const upBlindBig = await f.client.uploadAttachment(tBlindBig.projectId, {
      threadId: tBlindBig.threadId,
      fileName: "blind-45mb.png",
      mimeType: "image/png",
      contentBase64: png45MiB.toString("base64"),
    });
    await f.client.sendMessage(tBlindBig.threadId, {
      requestId: randomUUID(),
      text: "无视觉发大图",
      attachments: [{ ...upBlindBig, name: "blind-45mb.png" }],
    });
    const dBlindBig = await f.done(tBlindBig.threadId);
    expect(readPromptCalls().at(-1)!.textBlock).toContain(upBlindBig.relPath);
    expect(dBlindBig.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringContaining("不支持直接识图") },
    ]);

    // T2-07: Slash command with image emits explicit slash-command downgrade notice
    const tSlash = await f.thread("vision");
    const upSlash = await f.client.uploadAttachment(tSlash.projectId, {
      threadId: tSlash.threadId,
      fileName: "slash.png",
      mimeType: "image/png",
      contentBase64: smallPngs[0].toString("base64"),
    });
    const upSlashPdf = await f.client.uploadAttachment(tSlash.projectId, {
      threadId: tSlash.threadId,
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.4\n% v0.2.5 slash attachment fixture\n%%EOF\n", "utf8").toString("base64"),
    });
    await f.client.sendMessage(tSlash.threadId, {
      requestId: randomUUID(),
      text: "/review 看看这个",
      attachments: [
        { ...upSlash, name: "slash.png" },
        { ...upSlashPdf, name: "spec.pdf" },
      ],
    });
    const dSlash = await f.done(tSlash.threadId);
    const slashCall = readPromptCalls().at(-1)!;
    expect(slashCall.imgs).toEqual([]);
    expect(slashCall.textBlock).toBe(`/review 看看这个\n\n附件文件引用：\n${upSlash.relPath}\n${upSlashPdf.relPath}`);
    expect(dSlash.items.filter((i) => i.type === "system_error")).toMatchObject([
      { message: expect.stringContaining("斜杠命令") },
    ]);
    expect(dSlash.items.filter((i) => i.type === "system_error")[0]?.message).toContain("已改为发送文件引用");
    expect(dSlash.items.filter((i) => i.type === "system_error")[0]?.message).toContain("spec.pdf");

    // T2-07: Overload 429 mentioning "vision" MUST NOT trigger image-stripping retry (exactly 1 prompt call!); true unsupported_image DOES retry once!
    const tOverloadImg = await f.thread("vision");
    const upOv = await f.client.uploadAttachment(tOverloadImg.projectId, {
      threadId: tOverloadImg.threadId,
      fileName: "ov.png",
      mimeType: "image/png",
      contentBase64: smallPngs[0].toString("base64"),
    });
    const beforeOvCalls = readPromptCalls().length;
    await f.client.sendMessage(tOverloadImg.threadId, {
      requestId: randomUUID(),
      text: "TRIGGER_VISION_WORD_OVERLOAD",
      attachments: [{ ...upOv, name: "ov.png" }],
    });
    await expect.poll(async () => (await f.client.getThreadDetail(tOverloadImg.threadId)).thread.status).toBe("error");
    expect(readPromptCalls().length - beforeOvCalls).toBe(1);

    const tTrueFallback = await f.thread("vision");
    const upFb = await f.client.uploadAttachment(tTrueFallback.projectId, {
      threadId: tTrueFallback.threadId,
      fileName: "fb.png",
      mimeType: "image/png",
      contentBase64: smallPngs[0].toString("base64"),
    });
    const beforeFbCalls = readPromptCalls().length;
    await f.client.sendMessage(tTrueFallback.threadId, {
      requestId: randomUUID(),
      text: "TRIGGER_TRUE_UNSUPPORTED_IMAGE",
      attachments: [{ ...upFb, name: "fb.png" }],
    });
    const dFb = await f.done(tTrueFallback.threadId);
    expect(readPromptCalls().length - beforeFbCalls).toBe(2);
    expect(dFb.items.some((i) => i.type === "system_error" && i.message.includes("所选模型不支持图片，已改为发送图片路径"))).toBe(true);
  });

  it("G-09 T2-01: Claude CLI slash commands append PNG/PDF file references verbatim and emit matching notices", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-cli-slash-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const promptLog = path.join(tmp, "claude-prompts.jsonl");
    const cliScript = path.join(tmp, "claude-fixture");
    fs.writeFileSync(
      cliScript,
      "#!" + process.execPath + "\n" + `
      const fs = require("node:fs");
      const out = (v) => console.log(JSON.stringify(v));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const m = JSON.parse(line);
        if (m.type !== "user") return;
        fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(m.message.content) + "\\n");
        out({ type: "system", subtype: "init", session_id: "cli-sid", model: "main", permissionMode: "manual", slash_commands: ["review"] });
        out({ type: "assistant", message: { model: "main", usage: { input_tokens: 1 }, content: [{ type: "text", text: "ok" }] } });
        out({ type: "result", modelUsage: { main: { inputTokens: 1, contextWindow: 200000 } } });
      });
      `,
      { mode: 0o700 },
    );
    const f = await fixture({
      entries: [
        {
          id: "claude",
          label: "Claude fixture",
          installed: true,
          command: cliScript,
          transport: "claude-cli",
          capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true },
          models: [],
        },
      ],
    });
    const t = await f.thread("claude");
    const png = await f.client.uploadAttachment(t.projectId, {
      threadId: t.threadId,
      fileName: "ui.png",
      mimeType: "image/png",
      contentBase64: pngBytes().toString("base64"),
    });
    const pdf = await f.client.uploadAttachment(t.projectId, {
      threadId: t.threadId,
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.4\n% Claude slash fixture\n%%EOF\n", "utf8").toString("base64"),
    });
    await f.client.sendMessage(t.threadId, {
      requestId: randomUUID(),
      text: "/review 看看这个",
      attachments: [
        { ...png, name: "ui.png" },
        { ...pdf, name: "spec.pdf" },
      ],
    });
    const detail = await f.done(t.threadId);
    const prompts = fs.readFileSync(promptLog, "utf8").trim().split("\n");
    expect(JSON.parse(prompts.at(-1)!)).toBe(`/review 看看这个\n\n附件文件引用：\n${png.relPath}\n${pdf.relPath}`);
    const notices = detail.items.filter((i) => i.type === "system_error").map((i) => i.message);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("已改为发送文件引用");
    expect(notices[0]).toContain("ui.png");
    expect(notices[0]).toContain("非图片附件已作为文件引用发送");
    expect(notices[0]).toContain("spec.pdf");
  });

  it("T2-06: preserves authoritative user text (hand-typed paths once/twice, whitespace/newlines), probes unknown node health before send, restores legacy PDF/image without index, and supports queue edit", async () => {
    const uuid1 = "11111111-2222-3333-4444-555566667777";
    const attRel = `.syn/attachments/${uuid1}-report.pdf`;
    const imgRel = `.syn/attachments/22222222-3333-4444-5555-666666666666-pic.png`;

    // 1. Hand-typed same path once & twice in authoritative user message -> NEVER deleted!
    const typedOnce = `请检查 @${attRel} 的第 3 页`;
    const typedTwice = `对比 @${attRel} 和 @${attRel}`;
    expect(foldUserAttachmentMarkers(typedOnce, [{ relPath: attRel, name: "report.pdf" }], { userTextAuthoritative: true })).toBe(typedOnce);
    expect(foldUserAttachmentMarkers(typedTwice, [{ relPath: attRel, name: "report.pdf" }], { userTextAuthoritative: true })).toBe(typedTwice);

    // 2. Machine compat prefix (`createdBy: LEGACY_ATTACHMENT_COMPAT_PRODUCER`) + hand-typed path together -> strips ONLY machine compat prefix, keeps hand-typed path!
    const machinePlusHand = `@${attRel}\n请对比这里的 @${attRel} 差异`;
    expect(
      foldUserAttachmentMarkers(machinePlusHand, [{ relPath: attRel, name: "report.pdf" }], {
        createdBy: LEGACY_ATTACHMENT_COMPAT_PRODUCER,
      }),
    ).toBe(`请对比这里的 @${attRel} 差异`);

    // 3. Ambiguous historical message without createdBy where @path is embedded inside prose -> kept verbatim!
    expect(foldUserAttachmentMarkers(typedOnce, [{ relPath: attRel, name: "report.pdf" }])).toBe(typedOnce);

    // 4. Legacy JSONL item WITHOUT `attachments` index restores BOTH PDF capsule and image thumbnail on read projection without touching disk JSONL!
    const fToken = "t206-real-token";
    const f = await fixture({ authToken: fToken });
    const { threadId, projectId } = await f.thread();
    const jsonlFile = path.join(f.dataDir, "threads", `${threadId}.jsonl`);
    const legacyNoIndexLine =
      JSON.stringify({
        type: "user",
        threadId,
        itemId: "legacy-no-idx",
        createdAt: "2026-01-01T00:00:00Z",
        text: `@${attRel}\n@${imgRel}`,
      }) + "\n";
    fs.mkdirSync(path.dirname(jsonlFile), { recursive: true });
    fs.writeFileSync(jsonlFile, legacyNoIndexLine);
    const beforeSha = sha256(fs.readFileSync(jsonlFile));

    vi.spyOn(wb, "loadFileRawBlobUrl").mockResolvedValue("blob:http://localhost/legacy-img");
    const loaded = await f.client.getThreadDetail(threadId);
    const editedItems: Array<Extract<TranscriptItem, { type: "user" }>> = [];
    let copiedClipboard = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (t: string) => { copiedClipboard = t; }) },
    });

    // Also send an authoritative user message with leading/trailing whitespace, newlines, and hand-typed @attRel!
    const exactAuthoritativeText = `  首行缩进\n\n手打 @${attRel} 保留  \n`;
    await f.client.sendMessage(threadId, {
      requestId: randomUUID(),
      text: exactAuthoritativeText,
      attachments: [{ relPath: attRel, name: "report.pdf", mimeType: "application/pdf" }],
    });
    const afterAuth = await f.done(threadId);
    const { host } = await mount(
      h(ChatTranscript, {
        items: [...loaded.items, ...afterAuth.items.filter((i) => i.itemId !== "legacy-no-idx"), TranscriptItem.parse(droppedPdf)],
        nodeId: "n",
        projectId,
        threadId,
        onEdit: (item) => editedItems.push(item),
      }),
    );
    await act(async () => { await Promise.resolve(); });
    // Legacy no-index item rendered BOTH PDF capsule and image!
    const legacyRow = host.querySelector('[data-item-id="legacy-no-idx"]')!;
    expect(legacyRow.querySelector(`[data-user-attachment="${attRel}"]`)?.textContent).toContain("report.pdf");
    expect(legacyRow.querySelector('img[data-lightbox-image="true"]')).toBeTruthy();

    // Authoritative user item: bubble text === clipboard text === onEdit text byte-for-byte!
    const authItem = afterAuth.items.find((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user" && i.itemId !== "legacy-no-idx")!;
    const authRow = host.querySelector(`[data-item-id="${authItem.itemId}"]`)!;
    expect(authRow.querySelector("[data-user-text]")?.textContent).toBe(exactAuthoritativeText);
    await act(async () => {
      authRow.querySelector<HTMLButtonElement>('button[aria-label="复制全文"]')!.click();
      authRow.querySelector<HTMLButtonElement>('button[aria-label="编辑后重发"]')!.click();
    });
    expect(copiedClipboard).toBe(exactAuthoritativeText);
    expect(editedItems.at(-1)?.text).toBe(exactAuthoritativeText);
    expect(sha256(fs.readFileSync(jsonlFile).subarray(0, Buffer.byteLength(legacyNoIndexLine)))).toBe(beforeSha);

    // 5. Unknown node health version probes `/api/health` FIRST and NEVER splices `@.syn/attachments/...` onto modern 0.2.5 nodes!
    ensureTestStorage();
    (window as unknown as { synDesktop: unknown }).synDesktop = {
      platform: "linux",
      saveNodes: async () => {},
      deleteNode: async () => {},
      openExternal: async () => {},
    };
    onTestFinished(() => {
      delete (window as unknown as { synDesktop?: unknown }).synDesktop;
    });
    const { threadId: tPureAtt, projectId: pPureAtt } = await f.thread();
    const upPurePdf = await f.client.uploadAttachment(pPureAtt, {
      threadId: tPureAtt,
      fileName: "pure.pdf",
      mimeType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.4").toString("base64"),
    });
    await wb.addNode({ nodeId: "realNode", label: "Real", baseUrl: f.url, token: fToken, isLocal: false });
    onTestFinished(() => wb.removeNode("realNode"));
    // Clear cached health to undefined to exercise unknown-health pre-send probe!
    wb.useWorkbench.setState((s) => ({
      nodes: { ...s.nodes, realNode: { ...s.nodes.realNode, health: undefined } },
      selected: { nodeId: "realNode", threadId: tPureAtt },
    }));
    await wb.sendMessageToNode("realNode", tPureAtt, "", undefined, undefined, undefined, undefined, [
      { ...upPurePdf, name: "pure.pdf" },
    ]);
    expect(wb.useWorkbench.getState().nodes.realNode?.health?.version).toBeTruthy();
    const pureDetail = await f.done(tPureAtt);
    const pureUser = pureDetail.items.find((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user")!;
    expect(pureUser.text).toBe("");
    expect(pureUser.attachments?.[0]?.relPath).toBe(upPurePdf.relPath);

    // 6. FollowUpQueueBar allows editing queued attachment message to empty text or custom whitespace text
    const queueMutations: unknown[] = [];
    const { host: qHost } = await mount(
      h(FollowUpQueueBar, {
        queuedMessages: [
          {
            requestId: "q-1",
            runId: "r-1",
            text: "初始排队说明",
            attachments: [{ relPath: upPurePdf.relPath, name: "pure.pdf", mimeType: "application/pdf" }],
            workflowIds: [],
            referencedThreadIds: [],
          },
        ],
        change: async (m) => {
          queueMutations.push(m);
        },
      }),
    );
    await act(async () => {
      Array.from(qHost.querySelectorAll("button")).find((b) => b.textContent === "改字")!.click();
    });
    const qInput = qHost.querySelector<HTMLInputElement>('input[aria-label="追问内容"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(qInput, "");
      qInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = Array.from(qHost.querySelectorAll("button")).find((b) => b.textContent === "保存")!;
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      saveBtn.click();
    });
    expect(queueMutations).toEqual([{ op: "edit", requestId: "q-1", text: "" }]);
  });

  it("T2-05 & T3-03: sends pure PDF via BOTH file picker and drag-drop, preserves per-thread A->B->A failed drafts & ArrowUp/Down history, and warns on >20 overflow", async () => {
    ensureTestStorage();
    const stamp = "2026-01-01T00:00:00Z";
    const snap = KernelSnapshot.parse({
      epoch: "e",
      seq: 1,
      machine: { machineId: "n", hostname: "h", displayName: "n", osKind: "linux" },
      projects: [{ projectId: "p", machineId: "n", name: "P", cwd: "/tmp", createdAt: stamp, updatedAt: stamp }],
      entries: [{ id: "ag", label: "Agent", installed: true, command: "ag", models: [{ modelId: "m", name: "M" }], capabilities: { mcp: false, loadSession: true, cancel: true } }],
      threads: [
        { threadId: "tA", projectId: "p", entryId: "ag", title: "Thread A", status: "idle", archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp },
        { threadId: "tB", projectId: "p", entryId: "ag", title: "Thread B", status: "idle", archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp },
      ],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const node: wb.NodeView = {
      config: { nodeId: "n", label: "n", baseUrl: "http://127.0.0.1:9", token: "", isLocal: false },
      status: "online",
      health: { ok: true, version: "0.2.5", protocolVersion: 1, pid: 1, uptimeSec: 1 } as never,
      snapshot: snap,
    };
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(wb, "loadFileRawBlobUrl").mockResolvedValue("blob:http://localhost/att");

    let uploadCalls = 0;
    vi.spyOn(wb, "uploadAttachment").mockImplementation(async (_n, _p, req) => {
      uploadCalls++;
      return {
        relPath: `.syn/attachments/${randomUUID()}-${req.fileName}`,
        mimeType: req.mimeType || "application/octet-stream",
        sizeBytes: 16,
      };
    });
    const sendSpy = vi.spyOn(wb, "sendMessageToNode").mockResolvedValue(undefined);

    wb.useWorkbench.setState({
      nodes: { n: node },
      selected: { nodeId: "n", threadId: "tA" },
      items: [
        {
          type: "user",
          threadId: "tA",
          itemId: "hist-u1",
          createdAt: stamp,
          text: "历史消息正文",
          userTextAuthoritative: true,
          attachments: [{ relPath: ".syn/attachments/11111111-2222-3333-4444-555566667777-hist.pdf", name: "hist.pdf", mimeType: "application/pdf" }],
        },
      ],
      draftsByThread: { "n:tA": "", "n:tB": "" },
    });

    const { host, root } = await mount(h(ChatView, { node, thread: snap.threads[0], drawer: false, toggleDrawer: () => {} }));

    // 1. Pure PDF via File Picker -> empty text, enabled Send, sent with attachment, capsule cleared!
    const picker = host.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const pickedPdf = new File(["%PDF-1.4 picker"], "picker-only.pdf", { type: "application/pdf" });
    Object.defineProperty(picker, "files", { value: [pickedPdf], configurable: true });
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(host.querySelector('[data-attachment-capsule="picker-only.pdf"]')).toBeTruthy();
    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => { sendBtn.click(); });
    await act(async () => { await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1)); });
    expect(sendSpy.mock.calls[0][2]).toBe("");
    expect(sendSpy.mock.calls[0][7]?.[0]?.name).toBe("picker-only.pdf");
    expect(host.querySelector('[data-attachment-capsule="picker-only.pdf"]')).toBeNull();

    // 2. Pure PDF via Drag-and-Drop -> fails first send, switch A -> B -> A, verify 0 leakage on B, exact order & 0 re-upload on A!
    sendSpy.mockRejectedValueOnce(new Error("temporary 503")).mockResolvedValueOnce(undefined);
    const dropPdf = new File(["%PDF-1.4 drop"], "drop-only.pdf", { type: "application/pdf" });
    const dropTxt = new File(["notes"], "notes.txt", { type: "text/plain" });
    const textarea = host.querySelector("textarea")!;
    const dropEvt = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvt, "dataTransfer", { value: { getData: () => "", files: [dropPdf, dropTxt] } });
    await act(async () => { textarea.dispatchEvent(dropEvt); });

    const uploadsBeforeFail = uploadCalls;
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click(); });
    await act(async () => { await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2)); });
    expect(uploadCalls - uploadsBeforeFail).toBe(2);

    // Switch to Thread B -> 0 capsules leaked into B!
    wb.useWorkbench.setState({ selected: { nodeId: "n", threadId: "tB" }, items: [] });
    await act(async () => {
      root.render(h(ChatView, { node, thread: snap.threads[1], drawer: false, toggleDrawer: () => {} }));
    });
    expect(host.querySelector("[data-attachment-capsule]")).toBeNull();

    // Switch back to Thread A -> both capsules preserved in exact order, retry succeeds WITHOUT re-uploading!
    wb.useWorkbench.setState({
      selected: { nodeId: "n", threadId: "tA" },
      items: [
        {
          type: "user",
          threadId: "tA",
          itemId: "hist-u1",
          createdAt: stamp,
          text: "历史消息正文",
          userTextAuthoritative: true,
          attachments: [{ relPath: ".syn/attachments/11111111-2222-3333-4444-555566667777-hist.pdf", name: "hist.pdf", mimeType: "application/pdf" }],
        },
      ],
    });
    await act(async () => {
      root.render(h(ChatView, { node, thread: snap.threads[0], drawer: false, toggleDrawer: () => {} }));
    });
    const capsulesOnReturn = Array.from(host.querySelectorAll("[data-attachment-capsule]")).map((el) =>
      el.getAttribute("data-attachment-capsule"),
    );
    expect(capsulesOnReturn).toEqual(["drop-only.pdf", "notes.txt"]);

    // Test ArrowUp / ArrowDown history navigation preserving scratch draft attachments!
    const taA = host.querySelector("textarea")!;
    await act(async () => {
      taA.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(Array.from(host.querySelectorAll("[data-attachment-capsule]")).map((el) => el.getAttribute("data-attachment-capsule"))).toEqual([
      "hist.pdf",
    ]);
    await act(async () => {
      taA.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(Array.from(host.querySelectorAll("[data-attachment-capsule]")).map((el) => el.getAttribute("data-attachment-capsule"))).toEqual([
      "drop-only.pdf",
      "notes.txt",
    ]);

    const uploadsBeforeRetry = uploadCalls;
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click(); });
    await act(async () => { await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3)); });
    expect(uploadCalls - uploadsBeforeRetry).toBe(0); // Already-uploaded refs reused!
    expect(getDraftAttachments("n:tA")).toEqual([]);

    // 3. T3-03: Selecting 22 files at once keeps 20 in exact order and displays explicit overflow warning naming file-21.txt & file-22.txt!
    const twentyTwo = Array.from({ length: 22 }, (_, idx) => new File([`f-${idx + 1}`], `file-${idx + 1}.txt`, { type: "text/plain" }));
    const overEvt = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(overEvt, "dataTransfer", { value: { getData: () => "", files: twentyTwo } });
    await act(async () => { taA.dispatchEvent(overEvt); });
    expect(getDraftAttachments("n:tA")).toHaveLength(20);
    expect(host.querySelector("[data-attachment-notice]")?.textContent).toContain("file-21.txt");
    expect(host.querySelector("[data-attachment-notice]")?.textContent).toContain("file-22.txt");
  });
});

describe("A2 · I-7 (T1-01 full envelope scrubbing, T2-08..T2-12/T2-15 real gateway + 429 autoResume + retry lineage, and N2-01/N3-01)", () => {
  it("T1-01 & T2-12: scrubs ALL ErrorEnvelope fields & legacy messages across Gateway/Kernel/WS/JSONL/DOM/Clipboard, and survives malformed attempts without hanging RPC", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t101-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Direct envelope + malformed attempts + contradictory existingEnvelope checks
    const dirtyEnv = buildErrorEnvelope({
      code: syntheticSentinels.errorCode,
      message: `boom Bearer ${syntheticSentinels.bearer} Cookie: c=${syntheticSentinels.cookie} https://x.invalid?token=${syntheticSentinels.queryToken}`,
      callId: syntheticSentinels.callId,
      turnId: syntheticSentinels.turnId,
      existingEnvelope: {
        // Contradictory category/source (upstream_refusal + local) MUST be rejected and safely rebuilt!
        category: "upstream_refusal",
        source: "local",
        redactedText: `raw Bearer ${syntheticSentinels.bearer}`,
        action: "revise_request",
        code: syntheticSentinels.errorCode,
        callId: syntheticSentinels.callId,
        turnId: syntheticSentinels.turnId,
        attempts: [
          null,
          42,
          { source: syntheticSentinels.attemptSource, accountKey: syntheticSentinels.attemptAccountKey, cause: { code: syntheticSentinels.attemptCauseCode } },
          { missingAccountKey: true, cause: "non-object" },
          ...Array.from({ length: 40 }, (_, idx) => ({ source: "warp", accountKey: `slot-${idx}`, code: "rate_limit" })),
        ] as unknown as ErrorEnvelope["attempts"],
      },
    });
    ErrorEnvelope.parse(dirtyEnv);
    expect(dirtyEnv.category).not.toBe("upstream_refusal"); // Contradictory existingEnvelope rejected!
    expect(dirtyEnv.attempts!.length).toBeLessThanOrEqual(32);
    const serializedDirty = JSON.stringify(dirtyEnv);
    for (const s of Object.values(syntheticSentinels)) {
      if (s !== syntheticSentinels.legacyErrorMessage) {
        expect(serializedDirty).not.toContain(s);
      }
    }

    // 2. End-to-end through ACP subprocess (including malformed attempts + legacy envelope-less error in JSONL + DOM + Clipboard!)
    const agentScript = path.join(tmp, "dirty-err-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") return emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        if (method === "session/new") return emit({ id, result: { sessionId: "sid-dirty" } });
        if (method === "session/load") return emit({ id, result: { sessionId: params.sessionId } });
        if (method !== "session/prompt") return emit({ id, result: {} });
        if (params.prompt[0].text.endsWith("OK_AFTER_MALFORMED")) {
          emit({ method: "session/update", params: { sessionId: "sid-dirty", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still-alive" } } } });
          return emit({ id, result: { stopReason: "end_turn" } });
        }
        return emit({
          id,
          error: {
            code: ${JSON.stringify(syntheticSentinels.errorCode)},
            message: "main-failure-tail-777",
            data: {
              code: ${JSON.stringify(syntheticSentinels.errorCode)},
              callId: ${JSON.stringify(syntheticSentinels.callId)},
              turnId: ${JSON.stringify(syntheticSentinels.turnId)},
              attempts: [
                null,
                { bad: 123 },
                {
                  source: ${JSON.stringify(syntheticSentinels.attemptSource)},
                  accountKey: ${JSON.stringify(syntheticSentinels.attemptAccountKey)},
                  cause: {
                    category: "invalid_token",
                    code: ${JSON.stringify(syntheticSentinels.attemptCauseCode)},
                    redactedText: "Bearer " + ${JSON.stringify(syntheticSentinels.bearer)},
                  },
                },
              ],
            },
          },
        });
      });
      `,
      { mode: 0o600 },
    );

    const f = await fixture({
      authToken: "t101-tok",
      entries: [
        { id: "dirty", label: "Dirty", installed: true, command: process.execPath, args: [agentScript], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] },
      ],
    });
    const { threadId } = await f.thread("dirty");
    // Pre-seed a legacy envelope-less system_error containing legacyErrorMessage sentinel in JSONL!
    const jsonlPath = path.join(f.dataDir, "threads", `${threadId}.jsonl`);
    fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify({
        type: "system_error",
        threadId,
        itemId: "legacy-err-1",
        createdAt: "2026-01-01T00:00:00Z",
        message: `legacy error Authorization: Bearer ${syntheticSentinels.legacyErrorMessage}`,
      }) + "\n",
    );

    await f.message(threadId, "TRIGGER_DIRTY");
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("error");
    const detail = await f.client.getThreadDetail(threadId);
    const latestErr = detail.items.findLast((i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error")!;
    expect(latestErr.errorEnvelope?.redactedText).toContain("main-failure-tail-777");

    // Verify thread/engine remains healthy after malformed attempts!
    await f.message(threadId, "OK_AFTER_MALFORMED");
    const detailAfter = await f.done(threadId);
    expect(detailAfter.items.some((i) => i.type === "assistant" && i.text === "still-alive")).toBe(true);

    let copiedDiag = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (t: string) => { copiedDiag = t; }) },
    });
    const { host } = await mount(h(ChatTranscript, { items: detail.items, nodeId: "n", projectId: "p", threadId }));
    const copyDiagBtn = host.querySelector<HTMLButtonElement>('[data-copy-error-diagnostic="true"]')!;
    expect(copyDiagBtn).toBeTruthy();
    await act(async () => { copyDiagBtn.click(); });
    expect(copiedDiag).toContain("main-failure-tail-777");
    expect(copiedDiag).toContain(latestErr.errorEnvelope!.callId);

    // Every single sentinel is 0 across HTTP detail, newly appended JSONL lines, kernel log, DOM, and copied diagnostic!
    const newJsonlLines = fs.readFileSync(jsonlPath, "utf8").trim().split("\n").slice(1).join("\n");
    const kernelLog = fs.readFileSync(path.join(f.dataDir, "logs", "kernel.log"), "utf8");
    for (const surface of [JSON.stringify(detail), newJsonlLines, kernelLog, host.innerHTML, copiedDiag]) {
      for (const sentinel of Object.values(syntheticSentinels)) {
        expect(surface).not.toContain(sentinel);
      }
    }
  });

  it("T2-10: real startGateway preserves >16 KiB single-chunk & interrupted upstream error bodies, Retry-After headers, RenewalPolicyError attempts, 0-candidate vs all-failed, and 404 preflight C2", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-gw-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Synthetic upstream HTTP server testing single 24 KiB chunk, interrupted body, and Retry-After header
    const upstream = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      if (auth.includes("tok-single-24k")) {
        const bigBody = JSON.stringify({
          error: {
            code: "rate_limit_exceeded",
            message: `HEAD_MARKER_24K ${"x".repeat(22 * 1024)} Bearer ${syntheticSentinels.bearer} TAIL_MARKER_24K`,
          },
        });
        res.writeHead(429, { "content-type": "application/json", "retry-after": "9" });
        res.end(Buffer.from(bigBody, "utf8")); // Single >16 KiB chunk!
        return;
      }
      if (auth.includes("tok-interrupt")) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.write("PARTIAL_UPSTREAM_PREFIX_KEPT ");
        setTimeout(() => res.destroy(), 15);
        return;
      }
      if (auth.includes("tok-empty-500")) {
        res.writeHead(500);
        res.end("");
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_token", message: "account expired" } }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    onTestFinished(() => {
      upstream.close();
    });
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const gwRoot = path.join(tmp, "gw-root");
    const stateDir = path.join(gwRoot, "own");
    fs.mkdirSync(path.join(gwRoot, "scripts"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(gwRoot, "scripts/account_strategy.py"), "# Syn selector overrides v1\n");
    // [旧预期：warp/cursor/factory/devin 四插件多候选错误信封 → 新预期：Batch 3 摘除三家旧插件后由唯一插件源 warp 多账号验证相同错误信封与 RenewalPolicyError → 依据：Delivery 4]
    fs.writeFileSync(
      path.join(gwRoot, "providers.json"),
      JSON.stringify({
        providers: [{ id: "warp" }],
      }),
    );
    fs.writeFileSync(
      path.join(gwRoot, "unified-catalog.json"),
      JSON.stringify({
        models: [
          {
            id: "multi-cand",
            name: "Multi",
            sources: [{ provider: "warp", id: "multi-cand" }],
          },
          {
            id: "zero-cand",
            name: "Zero",
            sources: [],
          },
          {
            id: "int-cand",
            name: "Int",
            sources: [{ provider: "warp", id: "int-cand" }],
          },
        ],
      }),
    );
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const vault = new AccountVault({ dataDir: gwRoot, stateDir });
    vault.upsert({ provider: "warp", accountId: "warp-1-24k" }, { type: "oauth", access: "tok-single-24k", expires: Date.now() + 3_600_000 });
    vault.upsert({ provider: "warp", accountId: "warp-2-500" }, { type: "oauth", access: "tok-empty-500", expires: Date.now() + 3_600_000 });
    vault.upsert({ provider: "warp", accountId: "warp-3-policy" }, { type: "oauth", access: "tok-policy", expires: Date.now() - 60_000 });
    vault.close();
    updateSelector(gwRoot, (sel) => {
      sel.order.warp = ["warp-1-24k", "warp-2-500", "warp-3-policy"];
      sel.vendorAutoSwitch = { warp: true };
    });

    const nodeGetResponse = (urlStr: string, authHeader: string) =>
      new Promise<Response>((resolve, reject) => {
        const u = new URL(urlStr);
        const req = http.request(
          { hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", headers: { authorization: authHeader } },
          (res) => {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                res.on("data", (c) => controller.enqueue(new Uint8Array(Buffer.from(c))));
                res.on("end", () => controller.close());
                res.on("error", (err) => controller.error(err));
              },
            });
            const hObj: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") hObj[k] = v;
            resolve(new Response(stream, { status: res.statusCode ?? 500, headers: hObj }));
          },
        );
        req.on("error", reject);
        req.end();
      });

    for (const acct of ["warp-1-24k", "warp-2-500"]) {
      setAccountRenewalOwner(gwRoot, { provider: "warp", accountId: acct, owner: "syn-gateway" });
    }

    const gw = await startGateway({
      port: 0,
      mcpPort: 0,
      host: "127.0.0.1",
      configHome: gwRoot,
      lennyHome: gwRoot,
      dataDir: gwRoot,
      stateDir,
      setAuth: async () => {},
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "multi-cand": { displayId: "multi-cand", modelId: "multi-cand", name: "Multi" },
              "int-cand": { displayId: "int-cand", modelId: "int-cand", name: "Int" },
            }),
          },
          auth: {
            refreshLead: 60_000,
            refresh: async (a: Record<string, unknown>) => ({ ...a, expires: Date.now() + 120_000 }),
            loader: async (get) => ({
              fetch: async (_url, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
                if (body.model === "int-cand") return nodeGetResponse(upstreamUrl, "Bearer tok-interrupt");
                const auth = await get();
                return nodeGetResponse(upstreamUrl, `Bearer ${String(auth.access ?? "")}`);
              },
            }),
          },
        }),
      },
    });
    onTestFinished(() => gw.close());
    await fetch(`http://127.0.0.1:${gw.port}/api/capabilities/discover`, { method: "POST" });
    const gwUrl = `http://127.0.0.1:${gw.port}/v1/chat/completions`;
    const nodePostJson = (urlStr: string, headers: Record<string, string>, payload: unknown) =>
      new Promise<{ status: number; json: () => Promise<unknown> }>((resolve, reject) => {
        const u = new URL(urlStr);
        const raw = Buffer.from(JSON.stringify(payload), "utf8");
        const req = http.request(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: u.pathname + u.search,
            method: "POST",
            headers: { ...headers, "content-length": String(raw.length) },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.from(c)));
            res.on("end", () => {
              const txt = Buffer.concat(chunks).toString("utf8");
              resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(txt) });
            });
          },
        );
        req.on("error", reject);
        req.end(raw);
      });

    // Gateway preflight 404 on unknown model -> includes C2 errorEnvelope with correlation IDs!
    const res404 = await nodePostJson(
      gwUrl,
      {
        "content-type": "application/json",
        "x-syn-call-id": "call-gw-404",
        "x-syn-turn-id": "turn-gw-404",
      },
      { model: "unlisted-model-xyz", messages: [{ role: "user", content: "hi" }] },
    );
    expect(res404.status).toBe(404);
    const body404 = (await res404.json()) as { error: { errorEnvelope: ErrorEnvelope } };
    expect(body404.error.errorEnvelope).toMatchObject({
      category: "model_missing",
      source: "gateway",
      callId: "call-gw-404",
      turnId: "turn-gw-404",
    });

    // Case A: 0 candidates -> status 503, code "no_candidates" (distinct from exhausted attempts!)
    const resZero = await nodePostJson(
      gwUrl,
      { "content-type": "application/json", "x-syn-call-id": "call-zero" },
      { model: "zero-cand", messages: [{ role: "user", content: "hi" }] },
    );
    expect(resZero.status).toBe(503);
    const bodyZero = (await resZero.json()) as { error: { code: string; errorEnvelope: ErrorEnvelope } };
    expect(bodyZero.error.code).toBe("no_candidates");
    expect(bodyZero.error.errorEnvelope.source).toBe("gateway");
    expect(bodyZero.error.errorEnvelope.attempts).toBeUndefined();

    // Case B: 3 candidates: [1] single >16 KiB 429 + Retry-After=9, [2] empty 500 (must NOT fabricate "Upstream rejected request"), [3] RenewalPolicyError (expired token owned by magpie)!
    const resMulti = await nodePostJson(
      gwUrl,
      { "content-type": "application/json", "x-syn-call-id": "call-multi-gw" },
      { model: "multi-cand", messages: [{ role: "user", content: "hi" }] },
    );
    const bodyMulti = (await resMulti.json()) as { error: { code: string; message: string; errorEnvelope: ErrorEnvelope } };
    expect(resMulti.status).toBe(409); // Coherent with final RenewalPolicyError attempt!
    expect(bodyMulti.error.code).toBe("exhausted");
    const envMulti = bodyMulti.error.errorEnvelope;
    expect(envMulti.category).toBe("all_candidates_failed");
    expect(envMulti.attempts).toHaveLength(3);
    // Attempt 1 preserved BOTH head and tail of single 24 KiB chunk, scrubbed Bearer, and parsed Retry-After=9 -> 9000ms!
    expect(envMulti.attempts![0].cause.redactedText).toContain("HEAD_MARKER_24K");
    expect(envMulti.attempts![0].cause.redactedText).toContain("TAIL_MARKER_24K");
    expect(envMulti.attempts![0].cause.redactedText).toContain("...[truncated]...");
    expect(envMulti.attempts![0].cause.retryAfterMs).toBe(9000);
    expect(JSON.stringify(bodyMulti)).not.toContain(syntheticSentinels.bearer);
    // Attempt 2 empty 500 did NOT fabricate "Upstream rejected request"!
    expect(envMulti.attempts![1].cause.redactedText).not.toContain("Upstream rejected request");
    expect(envMulti.attempts![1].cause.category).not.toBe("upstream_refusal");
    // Attempt 3 RenewalPolicyError recorded in attempts with local source!
    expect(envMulti.attempts![2]).toMatchObject({
      source: "warp",
      cause: { source: "local", category: "local_error" },
    });

    // Case C: Interrupted mid-stream response keeps already-received prefix
    const resInt = await nodePostJson(
      gwUrl,
      { "content-type": "application/json" },
      { model: "int-cand", messages: [{ role: "user", content: "hi" }] },
    );
    const bodyInt = (await resInt.json()) as { error: { errorEnvelope: ErrorEnvelope } };
    expect(bodyInt.error.errorEnvelope.attempts?.[0]?.cause.redactedText).toContain("PARTIAL_UPSTREAM_PREFIX_KEPT");
  });

  it("T2-08, T2-09, T2-11 & T2-15: classifies all 12 faults without test bias, preserves single original C2 across LennyAutoResume 429 branches, and binds retryOf parent-child callId", async () => {
    // 1. All 12 faults classified without `fixture_io`
    for (const [idx, item] of faults.entries()) {
      expect(item.input.code).not.toBe("fixture_io");
      const env = buildErrorEnvelope({
        code: item.input.code,
        message: item.input.message,
        status: item.input.status,
        hasUpstreamResponse: item.expected.source === "upstream",
        callId: `call-${idx}`,
        turnId: `turn-${idx}`,
        attempts: "attempts" in item ? item.attempts.map((a) => ({ source: "warp", accountKey: a.accountKey, code: a.code })) : undefined,
      });
      ErrorEnvelope.parse(env);
      expect({ category: env.category, source: env.source, action: env.action }, `fault #${idx}`).toEqual(item.expected);
      for (const secret of [fakeSecret, syntheticSentinels.cookie, syntheticSentinels.queryToken]) {
        expect(JSON.stringify(env)).not.toContain(secret);
      }
      if (item.input.status === 429) {
        expect(quotaFailure({ code: item.input.code, message: item.input.message, status: 429, errorEnvelope: env })).toBe(
          item.expected.category === "quota_exhausted",
        );
      }
    }

    // 2. T2-09: Non-response local preflight, gateway timeout vs kernel timeout, generic -32000 wrapping HTTP 429, non-upstream policy code, and abnormal stopReason (>200 chars)
    expect(buildErrorEnvelope({ message: "模型目录未开启", stage: "preflight", callId: "c1" })).toMatchObject({
      category: "local_error",
      source: "local",
    });
    expect(buildErrorEnvelope({ code: "timeout", message: "gateway upstream timed out", source: "gateway", status: 504, callId: "c2" })).toMatchObject({
      category: "timeout",
      source: "gateway",
    });
    expect(buildErrorEnvelope({ code: -32000, message: "Too many requests", status: 429, hasUpstreamResponse: true, callId: "c3" })).toMatchObject({
      category: "overloaded",
      source: "upstream",
    });
    expect(buildErrorEnvelope({ code: "content_policy", message: "local precheck blocked", source: "local", callId: "c4" })).toMatchObject({
      category: "local_error",
      source: "local",
    });

    // 3. T2-08 + T2-11 + T2-15: Real AcpEngine + GatewayService + LennyAutoResume comparing 429 overloaded vs 429 quota_exhausted (switch, disabled, no-candidate) AND retryOf lineage!
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2-t208-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const switchLog: string[] = [];
    const metaLogFile = path.join(tmp, "prompt-metas.jsonl");
    const modeFile = path.join(tmp, "lenny-mode.txt");
    fs.writeFileSync(modeFile, "QUOTA_EXHAUSTED_FIRST");

    const lennyScript = path.join(tmp, "lenny-c2.cjs");
    fs.writeFileSync(
      lennyScript,
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const emit = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
      const sid = "sid-lenny-c2";
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") return emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        if (method === "session/new" || method === "session/load") return emit({ id, result: { sessionId: sid, models: { currentModelId: "gpt-5" } } });
        if (method !== "session/prompt") return emit({ id, result: {} });
        const promptText = params.prompt[0].text;
        fs.appendFileSync(${JSON.stringify(metaLogFile)}, JSON.stringify({ promptText, meta: params._meta }) + "\\n");
        const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
        const switched = fs.existsSync(${JSON.stringify(path.join(tmp, "switched-two"))});
        const t = new Date().toISOString();
        const folder = ${JSON.stringify(path.join(tmp, "routing"))};
        fs.mkdirSync(folder, { recursive: true });

        if (promptText.includes("ABNORMAL_STOP")) {
          const longStop = "max_tokens_exceeded_" + "Z".repeat(210) + "_STOP_TAIL";
          return emit({ id, result: { stopReason: longStop } });
        }
        if (promptText.includes("OVERLOAD_429")) {
          fs.appendFileSync(path.join(folder, t.slice(0, 10) + ".jsonl"), JSON.stringify({ t, model: "gpt-5", provider: "warp", account: "one", sessionId: sid, status: 429, reason: "选号" }) + "\\n");
          return emit({ id, error: { code: "rate_limit", message: "temporarily overloaded\\nretry-after=3", data: { code: "rate_limit", status: 429 } } });
        }
        if (mode === "QUOTA_EXHAUSTED_FIRST" && !switched) {
          fs.appendFileSync(path.join(folder, t.slice(0, 10) + ".jsonl"), JSON.stringify({ t, model: "gpt-5", provider: "warp", account: "one", sessionId: sid, status: 429, reason: "选号" }) + "\\n");
          return emit({ id, error: { code: "insufficient_quota", message: "account one quota exhausted\\nQUOTA_TAIL_1", data: { code: "insufficient_quota", status: 429 } } });
        }
        if (mode === "QUOTA_ALWAYS_FAIL") {
          fs.appendFileSync(path.join(folder, t.slice(0, 10) + ".jsonl"), JSON.stringify({ t, model: "gpt-5", provider: "warp", account: "one", sessionId: sid, status: 429, reason: "选号" }) + "\\n");
          return emit({ id, error: { code: "insufficient_quota", message: "quota exhausted no candidate\\nQUOTA_TAIL_2", data: { code: "insufficient_quota", status: 429 } } });
        }
        fs.appendFileSync(path.join(folder, t.slice(0, 10) + ".jsonl"), JSON.stringify({ t, model: "gpt-5", provider: "warp", account: switched ? "two" : "one", sessionId: sid, status: 200, reason: "选号" }) + "\\n");
        emit({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed-ok" } } } });
        return emit({ id, result: { stopReason: "end_turn" } });
      });
      `,
      { mode: 0o600 },
    );

    let availableAccounts: Array<{
      user: string;
      agent: string;
      remainingPct?: number;
      state?: "ready" | "exhausted";
      readAt?: string;
      windows?: unknown[];
    }> = [
      { user: "one", agent: "warp", remainingPct: 0, state: "exhausted" },
      { user: "two", agent: "warp", remainingPct: 90, state: "ready" },
    ];
    const m = { machineId: "m", hostname: "h", displayName: "M", osKind: "linux" as const };
    const backendStub: import("../src/kernel/gateway/backend").GatewayBackend = {
      kind: "own",
      probeStatus: async () => ({ running: true, port: 0 }),
      ensureRunning: async () => ({ running: true, port: 0 }),
      dispose: async () => {},
      getEnabledLennyModels: async () => null,
      getQuotas: async () => ({
        at: new Date().toISOString(),
        machine: m,
        sources: [
          {
            id: "warp",
            name: "Warp",
            kind: "agent",
            health: "ok",
            remainingPct: availableAccounts[0]?.remainingPct ?? 0,
            accounts: availableAccounts.map((a, idx) => ({
              id: a.user,
              label: a.user,
              state: a.state ?? "ready",
              available: a.state !== "exhausted",
              active: idx === 0,
              remainingPct: a.remainingPct ?? 0,
              windows: [{ id: "credits", label: "Warp credits", remainingPct: a.remainingPct ?? 0 }],
            })),
            pools: [],
          },
        ],
      }),
      getRouting: async () => ({
        at: new Date().toISOString(),
        machine: m,
        canChange: true,
        canArrangeAccounts: true,
        claudeNote: "独立",
        agy: { strategy: "", accounts: [] },
        codex: { strategy: "", accounts: [] },
        lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
        models: [],
        mcpConnections: [],
      }),
      setRoutingStrategy: async () => { throw Error("unused"); },
      setAccountOrder: async () => { throw Error("unused"); },
      updateModels: async () => { throw Error("unused"); },
      listMcpConnections: async () => [],
      accountAdmin: {
        listAccounts: async () => ({ error: null, accounts: [] }),
        accountAction: async (action, input) => {
          if (action === "preferred") {
            const target = String((input as { email?: string }).email ?? "");
            switchLog.push(target);
            fs.writeFileSync(path.join(tmp, `switched-${target}`), target);
          }
          return { ok: true };
        },
        loginStatus: () => { throw Error("unused"); },
        getLiveFeed: () => ({ events: [] }),
      },
    };
    const gateway = new GatewayService({
      backend: backendStub,
      machine: m,
      dataDir: tmp,
      magpieConfigDir: tmp,
      lennyDir: tmp,
      claudeStatusProvider: () => ({ loggedIn: false }),
    });

    const f = await fixture({
      gatewayService: gateway,
      entries: [
        { id: "lenny", label: "Lenny", installed: true, command: process.execPath, args: [lennyScript], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false }, models: [] },
      ],
    });

    // (a) Abnormal stopReason (>200 chars) -> full C2 envelope with source="upstream" and zero 120-char truncation!
    const { threadId: tStop } = await f.thread("lenny");
    await f.message(tStop, "ABNORMAL_STOP");
    await expect.poll(async () => (await f.client.getThreadDetail(tStop)).thread.status).toBe("error");
    const dStop = await f.client.getThreadDetail(tStop);
    const stopErr = dStop.items.findLast((i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error")!;
    expect(stopErr.errorEnvelope?.source).toBe("upstream");
    expect(stopErr.errorEnvelope?.redactedText).toContain("_STOP_TAIL");

    // (b) 429 overloaded -> 0 account switches, 1 C2 system_error (overloaded), explicit retry binds parentCallId & parentTurnId!
    const { threadId: tOver } = await f.thread("lenny");
    await f.message(tOver, "OVERLOAD_429");
    await expect.poll(async () => (await f.client.getThreadDetail(tOver)).thread.status).toBe("error");
    expect(switchLog).toEqual([]);
    const dOver1 = await f.client.getThreadDetail(tOver);
    const overErrItems = dOver1.items.filter((i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error");
    expect(overErrItems).toHaveLength(1);
    const origOverCallId = overErrItems[0].errorEnvelope!.callId;
    const origOverTurnId = overErrItems[0].errorEnvelope!.turnId!;
    const origUserItem = dOver1.items.find((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user")!;

    // Explicit retry bound to original failure (`retryOf`) -> original error NOT overwritten, child prompt & envelope carry parentCallId/parentTurnId!
    fs.writeFileSync(modeFile, "NORMAL_OK");
    await f.client.sendMessage(tOver, {
      requestId: randomUUID(),
      text: "RETRY_AFTER_OVERLOAD",
      retryOf: { itemId: origUserItem.itemId, callId: origOverCallId, turnId: origOverTurnId },
    });
    const dOver2 = await f.done(tOver);
    expect(dOver2.items.some((i) => i.itemId === overErrItems[0].itemId)).toBe(true); // Original error preserved!
    const retryUser = dOver2.items.findLast((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user")!;
    expect(retryUser.retryOf).toEqual({ itemId: origUserItem.itemId, callId: origOverCallId, turnId: origOverTurnId });
    const metas = fs.readFileSync(metaLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(metas.at(-1)!.meta).toMatchObject({
      parentCallId: origOverCallId,
      parentTurnId: origOverTurnId,
    });

    // (c) 429 quota_exhausted with available account `two` -> switches to `two`, resumes to idle, AND preserves the original C2 `quota_exhausted` item ONCE!
    fs.writeFileSync(modeFile, "QUOTA_EXHAUSTED_FIRST");
    const { threadId: tQuotaSwitch } = await f.thread("lenny");
    await f.message(tQuotaSwitch, "RUN_QUOTA_SWITCH");
    await expect.poll(async () => (await f.client.getThreadDetail(tQuotaSwitch)).thread.status, { timeout: 6000 }).toBe("idle");
    expect(switchLog).toEqual(["two"]);
    const dQuotaSwitch = await f.client.getThreadDetail(tQuotaSwitch);
    const c2QuotaErrors = dQuotaSwitch.items.filter(
      (i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error" && Boolean(i.errorEnvelope),
    );
    expect(c2QuotaErrors).toHaveLength(1);
    expect(c2QuotaErrors[0].errorEnvelope).toMatchObject({
      category: "quota_exhausted",
      source: "upstream",
      redactedText: expect.stringContaining("QUOTA_TAIL_1"),
    });
    expect(dQuotaSwitch.items.some((i) => i.type === "assistant" && i.text === "resumed-ok")).toBe(true);

    // (d) 429 quota_exhausted with NO available candidate & allowWaitForReset=false (or disabled) -> original C2 `quota_exhausted` item STILL preserved ONCE!
    fs.writeFileSync(modeFile, "QUOTA_ALWAYS_FAIL");
    availableAccounts = [{ user: "one", agent: "warp", readAt: new Date().toISOString(), windows: [] }];
    await f.client.updateSettings({ lennyAutoResume: { enabled: false, maxSwitchesPerTurn: 2, allowWaitForReset: false } } as never);
    const { threadId: tQuotaDisabled } = await f.thread("lenny");
    await f.message(tQuotaDisabled, "RUN_QUOTA_DISABLED");
    await expect.poll(async () => (await f.client.getThreadDetail(tQuotaDisabled)).thread.status).toBe("error");
    const dQuotaDisabled = await f.client.getThreadDetail(tQuotaDisabled);
    const c2DisabledErrors = dQuotaDisabled.items.filter(
      (i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error" && Boolean(i.errorEnvelope),
    );
    expect(c2DisabledErrors).toHaveLength(1);
    expect(c2DisabledErrors[0].errorEnvelope?.redactedText).toContain("QUOTA_TAIL_2");

    // (e) Deterministic fake-clock verification of waiting_reset -> wake on LennyAutoResume
    vi.useFakeTimers();
    const baseTime = Date.parse("2026-11-30T02:00:00Z");
    vi.setSystemTime(baseTime);
    const resetIso = new Date(baseTime + 60_000).toISOString();
    let resumedByClock = 0;
    let readyAfterReset = false;
    const fakeClockDir = path.join(tmp, "fake-clock-ar");
    fs.mkdirSync(fakeClockDir, { recursive: true });
    const ar = new LennyAutoResume(fakeClockDir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true }),
      accounts: async () => [
        QuotaAccount.parse({
          id: "slot-1",
          label: "slot-1",
          state: readyAfterReset ? "ready" : "exhausted",
          available: readyAfterReset,
          windows: [],
          nextResetAt: resetIso,
        }),
      ],
      select: async () => {},
      resume: () => { resumedByClock += 1; },
      notify: () => {},
      valid: () => true,
    });
    onTestFinished(() => ar.dispose());
    await ar.exhausted({ entryId: "lenny", threadId: "t-clock", provider: "warp", account: "slot-1", retryCount: 0 });
    expect(ar.plan("t-clock")?.state).toBe("waiting_reset");
    expect(resumedByClock).toBe(0);
    readyAfterReset = true;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(resumedByClock).toBe(1);
    vi.useRealTimers();
  });

  it("N2-01 & N3-01: ordinary loadEarlierMessages prepend does NOT advance watermark over late WS frames for tail items, and large histories do not overflow call stack", async () => {
    ensureTestStorage();
    const stamp = "2026-01-01T00:00:00Z";
    const makeUser = (id: string): TranscriptItem => ({ type: "user", threadId: "t-seq", itemId: id, createdAt: stamp, text: id });
    const initialAssistant: TranscriptItem = {
      type: "assistant",
      threadId: "t-seq",
      itemId: "tail-assistant",
      createdAt: stamp,
      text: "A",
      status: "streaming",
    };

    const fakeRemote = {
      getThreadDetail: vi.fn(async (_tid: string, _sig?: AbortSignal, opts?: { tail?: number; beforeItemId?: string }) => {
        if (!opts?.beforeItemId) {
          return {
            thread: { threadId: "t-seq", projectId: "p", entryId: "ag", title: "T", status: "running", archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp },
            runtime: {},
            queuedMessages: [],
            pendingApprovals: [],
            touchedFiles: [],
            epoch: "e-seq",
            seq: 10,
            items: [makeUser("m-51"), initialAssistant],
            oldestItemId: "m-51",
            hasMoreBefore: true,
            totalItems: 3,
          };
        }
        // Older page response has global bus `seq: 20` (because tail-assistant emitted WS seq 15 on server in the meantime),
        // yet `items` here ONLY contains `[m-50]` (NOT `tail-assistant`)!
        return {
          thread: { threadId: "t-seq", projectId: "p", entryId: "ag", title: "T", status: "running", archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp },
          runtime: {},
          queuedMessages: [],
          pendingApprovals: [],
          touchedFiles: [],
          epoch: "e-seq",
          seq: 20,
          items: [makeUser("m-50")],
          oldestItemId: "m-50",
          hasMoreBefore: false,
          totalItems: 3,
        };
      }),
    };

    // Inject fake node connection via local server using real workbenchStore selection + loadEarlierMessages + applyWorkbenchEvent!
    const snap = KernelSnapshot.parse({
      epoch: "e-seq",
      seq: 10,
      machine: { machineId: "n-seq", hostname: "h", displayName: "N", osKind: "linux" },
      projects: [{ projectId: "p", machineId: "n-seq", name: "P", cwd: "/tmp", createdAt: stamp, updatedAt: stamp }],
      entries: [],
      threads: [{ threadId: "t-seq", projectId: "p", entryId: "ag", title: "T", status: "running", archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp }],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    let pageCalls = 0;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (u.pathname === "/api/health") {
        res.end(
          JSON.stringify({
            ok: true,
            version: "0.2.5",
            protocolVersion: 1,
            machine: snap.machine,
            epoch: "e-seq",
            seq: 10,
            uptimeMs: 100,
          }),
        );
        return;
      }
      if (u.pathname === "/api/snapshot") {
        res.end(JSON.stringify(snap));
        return;
      }
      if (u.pathname === "/api/threads/t-seq") {
        pageCalls++;
        const before = u.searchParams.get("beforeItemId") ?? undefined;
        void fakeRemote.getThreadDetail("t-seq", undefined, { beforeItemId: before }).then((payload) => {
          res.end(JSON.stringify(payload));
        });
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    onTestFinished(() => {
      srv.close();
    });
    const port = (srv.address() as { port: number }).port;

    (window as unknown as { synDesktop: unknown }).synDesktop = {
      platform: "linux",
      saveNodes: async () => {},
      deleteNode: async () => {},
      openExternal: async () => {},
    };
    onTestFinished(() => {
      delete (window as unknown as { synDesktop?: unknown }).synDesktop;
    });
    vi.spyOn(RemoteKernelClient.prototype, "probeConnectionWithSnapshot").mockImplementation(probeFixture);
    await wb.addNode({
      nodeId: "n-seq",
      label: "NSeq",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "tok",
      isLocal: false,
    });
    onTestFinished(() => wb.removeNode("n-seq"));
    wb.useWorkbench.setState((s) => ({
      nodes: { ...s.nodes, "n-seq": { ...s.nodes["n-seq"], status: "online", snapshot: snap } },
    }));

    wb.selectThread("n-seq", "t-seq");
    await expect.poll(() => wb.useWorkbench.getState().oldestPageCursor).toBe("m-51");
    const callsBeforePrepend = pageCalls;
    await wb.loadEarlierMessages(() => {});
    expect(pageCalls).toBe(callsBeforePrepend + 1);
    expect(wb.useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["m-50", "m-51", "tail-assistant"]);

    // Late WS frame seq=15 (< older page.seq=20, but > tail.seq=10!) delivering C1 native image block for `tail-assistant` MUST NOT be dropped!
    wb.applyWorkbenchEvent(
      "n-seq",
      {
        type: "transcript-item",
        item: {
          ...initialAssistant,
          text: "AB",
          contentBlocks: [
            { type: "text", text: "A" },
            { type: "image", attachment: { relPath: ".syn/attachments/live.png", mimeType: "image/png", sizeBytes: 68 } },
            { type: "text", text: "B" },
          ],
          status: "completed",
        },
      },
      { epoch: "e-seq", seq: 15 },
    );
    const updatedTail = wb.useWorkbench.getState().items.find((i) => i.itemId === "tail-assistant");
    expect(updatedTail?.type === "assistant" && updatedTail.contentBlocks?.map((b) => b.type)).toEqual(["text", "image", "text"]);
  });
});
