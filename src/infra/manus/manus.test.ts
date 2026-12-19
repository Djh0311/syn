import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANUS_LEDGER_MAX_BYTES, MANUS_LEDGER_MAX_ITEMS } from "../../shared/contracts/manus";
import { clearProtectedKeyCacheForTests } from "../secretStore";
import { ManusClient, ManusClientError } from "./manusClient";
import { ManusSecretStore } from "./manusSecretStore";

let dataDir: string;
let outsideDir: string;
let projectRoot: string;

beforeEach(() => {
  clearProtectedKeyCacheForTests();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-data-"));
  outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-outside-"));
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-proj-"));
});

afterEach(() => {
  clearProtectedKeyCacheForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.rmSync(projectRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("ManusSecretStore (L2)", () => {
  it("encrypts MANUS_API_KEY via secretBox + secretStore at secrets/manus.enc.json with 0600 permissions", () => {
    const store = new ManusSecretStore(dataDir, { now: () => new Date("2026-12-09T04:00:00.000Z") });
    expect(store.getStatus()).toEqual({
      configured: false,
      baseUrl: "https://api.manus.ai/v1",
    });

    const secretKey = "sk-manus-test-secret-key-9876543210";
    const status = store.updateConfig({
      apiKey: secretKey,
      baseUrl: "https://api.manus.ai/v1/",
    });

    expect(status).toEqual({
      configured: true,
      keyHint: "sk-m...3210",
      baseUrl: "https://api.manus.ai/v1",
      updatedAt: "2026-12-09T04:00:00.000Z",
    });
    expect(JSON.stringify(status)).not.toContain(secretKey);

    const encPath = store.getSecretFilePath();
    expect(encPath).toBe(path.join(dataDir, "secrets", "manus.enc.json"));
    const st = fs.statSync(encPath);
    expect(st.mode & 0o777).toBe(0o600);

    const rawOnDisk = fs.readFileSync(encPath, "utf8");
    expect(rawOnDisk).not.toContain(secretKey);
    const parsedDisk = JSON.parse(rawOnDisk);
    expect(parsedDisk).toMatchObject({ version: 1, nonce: expect.any(String), tag: expect.any(String), data: expect.any(String) });

    expect(store.getApiKey()).toBe(secretKey);

    const cleared = store.updateConfig({ clearKey: true });
    expect(cleared.configured).toBe(false);
    expect(cleared.keyHint).toBeUndefined();
    expect(store.getApiKey()).toBeUndefined();
  });

  it("rejects invalid baseUrl and tampered file permissions", () => {
    const store = new ManusSecretStore(dataDir);
    expect(() => store.updateConfig({ baseUrl: "ftp://bad.example.com" })).toThrow(/http\/https/);
    store.updateConfig({ apiKey: "sk-manus-valid-123456" });
    fs.chmodSync(store.getSecretFilePath(), 0o644);
    expect(() => store.getStatus()).toThrow(/0600|读取 Manus 加密凭据文件失败/);
  });
});

describe("ManusClient (L2 contract replay + security)", () => {
  it("runs full submit -> status -> reply -> download replay and avoids leaking API_KEY to third-party CDN", async () => {
    const store = new ManusSecretStore(dataDir, { now: () => new Date("2026-12-09T04:10:00.000Z") });
    const apiKey = "sk-manus-replay-secret-xyz999";
    store.updateConfig({ apiKey, baseUrl: "https://api.manus.ai/v1" });

    const seenRequests: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    let taskState: "queued" | "waiting_input" | "completed" = "queued";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seenRequests.push({ url, method, headers, body });

      if (url === "https://api.manus.ai/v1/tasks?limit=1" && method === "GET") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url === "https://api.manus.ai/v1/tasks" && method === "POST" && !body?.taskId) {
        taskState = "waiting_input";
        return new Response(
          JSON.stringify({
            task_id: "task-abc-123",
            task_title: "竞品调研报告",
            task_url: "https://manus.im/app/task-abc-123",
            status: "queued",
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.manus.ai/v1/tasks/task-abc-123" && method === "GET") {
        if (taskState === "waiting_input") {
          return new Response(
            JSON.stringify({
              task_id: "task-abc-123",
              status: "waiting_input",
              output: [{ role: "assistant", content: [{ type: "output_text", text: "请确认目标区域" }] }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            task_id: "task-abc-123",
            status: "completed",
            output: [
              {
                role: "assistant",
                content: [
                  { type: "output_text", text: "调研完成，详见附件。" },
                  { type: "output_file", fileName: "../../etc/report.md", fileUrl: "https://cdn.manus.example/files/report.md" },
                  { type: "output_file", fileName: "..\\sub\\report.md", fileUrl: "https://api.manus.ai/v1/files/report2.md" },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.manus.ai/v1/tasks" && method === "POST" && body?.taskId === "task-abc-123") {
        taskState = "completed";
        return new Response(
          JSON.stringify({
            task_id: "task-abc-123",
            status: "running",
          }),
          { status: 200 },
        );
      }
      if (url === "https://cdn.manus.example/files/report.md") {
        return new Response("# Report 1\n", { status: 200 });
      }
      if (url === "https://api.manus.ai/v1/files/report2.md") {
        return new Response("# Report 2\n", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const client = new ManusClient({
      dataDir,
      secretStore: store,
      fetchImpl: mockFetch,
      now: () => new Date("2026-12-09T04:15:00.000Z"),
    });

    const testRes = await client.testConnection();
    expect(testRes.ok).toBe(true);
    expect(testRes.status.lastTestOk).toBe(true);

    const submitted = await client.submitTask({ prompt: "调研 2026 AI 浏览器趋势", title: "竞品调研" });
    expect(submitted.ok).toBe(true);
    expect(submitted.task.taskId).toBe("task-abc-123");
    expect(submitted.task.status).toBe("queued");

    const waiting = await client.getTaskStatus({ taskId: "task-abc-123" });
    expect(waiting.task.status).toBe("waiting_input");
    expect(waiting.task.outputText).toContain("请确认目标区域");

    const replied = await client.replyTask({ taskId: "task-abc-123", message: "仅聚焦北美和亚太" });
    expect(replied.ok).toBe(true);
    expect(replied.task.status).toBe("running");

    const customOut = path.join(projectRoot, "deliverables");
    const downloaded = await client.downloadTaskArtifacts({
      taskId: "task-abc-123",
      targetDir: customOut,
      allowedProjectRoots: [projectRoot],
    });
    expect(downloaded.ok).toBe(true);
    expect(downloaded.files.map((f) => f.name)).toEqual(["report.md", "report-2.md"]);
    expect(fs.readFileSync(path.join(fs.realpathSync(customOut), "report.md"), "utf8")).toBe("# Report 1\n");
    expect(fs.readFileSync(path.join(fs.realpathSync(customOut), "report-2.md"), "utf8")).toBe("# Report 2\n");

    const cdnCall = seenRequests.find((r) => r.url === "https://cdn.manus.example/files/report.md");
    expect(cdnCall?.headers.API_KEY).toBeUndefined();
    const sameOriginCall = seenRequests.find((r) => r.url === "https://api.manus.ai/v1/files/report2.md");
    expect(sameOriginCall?.headers.API_KEY).toBe(apiKey);
  });

  it("blocks path traversal, unregistered targetDir, and symlink escapes on download", async () => {
    const store = new ManusSecretStore(dataDir);
    store.updateConfig({ apiKey: "sk-manus-sec-123456" });

    const client = new ManusClient({
      dataDir,
      secretStore: store,
      fetchImpl: async () => new Response(JSON.stringify({ task_id: "t1", status: "completed", outputText: "ok" }), { status: 200 }),
    });

    // Unregistered folder
    await expect(
      client.downloadTaskArtifacts({ taskId: "t1", targetDir: outsideDir, allowedProjectRoots: [projectRoot] }),
    ).rejects.toThrow(ManusClientError);

    // Dot-dot traversal out of projectRoot
    await expect(
      client.downloadTaskArtifacts({
        taskId: "t1",
        targetDir: path.join(projectRoot, "..", path.basename(outsideDir)),
        allowedProjectRoots: [projectRoot],
      }),
    ).rejects.toThrow(/拒绝下载/);

    // Symlink inside projectRoot pointing outside
    const linkPath = path.join(projectRoot, "escape-link");
    fs.symlinkSync(outsideDir, linkPath);
    await expect(
      client.downloadTaskArtifacts({
        taskId: "t1",
        targetDir: path.join(linkPath, "nested"),
        allowedProjectRoots: [projectRoot],
      }),
    ).rejects.toThrow(/拒绝下载/);

    // Default manus-outputs/<taskId> works
    const safeDefault = await client.downloadTaskArtifacts({
      taskId: "t1",
      allowedProjectRoots: [],
    });
    expect(safeDefault.targetDir).toBe(path.join(fs.realpathSync(dataDir), "manus-outputs", "t1"));
    expect(safeDefault.files[0]?.name).toBe("manus-output.md");
  });

  it("bounds ledger to 500 items and 512KB by pruning oldest terminal tasks first", async () => {
    const store = new ManusSecretStore(dataDir);
    store.updateConfig({ apiKey: "sk-manus-ledger-123456" });

    let seq = 0;
    const client = new ManusClient({
      dataDir,
      secretStore: store,
      now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, ++seq)),
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    // Seed 505 tasks (504 completed + 1 running at the very oldest slot)
    const items = Array.from({ length: 505 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 8, 0, 0, i)).toISOString();
      return {
        taskId: `task-${i}`,
        status: i === 0 ? ("running" as const) : ("completed" as const),
        promptSummary: `summary-${i}`,
        createdAt: ts,
        updatedAt: ts,
        ...(i === 0 ? {} : { completedAt: ts }),
        artifacts: [],
      };
    });
    fs.mkdirSync(path.dirname(client.getLedgerPath()), { recursive: true });
    fs.writeFileSync(
      client.getLedgerPath(),
      JSON.stringify({ version: 1, updatedAt: items[504].updatedAt, items }),
      "utf8",
    );

    // Trigger ledger rewrite via getTaskStatus on running task-0 (or submit)
    const submitClient = new ManusClient({
      dataDir,
      secretStore: store,
      now: () => new Date(Date.UTC(2026, 11, 9, 1, 0, 0)),
      fetchImpl: async () =>
        new Response(JSON.stringify({ task_id: "task-newest", status: "queued" }), { status: 200 }),
    });
    await submitClient.submitTask({ prompt: "newest task" });

    const listed = submitClient.listTasks();
    expect(listed.total).toBe(MANUS_LEDGER_MAX_ITEMS);
    expect(listed.truncatedCount).toBe(6);
    expect(listed.tasks.some((t) => t.taskId === "task-0")).toBe(true); // active running task preserved
    expect(listed.tasks.some((t) => t.taskId === "task-1")).toBe(false); // oldest terminal pruned

    // Byte size bound (<= 512KB)
    const bigText = "X".repeat(80_000);
    const bigItems = Array.from({ length: 12 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 9, 2, 0, i)).toISOString();
      return {
        taskId: `big-${i}`,
        status: "completed" as const,
        promptSummary: `big-${i}`,
        outputText: bigText,
        createdAt: ts,
        updatedAt: ts,
        completedAt: ts,
        artifacts: [],
      };
    });
    fs.writeFileSync(
      client.getLedgerPath(),
      JSON.stringify({ version: 1, updatedAt: bigItems[11].updatedAt, items: bigItems }),
      "utf8",
    );
    await submitClient.submitTask({ prompt: "compact byte limit check" });
    const bytes = fs.statSync(client.getLedgerPath()).size;
    expect(bytes).toBeLessThanOrEqual(MANUS_LEDGER_MAX_BYTES);
  });

  it("converges immediately when compacting >512KB ledger filled with running non-terminal tasks having outputText > 512", async () => {
    const store = new ManusSecretStore(dataDir);
    store.updateConfig({ apiKey: "sk-manus-nonterminal-123456" });

    const submitClient = new ManusClient({
      dataDir,
      secretStore: store,
      now: () => new Date(Date.UTC(2026, 11, 9, 3, 0, 0)),
      fetchImpl: async () =>
        new Response(JSON.stringify({ task_id: "task-running-new", status: "running" }), { status: 200 }),
    });

    const longRunningOutput = "R".repeat(80_000);
    const runningItems = Array.from({ length: 12 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 9, 2, 0, i)).toISOString();
      return {
        taskId: `running-${i}`,
        status: "running" as const,
        promptSummary: `running-${i}`,
        outputText: longRunningOutput,
        createdAt: ts,
        updatedAt: ts,
        artifacts: [],
      };
    });
    fs.mkdirSync(path.dirname(submitClient.getLedgerPath()), { recursive: true });
    fs.writeFileSync(
      submitClient.getLedgerPath(),
      JSON.stringify({ version: 1, updatedAt: runningItems[11].updatedAt, items: runningItems }),
      "utf8",
    );

    const submitted = await submitClient.submitTask({ prompt: "trigger running-only compaction" });
    expect(submitted.ok).toBe(true);

    const bytes = fs.statSync(submitClient.getLedgerPath()).size;
    expect(bytes).toBeLessThanOrEqual(MANUS_LEDGER_MAX_BYTES);
    const listed = submitClient.listTasks({ limit: 50 });
    expect(listed.tasks.some((t) => t.outputText?.length === 512 && t.outputText.endsWith("…[truncated]"))).toBe(true);

    // Also verify when >500 running tasks all have outputText > 512 and total > 512KB:
    // truncates each outputText once to <= 512 without looping and then pops down to 500 items.
    const mediumRunningOutput = "M".repeat(1_200);
    const manyRunningItems = Array.from({ length: 505 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 9, 4, 0, i)).toISOString();
      return {
        taskId: `many-running-${i}`,
        status: "running" as const,
        promptSummary: `many-${i}`,
        outputText: mediumRunningOutput,
        createdAt: ts,
        updatedAt: ts,
        artifacts: [],
      };
    });
    fs.writeFileSync(
      submitClient.getLedgerPath(),
      JSON.stringify({ version: 1, updatedAt: manyRunningItems[504].updatedAt, items: manyRunningItems }),
      "utf8",
    );

    const submittedMany = await submitClient.submitTask({ prompt: "trigger full running compaction" });
    expect(submittedMany.ok).toBe(true);
    expect(fs.statSync(submitClient.getLedgerPath()).size).toBeLessThanOrEqual(MANUS_LEDGER_MAX_BYTES);
    const manyListed = submitClient.listTasks({ limit: MANUS_LEDGER_MAX_ITEMS });
    expect(manyListed.total).toBe(MANUS_LEDGER_MAX_ITEMS);
    expect(manyListed.tasks.every((t) => !t.outputText || t.outputText.length <= 512)).toBe(true);
  });

  it("redacts API key from network error messages", async () => {
    const store = new ManusSecretStore(dataDir);
    const apiKey = "sk-manus-leak-check-1234567890";
    store.updateConfig({ apiKey });

    const client = new ManusClient({
      dataDir,
      secretStore: store,
      fetchImpl: async () => {
        throw new Error(`upstream rejected ${apiKey}`);
      },
    });

    const testRes = await client.testConnection();
    expect(testRes.ok).toBe(false);
    expect(testRes.message).not.toContain(apiKey);
    await expect(client.submitTask({ prompt: "hello" })).rejects.toThrow(/\[REDACTED\]/);
  });

  it("follows same-origin 302 manually, strips API_KEY on cross-origin redirect to S3, and preserves download", async () => {
    const store = new ManusSecretStore(dataDir);
    const apiKey = "sk-manus-redirect-secret-123456";
    store.updateConfig({ apiKey, baseUrl: "https://api.manus.ai/v1" });

    const seenDownloads: Array<{ url: string; headers: Record<string, string>; redirect?: RequestRedirect }> = [];
    const client = new ManusClient({
      dataDir,
      secretStore: store,
      fetchImpl: (async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url === "https://api.manus.ai/v1/tasks/task-redir-1") {
          return new Response(
            JSON.stringify({
              task_id: "task-redir-1",
              status: "completed",
              artifacts: [{ name: "report.md", url: "https://api.manus.ai/v1/files/report.md" }],
            }),
            { status: 200 },
          );
        }
        seenDownloads.push({ url, headers, redirect: init?.redirect });
        if (url === "https://api.manus.ai/v1/files/report.md") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://s3.example-cdn.test/report.md?sig=abc" },
          });
        }
        if (url === "https://s3.example-cdn.test/report.md?sig=abc") {
          return new Response("# Redirected Report\n", { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch,
    });

    const out = await client.downloadTaskArtifacts({
      taskId: "task-redir-1",
      targetDir: path.join(projectRoot, "redir-out"),
      allowedProjectRoots: [projectRoot],
    });

    expect(out.ok).toBe(true);
    expect(out.files).toHaveLength(1);
    expect(fs.readFileSync(out.files[0]!.path, "utf8")).toBe("# Redirected Report\n");
    expect(seenDownloads).toHaveLength(2);
    expect(seenDownloads[0]).toMatchObject({
      url: "https://api.manus.ai/v1/files/report.md",
      redirect: "manual",
    });
    expect(seenDownloads[0]!.headers.API_KEY).toBe(apiKey);
    expect(seenDownloads[1]).toMatchObject({
      url: "https://s3.example-cdn.test/report.md?sig=abc",
      redirect: "manual",
    });
    expect(seenDownloads[1]!.headers.API_KEY).toBeUndefined();
  });

  it("quarantines corrupt ledger JSON into .corrupt-<timestamp> backup instead of silently overwriting", async () => {
    const store = new ManusSecretStore(dataDir);
    store.updateConfig({ apiKey: "sk-manus-corrupt-123456" });

    const client = new ManusClient({
      dataDir,
      secretStore: store,
      now: () => new Date("2026-12-09T04:30:00.000Z"),
      fetchImpl: async () =>
        new Response(JSON.stringify({ task_id: "task-recovered-1", status: "queued" }), { status: 200 }),
    });

    const ledgerPath = client.getLedgerPath();
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, "{corrupt-json-payload", "utf8");

    const listed = client.listTasks();
    expect(listed.total).toBe(0);
    expect(listed.tasks).toEqual([]);

    const modulesDir = path.dirname(ledgerPath);
    const corruptFiles = fs.readdirSync(modulesDir).filter((name) => name.startsWith("manus-tasks.json.corrupt-"));
    expect(corruptFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(modulesDir, corruptFiles[0]!), "utf8")).toBe("{corrupt-json-payload");

    const submitted = await client.submitTask({ prompt: "recover after corrupt ledger" });
    expect(submitted.ok).toBe(true);
    expect(client.listTasks().total).toBe(1);
  });
});
