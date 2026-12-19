import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MANUS_TASK_SHIM_EXAMPLE, runManusCli } from "./manusCli";
import { manusSessionRoute } from "./workbench";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const networkInterfaces = vi.fn(() => ({}));
  return { ...actual, networkInterfaces, default: { ...actual, networkInterfaces } };
});

function makeRecorder(handler: (capabilityId: string, input: Record<string, unknown>, headers: Record<string, string>) => unknown) {
  const calls: Array<{ url: string; capabilityId: string; input: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const match = /\/api\/capabilities\/([^/]+)\/invoke$/.exec(url);
    if (!match) {
      return new Response(JSON.stringify({ error: `unexpected route ${url}` }), { status: 404 });
    }
    const capabilityId = decodeURIComponent(match[1]);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { input?: Record<string, unknown> }) : {};
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, capabilityId, input: body.input ?? {}, headers });
    const result = handler(capabilityId, body.input ?? {}, headers);
    return new Response(JSON.stringify({ result, idempotentReplay: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

describe("manusCli (L4)", () => {
  it("prints help and documents ~/bin/manus-task shim", async () => {
    const out: string[] = [];
    const code = await runManusCli(["--help"], { stdout: (s) => out.push(s) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("~/bin/manus-task");
    expect(MANUS_TASK_SHIM_EXAMPLE).toContain('exec syn manus "$@"');
  });

  it("invokes submit, status, reply, download, list, and config via kernel HTTP capabilities", async () => {
    const { calls, fetchImpl } = makeRecorder((capId) => {
      if (capId === "manus_submit") {
        return {
          ok: true,
          task: {
            taskId: "t-cli-1",
            status: "queued",
            promptSummary: "调研任务",
            createdAt: "2026-12-09T00:00:00Z",
            updatedAt: "2026-12-09T00:00:00Z",
            artifacts: [],
          },
        };
      }
      if (capId === "manus_status") {
        return {
          ok: true,
          source: "remote",
          task: {
            taskId: "t-cli-1",
            status: "completed",
            promptSummary: "调研任务",
            outputText: "已完成",
            createdAt: "2026-12-09T00:00:00Z",
            updatedAt: "2026-12-09T00:01:00Z",
            artifacts: [],
          },
        };
      }
      if (capId === "manus_reply") {
        return {
          ok: true,
          task: {
            taskId: "t-cli-1",
            status: "running",
            promptSummary: "调研任务",
            createdAt: "2026-12-09T00:00:00Z",
            updatedAt: "2026-12-09T00:02:00Z",
            artifacts: [],
          },
        };
      }
      if (capId === "manus_download") {
        return {
          ok: true,
          taskId: "t-cli-1",
          targetDir: "/tmp/proj/out",
          files: [{ name: "a.md", path: "/tmp/proj/out/a.md", sizeBytes: 12 }],
          task: {
            taskId: "t-cli-1",
            status: "completed",
            promptSummary: "调研任务",
            createdAt: "2026-12-09T00:00:00Z",
            updatedAt: "2026-12-09T00:03:00Z",
            artifacts: [],
          },
        };
      }
      if (capId === "manus_tasks_list") {
        return { ok: true, tasks: [], total: 0, truncatedCount: 0, updatedAt: "2026-12-09T00:03:00Z" };
      }
      if (capId === "manus_config_set" || capId === "manus_config_get") {
        return { configured: true, keyHint: "sk-m...9876", baseUrl: "https://api.manus.ai/v1" };
      }
      if (capId === "manus_config_test") {
        return { ok: true, message: "连接成功 (12ms)", latencyMs: 12, status: { configured: true, keyHint: "sk-m...9876", baseUrl: "https://api.manus.ai/v1", lastTestOk: true } };
      }
      return {};
    });

    const out: string[] = [];
    const err: string[] = [];
    const common = {
      baseUrl: "http://127.0.0.1:18940",
      token: "syn_cli_token",
      fetchImpl,
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
    };

    expect(await runManusCli(["submit", "--prompt", "调研任务", "--title", "调研", "--json"], common)).toBe(0);
    expect(await runManusCli(["status", "t-cli-1", "--no-refresh"], common)).toBe(0);
    expect(await runManusCli(["reply", "t-cli-1", "--message", "补充区域"], common)).toBe(0);
    expect(await runManusCli(["download", "t-cli-1", "--target-dir", "/tmp/proj/out", "--no-overwrite"], common)).toBe(0);
    expect(await runManusCli(["list", "--limit", "10", "--status", "completed"], common)).toBe(0);
    expect(
      await runManusCli(["config", "set", "--api-key-stdin", "--base-url", "https://api.manus.ai/v1"], {
        ...common,
        stdinText: "sk-manus-secret-9876\n",
      }),
    ).toBe(0);
    expect(await runManusCli(["config", "get"], common)).toBe(0);
    expect(await runManusCli(["config", "test"], common)).toBe(0);

    expect(err).toEqual([]);
    expect(calls.map((c) => c.capabilityId)).toEqual([
      "manus_submit",
      "manus_status",
      "manus_reply",
      "manus_download",
      "manus_tasks_list",
      "manus_config_set",
      "manus_config_get",
      "manus_config_test",
    ]);
    expect(calls[0]?.headers.authorization).toBe("Bearer syn_cli_token");
    expect(calls[1]?.input).toEqual({ taskId: "t-cli-1", refresh: false });
    expect(calls[2]?.input).toEqual({ taskId: "t-cli-1", message: "补充区域" });
    expect(calls[3]?.input).toEqual({ taskId: "t-cli-1", targetDir: "/tmp/proj/out", overwrite: false });
    expect(calls[4]?.input).toEqual({ limit: 10, status: "completed" });
    expect(calls[5]?.input).toEqual({ apiKey: "sk-manus-secret-9876", baseUrl: "https://api.manus.ai/v1" });
    expect(out.join("\n")).not.toContain("sk-manus-secret-9876");
  });

  it("returns exit code 1 and writes stderr on invalid arguments or HTTP errors", async () => {
    const err: string[] = [];
    const code = await runManusCli(["unknown-cmd"], { stderr: (s) => err.push(s) });
    expect(code).toBe(1);
    expect(err[0]).toContain("未知 manus 子命令");

    const code2 = await runManusCli(["status"], { stderr: (s) => err.push(s) });
    expect(code2).toBe(1);
    expect(err[1]).toContain("缺少 taskId");
  });
});

describe("Manus session routing", () => {
  const proof = "fixture-manus-origin";
  const address = "192.0.2.45";
  const home = "http://" + address + ":18940";
  const unverified = /无法确认本机 Syn Kernel 地址/;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(networkInterfaces).mockReturnValue({});
  });

  function bindFixture(endpoint = home, lockPid = process.pid) {
    const dir = mkdtempSync(join(tmpdir(), "syn-manus-local-route-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv("SYN_V2_URL", home);
    vi.stubEnv("SYN_V2_DATA_DIR", dir);
    vi.stubEnv("SYN_V2_MANUS_ORIGIN", proof);
    vi.mocked(networkInterfaces).mockReturnValue({
      fixture: [{
        address, family: "IPv4", netmask: "255.255.255.0", mac: "02:00:00:00:00:01",
        internal: false, cidr: address + "/24",
      }],
    });
    writeFileSync(join(dir, "kernel-endpoint.json"), JSON.stringify({ baseUrl: endpoint, port: 18940, pid: process.pid }), { mode: 0o600 });
    writeFileSync(join(dir, "kernel.lock"), JSON.stringify({ pid: lockPid, bootedAt: new Date().toISOString() }), { mode: 0o600 });
    return dir;
  }

  it.each([
    ["http://127.0.0.1:18940", "http://127.0.0.1:18940"],
    ["http://[::1]:18940", "http://[::1]:18940"],
    ["http://0.0.0.0:18940", "http://127.0.0.1:18940"],
    ["http://[::]:18940", "http://[::1]:18940"],
  ])("routes the proof for %s through the local origin %s", (home, url) => {
    vi.stubEnv("SYN_V2_URL", home);
    vi.stubEnv("SYN_V2_MANUS_ORIGIN", proof);
    expect(manusSessionRoute("manus_submit", {}, home)).toEqual({ url, proof, targetOrigin: undefined, targetNode: undefined });
  });

  it("does not trust an unverified non-loopback source just because it is configured as the bind address", async () => {
    vi.stubEnv("SYN_V2_URL", home);
    vi.stubEnv("SYN_V2_HOST", address);
    vi.stubEnv("SYN_V2_MANUS_ORIGIN", proof);
    expect(() => manusSessionRoute("manus_submit", {}, home)).toThrow(unverified);
    const { calls, fetchImpl } = makeRecorder(() => ({}));
    const errors: string[] = [];
    expect(await runManusCli(["submit", "--prompt", "Fixture summary"], {
      baseUrl: home, token: "fixture-explicit-auth", fetchImpl, stderr: (error) => errors.push(error),
    })).toBe(1);
    expect(errors).toEqual([expect.stringMatching(unverified)]);
    expect(calls).toEqual([]);
    vi.stubEnv("SYN_V2_MANUS_ORIGIN", undefined);
    expect(manusSessionRoute("manus_submit", {}, home)).toBeUndefined();
  });

  it("uses the verified non-loopback kernel with the local caller token and Manus proof", async () => {
    const dir = bindFixture();
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ activeTokens: ["fixture-local-auth"] }), { mode: 0o600 });
    expect(manusSessionRoute("manus_submit", {}, home)).toEqual({
      url: home, proof, targetOrigin: undefined, targetNode: undefined,
    });
    const { calls, fetchImpl } = makeRecorder(() => ({
      ok: true, task: { taskId: "fixture-task", status: "queued", artifacts: [] },
    }));
    const errors: string[] = [];
    const code = await runManusCli(["submit", "--prompt", "Fixture summary"], {
      fetchImpl, stdout: () => {}, stderr: (error) => errors.push(error),
    });
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    expect(calls).toEqual([expect.objectContaining({
      url: home + "/api/capabilities/manus_submit/invoke",
      headers: expect.objectContaining({ "x-syn-manus-origin": proof, authorization: "Bearer fixture-local-auth" }),
    })]);
  });

  it.each(["another endpoint", "another lock owner"])("rejects a local interface with %s", (mismatch) => {
    bindFixture(
      mismatch === "another endpoint" ? "http://" + address + ":18941" : home,
      mismatch === "another lock owner" ? process.pid + 1 : process.pid,
    );
    expect(() => manusSessionRoute("manus_submit", {}, home)).toThrow(unverified);
  });

  it("keeps a paired submission proof on the local hop and never adds it to a remote download", () => {
    const home = "http://127.0.0.1:18940";
    const target = "http://198.51.100.20:18940";
    vi.stubEnv("SYN_V2_URL", home);
    vi.stubEnv("SYN_V2_MANUS_ORIGIN", proof);
    expect(manusSessionRoute("invoke_capability", { id: "manus_submit", input: {} }, target, "fixture-peer")).toEqual({
      url: home, proof, targetOrigin: target, targetNode: "fixture-peer",
    });
    expect(manusSessionRoute("manus_download", {}, target, "fixture-peer")).toBeUndefined();
  });
});
