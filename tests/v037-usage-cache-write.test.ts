import { fixture } from "./kernelFixture";
import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UsageService } from "../src/kernel/usage/usageService";

it("用量缓存目标不可写时仍能读取实数，障碍消失后补存并清除提示", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "syn-037-cache-"));
  const target = join(dataDir, "usage-cache.json");
  try {
    await mkdir(target);
    await writeFile(join(target, "sentinel"), "leave intact");
    const claude = join(dataDir, "transcript");
    await mkdir(claude);
    const item = {
      type: "assistant", timestamp: new Date(Date.now() - 60_000).toISOString(), sessionId: "local-only",
      requestId: "isolated-request", cwd: "/project", message: {
        id: "measured", model: "claude-sonnet", usage: {
          input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40,
        },
      },
    };
    const file = join(claude, "usage.jsonl");
    await writeFile(file, JSON.stringify(item) + "\n");
    const unused = join(dataDir, "unused");
    const options = {
      dataDir, machine: { machineId: "isolated", hostname: "fixture", displayName: "Mac", osKind: "mac" as const },
      logRoots: { claude, codex: unused, agy: unused, agyHomes: unused, lenny: unused },
    };
    const service = new UsageService(options);
    const { client } = await fixture({ usageService: service });
    const first = await client.usage("7d");
    expect(first.overview.totals.totalTokens).toBe(100);
    expect(first.scanMeta).toMatchObject({ partial: false, cacheWriteError: expect.stringMatching(/缓存/) });
    expect(await readFile(join(target, "sentinel"), "utf8")).toBe("leave intact");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(item);
    await rename(target, join(dataDir, "saved-dir"));
    const second = (await client.invokeCapability("gateway.usage", { range: "7d" })).result as typeof first;
    expect(second.overview).toEqual(first.overview);
    expect(second.scanMeta).not.toHaveProperty("cacheWriteError", expect.any(String));
    expect(JSON.parse(await readFile(target, "utf8"))).toMatchObject({ encoding: "gzip-base64" });
    const fresh = await new UsageService(options).getSummary("7d");
    expect(fresh.scanMeta).toMatchObject({ partial: false, cachedFiles: 1, filesScanned: 0 });
    expect(fresh.overview.totals).toEqual(first.overview.totals);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("两个本机入口同时读半成品只扫一次，下一次允许继续；完成后复用", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "syn-usage-interrupted-"));
  try {
    const unused = join(dataDir, "unused");
    const service = new UsageService({
      dataDir, machine: { machineId: "local", displayName: "Mac", hostname: "local", osKind: "mac" },
      logRoots: { claude: unused, agy: unused, agyHomes: unused, codex: unused, lenny: unused },
    });
    const getSummary = vi.fn<typeof service.getSummary>(async (...args) => service.getSummary(...args));
    getSummary.mockImplementationOnce(async (...args) => {
      const actual = await service.getSummary(...args);
      return { ...actual, scanMeta: { ...actual.scanMeta, partial: true, pendingFiles: 1 } };
    });
    const { client } = await fixture({ usageService: { getSummary } });
    const first = await client.usage("24h");
    expect(first.scanMeta.partial).toBe(true);
    const [next, other] = await Promise.all([client.usage("24h"), client.invokeCapability("gateway.usage", { range: "24h" })]);
    expect(next.scanMeta.partial).toBe(false);
    expect((other.result as typeof first).scanMeta.partial).toBe(false);
    expect(getSummary).toHaveBeenCalledTimes(2);
    await client.usage("24h");
    expect(getSummary).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
