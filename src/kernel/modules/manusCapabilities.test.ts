import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearProtectedKeyCacheForTests } from "../../infra/secretStore";
import { CapabilityRegistry, type CapabilityDefinition } from "../capabilityRegistry";
import { registerManusCapabilities } from "./manusCapabilities";

let dataDir: string;
let projectDir: string;
let outsideDir: string;

beforeEach(() => {
  clearProtectedKeyCacheForTests();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-cap-data-"));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-cap-proj-"));
  outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-manus-cap-out-"));
});

afterEach(() => {
  clearProtectedKeyCacheForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

describe("registerManusCapabilities (L3)", () => {
  it("registers all 8 manus tools into CapabilityRegistry and replays full workflow + path guard", async () => {
    const definitions: CapabilityDefinition[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.endsWith("/tasks?limit=1") && method === "GET") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.endsWith("/tasks") && method === "POST" && !body?.taskId) {
        return new Response(JSON.stringify({ task_id: "m-task-1", status: "queued" }), { status: 200 });
      }
      if (url.endsWith("/tasks") && method === "POST" && body?.taskId === "m-task-1") {
        return new Response(JSON.stringify({ task_id: "m-task-1", status: "running" }), { status: 200 });
      }
      if (url.endsWith("/tasks/m-task-1") && method === "GET") {
        return new Response(
          JSON.stringify({
            task_id: "m-task-1",
            status: "completed",
            outputText: "Manus 交付完成",
            artifacts: [{ name: "summary.txt", url: "https://cdn.example.com/summary.txt" }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://cdn.example.com/summary.txt") {
        return new Response("hello manus", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    registerManusCapabilities({
      dir: dataDir,
      definitions,
      getProjectRoots: () => [projectDir],
      fetchImpl: mockFetch,
      now: () => new Date("2026-12-09T04:30:00.000Z"),
    });

    const registry = new CapabilityRegistry({ dataDir });
    for (const def of definitions) registry.register(def);

    const caps = registry.listCapabilities().filter((c) => c.id.startsWith("manus_") && c.moduleId === "toolbox");
    expect(caps.map((c) => c.id).sort()).toEqual([
      "manus_config_get",
      "manus_config_set",
      "manus_config_test",
      "manus_download",
      "manus_reply",
      "manus_status",
      "manus_submit",
      "manus_tasks_list",
    ]);
    expect(caps.find((c) => c.id === "manus_submit")?.mutating).toBe(true);
    expect(caps.find((c) => c.id === "manus_status")?.mutating).toBe(false);
    expect(caps.find((c) => c.id === "manus_reply")?.mutating).toBe(true);
    expect(caps.find((c) => c.id === "manus_download")?.mutating).toBe(true);

    const ctx = { caller: "test-mcp" };
    const apiKey = "sk-manus-kernel-test-999999";
    const setRes = (await registry.invoke("manus_config_set", { apiKey, baseUrl: "https://api.manus.ai/v1" }, ctx)).result as Record<string, unknown>;
    expect(setRes.configured).toBe(true);
    expect(JSON.stringify(setRes)).not.toContain(apiKey);

    const getRes = (await registry.invoke("manus_config_get", {}, ctx)).result as Record<string, unknown>;
    expect(getRes).toMatchObject({ configured: true, keyHint: "sk-m...9999", baseUrl: "https://api.manus.ai/v1" });

    const testRes = (await registry.invoke("manus_config_test", {}, ctx)).result as { ok: boolean };
    expect(testRes.ok).toBe(true);

    const subRes = (await registry.invoke("manus_submit", { prompt: "分析方案" }, ctx)).result as { ok: boolean; task: { taskId: string } };
    expect(subRes.ok).toBe(true);
    expect(subRes.task.taskId).toBe("m-task-1");

    const repRes = (await registry.invoke("manus_reply", { taskId: "m-task-1", message: "继续" }, ctx)).result as { ok: boolean };
    expect(repRes.ok).toBe(true);

    const statusRes = (await registry.invoke("manus_status", { taskId: "m-task-1" }, ctx)).result as { task: { status: string } };
    expect(statusRes.task.status).toBe("completed");

    // Outside unregistered project root is rejected
    await expect(
      registry.invoke("manus_download", { taskId: "m-task-1", targetDir: outsideDir }, ctx),
    ).rejects.toThrow(/拒绝下载/);

    // Registered project root succeeds
    const dlTarget = path.join(projectDir, "manus-dl");
    const dlRes = (await registry.invoke("manus_download", { taskId: "m-task-1", targetDir: dlTarget }, ctx)).result as {
      ok: boolean;
      files: Array<{ name: string; path: string }>;
    };
    expect(dlRes.ok).toBe(true);
    expect(dlRes.files[0]?.name).toBe("summary.txt");
    expect(fs.readFileSync(dlRes.files[0]!.path, "utf8")).toBe("hello manus");

    const listRes = (await registry.invoke("manus_tasks_list", {}, ctx)).result as { total: number; tasks: Array<{ taskId: string }> };
    expect(listRes.total).toBe(1);
    expect(listRes.tasks[0]?.taskId).toBe("m-task-1");
  });
});
