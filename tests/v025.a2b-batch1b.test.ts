import { describe, expect, it, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { createPublicStreamSanitizer } from "../src/shared/redaction";
import { rpcFailure } from "../src/kernel/acpRpc";
import { buildErrorEnvelope, generateSafeCorrelationId, sanitizePublicErrorEnvelope } from "../src/shared/errorEnvelope";
import type { TranscriptItem } from "../src/shared/protocol";
import { saveAssistantImageAttachmentDetailed, writeVerifiedAttachmentFile } from "../src/kernel/filePreview";
import { fixture } from "./kernelFixture";
import { findFileLinks } from "../src/renderer/widgets/fileLinks";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v025-a2b-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const base = { threadId: "th1", createdAt: new Date().toISOString() };

describe("v0.2.5 A2 Batch 1b negative controls", () => {
  it("R1-01: recovery insertion preserves every original byte, duplicate snapshots collapse semantically without rewrite, and unknown lines remain immutable", () => {
    const dir = tmpdir();
    const store = new TranscriptStore(dir);
    const tool1 = { ...base, type: "tool_call", itemId: "tool1", toolCallId: "tc1", title: "t", status: "pending" } as TranscriptItem;
    const tool2 = { ...tool1, status: "completed" } as TranscriptItem;
    const user2 = { ...base, type: "user", itemId: "u2", text: "later" } as TranscriptItem;
    store.append(tool1);
    store.append(tool2);
    store.append(user2);
    const file = path.join(dir, "threads", "th1.jsonl");
    fs.appendFileSync(file, '{"future":"unknown"}\n');
    const before = fs.readFileSync(file);
    const recoveredUser = { ...base, type: "user", itemId: "u1", text: "recovered first" } as TranscriptItem;
    store.insertRecoveryBatch("th1", "u2", [recoveredUser]);
    const after = fs.readFileSync(file);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    const rows = store.read("th1");
    expect(rows.map((i) => i.itemId)).toEqual(["tool1", "u1", "u2"]);
    expect(rows.filter((i) => i.itemId === "tool1")).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "completed" });
    expect(store.readWithMeta("th1").skippedLines).toBe(1);
    // Re-opening must not duplicate recovery rows.
    expect(new TranscriptStore(dir).read("th1").map((i) => i.itemId)).toEqual(["tool1", "u1", "u2"]);
  });

  it("T1-02: a bearer value split after its label never leaks the unlabelled remainder", () => {
    const sanitizer = createPublicStreamSanitizer();
    const secret = "abcdef1234567890abcdef";
    const out = sanitizer.push("prefix Bearer abcdef") + sanitizer.push("1234567890abcdef") + sanitizer.push(" suffix") + sanitizer.flush();
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).not.toContain(secret);
    expect(out).not.toContain("1234567890abcdef");
  });

  it("T1-01/R2-03: code-only attempts use fixed public bodies and empty existing envelopes never swallow the main error", () => {
    const longCode = `E${"x".repeat(180)}`;
    const env = buildErrorEnvelope({ code: "x", message: "outer failed", source: "local", attempts: [{ source: "a", accountKey: "b", cause: { code: longCode } }] });
    expect(env.attempts?.[0].cause.redactedText).toBe("attempt failed");
    expect(JSON.stringify(env)).not.toContain(longCode);
    const failure = rpcFailure("session/prompt", { code: -32000, message: `real diagnostic tail ${randomUUID()}`, data: { errorEnvelope: {} } });
    const publicEnv = sanitizePublicErrorEnvelope((failure as { errorEnvelope?: never }).errorEnvelope)!;
    expect(publicEnv.redactedText).toContain("real diagnostic tail");
    expect(publicEnv.redactedText).not.toBe("");
    expect(publicEnv.callId).toMatch(/^call-/);
  });

  it("T2-09: explicitly local structured policy errors are not re-attributed to an upstream refusal", () => {
    const failure = rpcFailure("session/prompt", {
      code: -32000,
      message: "local policy stopped before upstream connect",
      source: "local",
      hasUpstreamResponse: false,
      data: { code: "policy_denied" },
    }) as Error & { errorEnvelope?: ReturnType<typeof buildErrorEnvelope> };
    expect(failure.errorEnvelope?.source).toBe("local");
    expect(failure.errorEnvelope?.category).not.toBe("upstream_refusal");
  });

  it("correlation IDs are generated in the safe public shape", () => {
    expect(generateSafeCorrelationId("turn")).toMatch(/^turn-[0-9a-f-]{36}$/i);
  });
});


