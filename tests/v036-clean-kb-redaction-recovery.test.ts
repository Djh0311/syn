import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCliErrorOutput } from "../src/cli/synCli";
import * as workbench from "../src/cli/workbench";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { acquireLock } from "../src/kernel/config";
import { CURRENT_DB_SCHEMA_VERSION, DatabaseDowngradeError, IndexDb } from "../src/kernel/db";
import {
  isSqliteCorruptError,
  openIndexDbWithRecovery,
  recoverCorruptKernelSqlite,
} from "../src/kernel/dbRecovery";
import { hashContent } from "../src/kernel/memory/markdownStore";
import { handle as handleMcpCall, listMcpTools } from "../src/mcp/synMcpServer";
import { DocumentReader } from "../src/renderer/features/memory/MemoryDocumentReader";
import { loadKbDocBaseline } from "../src/renderer/features/memory/memoryHelpers";
import * as wb from "../src/renderer/store/workbenchStore";
import type * as P from "../src/shared/protocol";
import { redactBusinessText, registerRedactionSecrets } from "../src/shared/redaction";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { AlreadyRunningError } from "../src/shared/serviceUnit";
import { fixture } from "./kernelFixture";

const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("v0.3.6-clean 包5 + 故障补丁 #2", () => {
  it("P2-7: 含密钥/PEM 样本的 KB 文档 fileHash 与磁盘原文 SHA-256 一致，二次带锁写成功且并发后到者 409", async () => {
    const f = await fixture();
    const token = readLocalCallerToken(f.dataDir, "desktop")!;
    const relPath = "我是谁.md";

    const fakeApiKey = "sk-proj-kbhashcheck0123456789abcdefghijkl";
    const fakePem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAnFakeTestKeyMaterialLine000000000000000000000000",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const sentinel = "kb_p27_registered_secret_sentinel_445566";
    const unreg = registerRedactionSecrets([sentinel]);
    cleanups.push(unreg);

    const rawDocV1 = `# Profile Sample\nkey=${fakeApiKey}\n${fakePem}\nbox=${sentinel}\n`;
    const kbFilePath = path.join(f.dataDir, "kb-sandbox", relPath);
    fs.mkdirSync(path.dirname(kbFilePath), { recursive: true });
    fs.writeFileSync(kbFilePath, rawDocV1, "utf8");

    // GET read returns business-redacted content, but fileHash equals raw disk SHA-256
    const readRes = await fetch(`${f.url}/api/kb/doc?path=${encodeURIComponent(relPath)}&fresh=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { content: string; fileHash: string };
    expect(readJson.content).not.toContain(fakeApiKey);
    expect(readJson.content).not.toContain(sentinel);
    expect(readJson.content).not.toContain("MIIEowIBAAKCAQEAnFakeTestKeyMaterial");
    expect(readJson.content).toContain("[REDACTED]");
    expect(readJson.fileHash).toBe(hashContent(rawDocV1));
    expect(readJson.fileHash).not.toBe(hashContent(redactBusinessText(rawDocV1)));

    // R1-B01 契约升级：旧预期 PUT /api/kb/doc 写 我是谁.md 无需落槌 → 新预期先触发 428 identity_or_rules，
    // 确认落槌票据后继续验证 P2-7 原文 SHA-256 fileHash 与并发 409 STALE_BASELINE。
    const putKbWithGavel = async (bodyObj: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(bodyObj);
      const blocked = await fetch(`${f.url}/api/kb/doc`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: bodyStr,
      });
      expect(blocked.status).toBe(428);
      const blockedJson = (await blocked.json()) as { ticket?: { id?: string; category?: string } };
      expect(blockedJson.ticket?.category).toBe("identity_or_rules");
      // v0.3.13 explicit two-step mode for X-Gavel-Ticket retry
      await f.client.confirmGavelTicket(blockedJson.ticket!.id!, { autoExecute: false });
      return fetch(`${f.url}/api/kb/doc`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-gavel-ticket": blockedJson.ticket!.id!,
        },
        body: bodyStr,
      });
    };

    // Second write with returned fileHash succeeds on first try (no false 409)
    const docV2 = `# Profile Sample\nbox=${sentinel}\nnote=updated-v2\n`;
    const writeARes = await putKbWithGavel({ relPath, content: docV2, expectedFileHash: readJson.fileHash });
    expect(writeARes.status).toBe(200);
    const writeAJson = (await writeARes.json()) as { content: string; fileHash: string };
    expect(writeAJson.content).not.toContain(sentinel);
    expect(writeAJson.fileHash).toBe(hashContent(docV2));
    expect(writeAJson.fileHash).not.toBe(hashContent(redactBusinessText(docV2)));

    // Concurrent second writer still holding stale V1 fileHash gets 409 STALE_BASELINE
    const writeBRes = await putKbWithGavel({
      relPath,
      content: "# Profile Sample\nnote=stale-writer\n",
      expectedFileHash: readJson.fileHash,
    });
    expect(writeBRes.status).toBe(409);
    const writeBJson = (await writeBRes.json()) as { code?: string };
    expect(writeBJson.code).toBe("STALE_BASELINE");
  });

  it("P1-8: loadKbDocBaseline 在 ?fresh=true 失败或降级时保留 fallbackFileHash 并返回 degraded=true，DocumentReader 仍允许编辑并带锁提交", async () => {
    const requestMock = vi.fn();
    vi.spyOn(wb, "governanceClient").mockReturnValue({ request: requestMock } as never);

    // 1. Fresh probe fails (network error / timeout) -> preserves fallbackFileHash & degraded: true
    requestMock.mockRejectedValueOnce(new Error("ETIMEDOUT"));
    const failedBaseline = await loadKbDocBaseline("node-1", "笔记.md", "本地内容", "sha256-local-v1");
    expect(failedBaseline).toEqual({
      content: "本地内容",
      fileHash: "sha256-local-v1",
      degraded: true,
    });

    // 2. Fresh probe returns stale: true -> keeps returned fileHash & degraded: true
    requestMock.mockResolvedValueOnce({
      relPath: "笔记.md",
      title: "笔记",
      shelf: "项目",
      updatedAt: "2026-12-11T00:00:00.000Z",
      sizeBytes: 12,
      content: "本地镜像内容",
      fileHash: "sha256-stale-v2",
      stale: true,
    });
    const staleBaseline = await loadKbDocBaseline("node-1", "笔记.md", "本地内容", "sha256-local-v1");
    expect(staleBaseline).toEqual({
      content: "本地镜像内容",
      fileHash: "sha256-stale-v2",
      degraded: true,
    });

    // 3. Fresh probe succeeds cleanly -> degraded: false
    requestMock.mockResolvedValueOnce({
      relPath: "笔记.md",
      title: "笔记",
      shelf: "项目",
      updatedAt: "2026-12-11T00:00:00.000Z",
      sizeBytes: 12,
      content: "最新远端内容",
      fileHash: "sha256-fresh-v3",
    });
    const freshBaseline = await loadKbDocBaseline("node-1", "笔记.md", "本地内容", "sha256-local-v1");
    expect(freshBaseline).toEqual({
      content: "最新远端内容",
      fileHash: "sha256-fresh-v3",
      degraded: false,
    });

    // 4. DocumentReader UI flow: ?fresh=true rejects -> editor STILL opens, shows gentle banner, and saves with fallback fileHash
    const win = new Window();
    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      NodeFilter: globalThis.NodeFilter,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      Node: win.Node,
      NodeFilter: win.NodeFilter,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
      win.close();
      Object.assign(globalThis, prevGlobals);
    });

    requestMock.mockReset();
    requestMock.mockImplementation(async (urlPath: string, _schema: unknown, init?: RequestInit) => {
      if (urlPath.includes("fresh=true")) {
        throw new Error("fresh probe timed out");
      }
      if (urlPath === "/api/kb/doc" && init?.method === "POST") {
        return {
          relPath: "笔记.md",
          title: "笔记",
          shelf: "项目",
          updatedAt: "2026-12-11T00:01:00.000Z",
          sizeBytes: 20,
          content: "更新后的本地内容",
          fileHash: "sha256-saved-v2",
        };
      }
      throw new Error(`unexpected path: ${urlPath}`);
    });

    const docWithHash = {
      relPath: "笔记.md",
      title: "笔记",
      shelf: "项目",
      updatedAt: "2026-12-11T00:00:00.000Z",
      sizeBytes: 12,
      content: "本地已载入内容",
      fileHash: "sha256-loaded-v1",
    } as P.KbDoc & { fileHash: string };

    await act(async () => {
      root.render(h(DocumentReader, { doc: docWithHash, ask: vi.fn(), nodeId: "node-1" }));
    });
    const editBtn = container.querySelector('[data-testid="kb-doc-edit-btn"]') as unknown as HTMLButtonElement | null;
    expect(editBtn).toBeTruthy();

    await act(async () => {
      editBtn!.click();
    });

    const editor = container.querySelector('[data-testid="kb-doc-editor"]') as unknown as HTMLTextAreaElement | null;
    expect(editor).toBeTruthy();
    expect(editor!.value).toBe("本地已载入内容");
    const banner = container.querySelector('[data-testid="kb-doc-baseline-degraded"]');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain("当前离线/远端新鲜度拉取失败，将按本地已载入版本并发校验");

    const saveBtn = container.querySelector('[data-testid="kb-doc-save-btn"]') as unknown as HTMLButtonElement | null;
    await act(async () => {
      saveBtn!.click();
    });

    const postCall = requestMock.mock.calls.find((c) => c[0] === "/api/kb/doc");
    expect(postCall).toBeTruthy();
    const body = JSON.parse(String((postCall![2] as RequestInit).body)) as { expectedFileHash?: string };
    expect(body.expectedFileHash).toBe("sha256-loaded-v1");
  });

  it("P2-1 + P2-2: MCP 与 CLI 错误出口透出脱敏后 errorEnvelope（含 code/model/attempts/traceId）且 stderr/预览 100% 打码", async () => {
    const skMain = "sk-proj-mcpclienvelope0123456789abcdefgh";
    const skAttempt = "sk-proj-attemptsecret0123456789abcdefgh";
    const sentinel = "mcp_cli_p21_sentinel_secret_889900";
    const unreg = registerRedactionSecrets([sentinel]);
    cleanups.push(unreg);

    // 1. MCP listMcpTools redacts tool preview names/purposes (before truncation!) and stderr errors
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const toolsWithSecrets = await listMcpTools(async () => ({
      url: "http://127.0.0.1:18940",
      local: true,
      client: {
        listCapabilities: async () =>
          [
            {
              id: "list_tools",
              title: "List Tools",
              description: "列出工具箱",
              inputSchema: { type: "object", properties: {} },
              moduleId: "toolbox",
              permission: "normal",
              mutating: false,
            },
            {
              id: "run_tool",
              title: "Run Tool",
              description: "运行工具",
              inputSchema: { type: "object", properties: {} },
              moduleId: "toolbox",
              permission: "normal",
              mutating: true,
            },
          ] as unknown as P.CapabilityDescriptor[],
        listTools: async () =>
          [
            {
              toolId: "t-1",
              name: `deploy-${sentinel}`,
              kind: "oneshot",
              purpose: `${skMain} 部署脚本`,
            },
          ] as unknown as P.ToolRecord[],
      } as never,
    }));
    const listToolsItem = toolsWithSecrets.find((t) => t.name === "list_tools")!;
    expect(listToolsItem.description).not.toContain(sentinel);
    expect(listToolsItem.description).not.toContain("sk-proj-");
    expect(listToolsItem.description).toContain("[REDACTED]");

    // listTools failure logs redacted diagnostic error
    errSpy.mockClear();
    await listMcpTools(async () => ({
      url: "http://127.0.0.1:18940",
      local: true,
      client: {
        listCapabilities: async () => [] as P.CapabilityDescriptor[],
        listTools: async () => {
          throw new Error(`listTools failed auth=Bearer ${skMain} secret=${sentinel}`);
        },
      } as never,
    }));
    expect(errSpy).toHaveBeenCalled();
    const listToolsErrLog = errSpy.mock.calls.flat().map(String).join(" ");
    expect(listToolsErrLog).not.toContain(skMain);
    expect(listToolsErrLog).not.toContain(sentinel);
    expect(listToolsErrLog).toContain("[REDACTED]");

    // kernel unreachable logs redacted diagnostic error
    errSpy.mockClear();
    await listMcpTools(async () => {
      throw new Error(`connect failed token=${skMain} box=${sentinel}`);
    });
    const unreachableErrLog = errSpy.mock.calls.flat().map(String).join(" ");
    expect(unreachableErrLog).not.toContain(skMain);
    expect(unreachableErrLog).not.toContain(sentinel);
    expect(unreachableErrLog).toContain("[REDACTED]");

    // 2. MCP tools/call catch preserves redacted errorEnvelope (code/model/attempts/traceId/callId)
    const richEnvelope = {
      category: "all_candidates_failed" as const,
      source: "gateway" as const,
      action: "retry" as const,
      code: "ALL_CANDIDATES_FAILED",
      model: "claude-sonnet-4-6",
      callId: "call-p22-001",
      traceId: "trace-p22-999",
      redactedText: `gateway failed using ${skMain} and ${sentinel}`,
      attempts: [
        {
          source: "upstream",
          accountKey: "acct-alpha",
          cause: {
            category: "overloaded" as const,
            source: "upstream" as const,
            action: "retry" as const,
            code: "overloaded_error",
            status: 529,
            redactedText: `Authorization: Bearer ${skAttempt}`,
          },
        },
      ],
    };

    const remoteErr = new RemoteHttpError(503, `upstream error ${skMain}`);
    remoteErr.code = "ALL_CANDIDATES_FAILED";
    remoteErr.errorEnvelope = richEnvelope as unknown as P.ErrorEnvelope;

    const frames: Array<Record<string, unknown>> = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      for (const line of text.split("\n").filter(Boolean)) frames.push(JSON.parse(line));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(workbench, "invoke").mockRejectedValueOnce(remoteErr);

    await handleMcpCall(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "kb_read", arguments: { path: "doc.md" } },
      }),
    );

    const frame = frames.find((f) => f.id === 42) as {
      result: {
        isError: boolean;
        structuredContent: { error: string; errorEnvelope?: typeof richEnvelope };
        content: Array<{ text: string }>;
      };
    };
    expect(frame.result.isError).toBe(true);
    const mcpEnv = frame.result.structuredContent.errorEnvelope;
    expect(mcpEnv).toBeDefined();
    expect(mcpEnv!.code).toBe("ALL_CANDIDATES_FAILED");
    expect(mcpEnv!.model).toBe("claude-sonnet-4-6");
    expect(mcpEnv!.callId).toBe("call-p22-001");
    expect(mcpEnv!.traceId).toBe("trace-p22-999");
    expect(mcpEnv!.attempts).toHaveLength(1);
    expect(mcpEnv!.attempts[0].accountKey).toBe("acct-alpha");
    expect(mcpEnv!.attempts[0].cause.code).toBe("overloaded_error");
    const mcpRawJson = frame.result.content[0].text;
    expect(mcpRawJson).not.toContain(skMain);
    expect(mcpRawJson).not.toContain(skAttempt);
    expect(mcpRawJson).not.toContain(sentinel);
    expect(mcpEnv!.redactedText).toContain("[REDACTED]");
    expect(mcpEnv!.attempts[0].cause.redactedText).toContain("[REDACTED]");

    // 3. CLI error exit preserves redacted errorEnvelope (code/model/attempts/traceId/callId)
    const cliOut = formatCliErrorOutput(remoteErr, true);
    expect(cliOut).not.toContain(skMain);
    expect(cliOut).not.toContain(skAttempt);
    expect(cliOut).not.toContain(sentinel);
    const cliParsed = JSON.parse(cliOut) as {
      status: number;
      code: string;
      error: string;
      errorEnvelope?: typeof richEnvelope;
    };
    expect(cliParsed.status).toBe(503);
    expect(cliParsed.code).toBe("ALL_CANDIDATES_FAILED");
    expect(cliParsed.errorEnvelope).toBeDefined();
    expect(cliParsed.errorEnvelope!.code).toBe("ALL_CANDIDATES_FAILED");
    expect(cliParsed.errorEnvelope!.model).toBe("claude-sonnet-4-6");
    expect(cliParsed.errorEnvelope!.callId).toBe("call-p22-001");
    expect(cliParsed.errorEnvelope!.traceId).toBe("trace-p22-999");
    expect(cliParsed.errorEnvelope!.attempts).toHaveLength(1);
    expect(cliParsed.errorEnvelope!.attempts[0].accountKey).toBe("acct-alpha");
    expect(cliParsed.errorEnvelope!.redactedText).toContain("[REDACTED]");
    expect(cliParsed.errorEnvelope!.attempts[0].cause.redactedText).toContain("[REDACTED]");
  });

  it("故障补丁 #2a: kernel.sqlite 损坏时有有效热快照则隔离坏库并自动从 db-snapshots/ 恢复数据，跳过坏快照与高版本快照", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dir = makeTempDir("syn-db-recovery-snap-");
    const db = new IndexDb(dir);
    const created = db.createProject("machine-test", "Recovered Project", "/tmp/recovered-project");
    const snapshotsDir = path.join(dir, "db-snapshots");
    fs.mkdirSync(snapshotsDir, { recursive: true });
    const validSnapshot = path.join(snapshotsDir, "kernel-v0-to-v1-1000-valid.sqlite");
    db.sql.prepare("VACUUM INTO ?").run(validSnapshot);
    db.sql.close();

    // Put newer invalid candidates in db-snapshots/ to ensure they are skipped
    const emptySnapshot = path.join(snapshotsDir, "kernel-v0-to-v1-2000-empty.sqlite");
    fs.writeFileSync(emptySnapshot, "");
    const corruptSnapshot = path.join(snapshotsDir, "kernel-v0-to-v1-3000-corrupt.sqlite");
    fs.writeFileSync(corruptSnapshot, "GARBAGE_SNAPSHOT_BYTES_NOT_SQLITE");
    const futureSnapshot = path.join(snapshotsDir, "kernel-v1-to-v99-4000-future.sqlite");
    const futureDb = new DatabaseSync(futureSnapshot);
    futureDb.exec("PRAGMA user_version = 99; CREATE TABLE future_only(x INT);");
    futureDb.close();

    const nowSec = Date.now() / 1000;
    fs.utimesSync(validSnapshot, nowSec - 30, nowSec - 30);
    fs.utimesSync(emptySnapshot, nowSec - 20, nowSec - 20);
    fs.utimesSync(corruptSnapshot, nowSec - 10, nowSec - 10);
    fs.utimesSync(futureSnapshot, nowSec - 5, nowSec - 5);

    // Corrupt live kernel.sqlite + sidecars
    const garbagePayload = "CORRUPT_KERNEL_SQLITE_FORENSICS_EVIDENCE_001";
    fs.writeFileSync(path.join(dir, "kernel.sqlite"), garbagePayload);
    fs.writeFileSync(path.join(dir, "kernel.sqlite-wal"), "CORRUPT_WAL_BYTES");
    fs.writeFileSync(path.join(dir, "kernel.sqlite-shm"), "CORRUPT_SHM_BYTES");

    const recovered = openIndexDbWithRecovery(dir);
    try {
      const projects = recovered.projects();
      expect(projects.map((p) => p.projectId)).toContain(created.projectId);
      expect(projects.map((p) => p.name)).toContain("Recovered Project");
    } finally {
      recovered.sql.close();
    }

    // Verify original corrupt file & sidecars were preserved for forensics
    const entries = fs.readdirSync(dir);
    const corruptMain = entries.find((f) => /^kernel\.sqlite\.corrupt\.\d+(?:-[0-9a-f]+)?$/.test(f));
    expect(corruptMain).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, corruptMain!), "utf8")).toBe(garbagePayload);
    expect(entries.some((f) => f === `${corruptMain}-wal`)).toBe(true);
    expect(entries.some((f) => f === `${corruptMain}-shm`)).toBe(true);

    // Verify blackbox log recorded recovery
    const logPath = path.join(dir, "logs", "kernel.log");
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.readFileSync(logPath, "utf8")).toContain("db-recovery");
  });

  it("故障补丁 #2b: 无有效快照时隔离坏库并干净重建 v1 索引库，且保留原坏库取证文件", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dir = makeTempDir("syn-db-recovery-fresh-");
    const garbagePayload = "TOTALLY_CORRUPT_NO_SNAPSHOT_BYTES_002";
    fs.writeFileSync(path.join(dir, "kernel.sqlite"), garbagePayload);

    const rebuilt = openIndexDbWithRecovery(dir);
    try {
      const ver = Number(rebuilt.sql.prepare("PRAGMA user_version").get()!.user_version);
      expect(ver).toBe(CURRENT_DB_SCHEMA_VERSION);
      const created = rebuilt.createProject("machine-test", "Fresh Project", "/tmp/fresh-project");
      expect(rebuilt.projects().map((p) => p.projectId)).toEqual([created.projectId]);
    } finally {
      rebuilt.sql.close();
    }

    const corruptFile = fs.readdirSync(dir).find((f) => f.startsWith("kernel.sqlite.corrupt."));
    expect(corruptFile).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, corruptFile!), "utf8")).toBe(garbagePayload);
  });

  it("故障补丁 #2c: 高版本 DatabaseDowngradeError 绝不误判为损坏，绝不隔离或删除原库", () => {
    const dir = makeTempDir("syn-db-recovery-downgrade-");
    const dbFile = path.join(dir, "kernel.sqlite");
    const future = new DatabaseSync(dbFile);
    future.exec("CREATE TABLE sentinel(v TEXT); INSERT INTO sentinel VALUES ('preserve-me'); PRAGMA user_version = 99;");
    future.close();

    expect(isSqliteCorruptError(new DatabaseDowngradeError(99, 1))).toBe(false);
    expect(isSqliteCorruptError({ code: "DB_VERSION_TOO_NEW", message: "too new" })).toBe(false);
    expect(isSqliteCorruptError({ errcode: 11, message: "database disk image is malformed" })).toBe(true);
    expect(isSqliteCorruptError({ errcode: 26, message: "file is not a database" })).toBe(true);
    expect(isSqliteCorruptError(new Error("SQLITE_CORRUPT: btree corruption"))).toBe(true);
    expect(isSqliteCorruptError(new Error("SQLITE_NOTADB: bad header"))).toBe(true);

    expect(() => openIndexDbWithRecovery(dir)).toThrow(DatabaseDowngradeError);
    expect(fs.readdirSync(dir).some((f) => f.includes(".corrupt."))).toBe(false);

    // Original high-version DB remains completely intact
    const verify = new DatabaseSync(dbFile, { readOnly: true });
    try {
      expect(Number(verify.prepare("PRAGMA user_version").get()!.user_version)).toBe(99);
      expect(verify.prepare("SELECT v FROM sentinel").get()).toEqual({ v: "preserve-me" });
    } finally {
      verify.close();
    }
  });

  it("故障补丁 #2d: acquireLock 容错截断/损坏的 kernel.lock 与损坏的 kernel.sqlite，但活 PID 仍严格抛 AlreadyRunningError", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dir = makeTempDir("syn-lock-recovery-");

    // 1. Corrupt kernel.sqlite + truncated JSON kernel.lock -> recovers BOTH and acquires lock cleanly
    fs.writeFileSync(path.join(dir, "kernel.sqlite"), "CORRUPT_LOCK_GUARD_DB_BYTES");
    fs.writeFileSync(path.join(dir, "kernel.lock"), '{"pid": 123');

    const release1 = acquireLock(dir);
    const lockData1 = JSON.parse(fs.readFileSync(path.join(dir, "kernel.lock"), "utf8")) as { pid: number };
    expect(lockData1.pid).toBe(process.pid);
    expect(fs.readdirSync(dir).some((f) => f.startsWith("kernel.sqlite.corrupt."))).toBe(true);

    // 2. While held by live PID (process.pid), another acquireLock strictly throws AlreadyRunningError
    expect(() => acquireLock(dir)).toThrow(AlreadyRunningError);
    release1();

    // 3. Invalid PID values in kernel.lock (non-positive / missing) -> overwritten safely
    for (const badLock of ['{"pid": -1}', '{"pid": 0}', '{"pid": "abc"}', "{}", "null"]) {
      fs.writeFileSync(path.join(dir, "kernel.lock"), badLock);
      const release = acquireLock(dir);
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, "kernel.lock"), "utf8")) as { pid: number };
      expect(parsed.pid).toBe(process.pid);
      release();
    }

    // Direct call sanity check for recoverCorruptKernelSqlite return shape
    const emptyDir = makeTempDir("syn-recover-empty-");
    const result = recoverCorruptKernelSqlite(emptyDir, new Error("SQLITE_NOTADB"));
    expect(result.quarantinedPath).toBeNull();
    expect(result.restoredFromSnapshot).toBeNull();
    expect(result.rebuiltFresh).toBe(true);
  });

  it("故障补丁 #2e: startKernel 端到端在损坏 kernel.sqlite + 截断 kernel.lock 下自动回退热快照并恢复服务", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = await fixture();
    const created = await f.project();

    await f.restart(() => {
      // Take a valid hot snapshot from the stopped DB before corrupting kernel.sqlite
      const snapDir = path.join(f.dataDir, "db-snapshots");
      fs.mkdirSync(snapDir, { recursive: true });
      const snapFile = path.join(snapDir, "kernel-v0-to-v1-e2e.sqlite");
      const srcDb = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
      try {
        srcDb.prepare("VACUUM INTO ?").run(snapFile);
      } finally {
        srcDb.close();
      }
      // Corrupt kernel.sqlite and write a truncated kernel.lock
      fs.writeFileSync(path.join(f.dataDir, "kernel.sqlite"), "E2E_CORRUPT_KERNEL_SQLITE_BYTES");
      fs.writeFileSync(path.join(f.dataDir, "kernel.lock"), '{"pid": 42');
    });

    const snapshot = await f.client.snapshot();
    expect(snapshot.projects.map((p) => p.projectId)).toContain(created.projectId);
    expect(fs.readdirSync(f.dataDir).some((name) => name.startsWith("kernel.sqlite.corrupt."))).toBe(true);
  });
});