it("T2-04: invalid native image frames consume the same bounded receive budget instead of enabling endless placeholders", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v025-img-budget-"));
  const budget = { remainingBytes: 32 * 1024 * 1024, remainingCount: 20 };
  for (let i = 0; i < 20; i++) {
    const result = saveAssistantImageAttachmentDetailed(root, "image/png", Buffer.from("not-a-png").toString("base64"), budget);
    expect(result.ok).toBe(false);
  }
  expect(budget.remainingCount).toBe(0);
  const rejected = saveAssistantImageAttachmentDetailed(root, "image/png", Buffer.from("not-a-png").toString("base64"), budget);
  expect(rejected.ok).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});

it("T1-04: attachment writes, rename and cleanup are addressed through the verified directory fd on Linux", () => {
  if (process.platform !== "linux") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v025-att-fd-"));
  const paths: string[] = [];
  const ops = {
    ...fs,
    openSync: (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      paths.push(String(file));
      return fs.openSync(file, flags, mode);
    },
  } as typeof fs;
  const result = writeVerifiedAttachmentFile(root, "fd-proof.txt", Buffer.from("safe"), ops);
  expect(result.relPath).toBe(".syn/attachments/fd-proof.txt");
  expect(paths.filter((p) => p.startsWith("/proc/self/fd/")).length).toBeGreaterThanOrEqual(2);
  fs.rmSync(root, { recursive: true, force: true });
});

it("R1-02: retry lineage cannot smuggle unproven or unsafe parent identifiers", async () => {
  const f = await fixture();
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
  const first = randomUUID();
  await f.client.sendMessage(thread.threadId, { requestId: first, text: "reject-bootstrap" });
  await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status, { interval: 10 }).toBe("error");
  const detail = await f.client.getThreadDetail(thread.threadId);
  const err = detail.items.findLast((item: TranscriptItem) => item.type === "system_error");
  expect(err?.errorEnvelope?.callId).toMatch(/^call-/);

  const retryRequestId = randomUUID();
  await f.client.sendMessage(thread.threadId, {
    requestId: retryRequestId,
    text: "plain",
    retryOf: {
      itemId: retryRequestId,
      callId: "unproven",
      turnId: "unsafe?token=secret",
    },
  });
  await f.done(thread.threadId);
  const after = await f.client.getThreadDetail(thread.threadId);
  const retryUser = after.items.find((item: TranscriptItem) => item.type === "user" && item.itemId === retryRequestId);
  expect(retryUser?.type === "user" ? retryUser.retryOf : undefined).toBeUndefined();
  const jsonl = fs.readFileSync(path.join(f.dataDir, "threads", `${thread.threadId}.jsonl`), "utf8");
  expect(jsonl).not.toContain("unproven");
  expect(jsonl).not.toContain("unsafe?token=secret");
});

it("R3-01: duplicate Markdown reference definitions keep the first image target", () => {
  const imageRef = { type: "imageReference", identifier: "dup", alt: "pixel" } as never;
  const root = {
    type: "root",
    children: [
      imageRef,
      { type: "definition", identifier: "dup", url: "assets/first.png" },
      { type: "definition", identifier: "dup", url: "assets/second.png" },
    ],
  } as never;
  const scanned = findFileLinks(root, "![pixel][dup]\n\n[dup]: assets/first.png\n[dup]: assets/second.png");
  expect([...scanned.nodes.values()]).toEqual(["assets/first.png"]);
});
