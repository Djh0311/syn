import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexDb } from "../db";
import { startKernel } from "../server";
import { MarkdownStore } from "../memory";
import { RenewalStore, parseRenewalTable } from "../memory/renewals";
import { EventBus } from "../eventBus";
import { SettingsManager } from "../settingsManager";
import { ModuleRegistry } from "../moduleRegistry";
import { CapabilitySpine, buildCapabilityEnvelope } from "./capabilitySpine";
import { ReadModelIndex } from "./readModelIndex";
import { createGatewayDomain } from "./gatewayDomain";
import { handle as handleGateway } from "../modules/gateway";
import type { KernelContext, DomainRequest } from "../modules/context";
import { entries } from "../acpEntries";
import type { AcpEngine } from "../acpEngine";
import type { TerminalManager } from "../terminalManager";
import type { JobQueue } from "../jobQueue";
import { UsageService } from "../usage/usageService";

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Kernel domains: CapabilitySpine, ReadModelIndex, RC-01 renewals isolation, RC-05 claudeStatus", () => {
  it("CapabilitySpine validates scope, isolates faults, and bumps ReadModelIndex revisions", async () => {
    const index = new ReadModelIndex();
    const spine = new CapabilitySpine({ readModelIndex: index });

    let computeCount = 0;
    const first = index.getOrCompute("snapshot", "local-1", () => {
      computeCount++;
      return { threads: 3 };
    });
    expect(first.revision).toBe(0);
    expect(first.stale).toBe(false);

    const t0 = performance.now();
    const cached = index.getOrCompute("snapshot", "local-1", () => {
      computeCount++;
      return { threads: 99 };
    });
    const readMs = performance.now() - t0;
    expect(readMs).toBeLessThan(2);
    expect(computeCount).toBe(1);
    expect(cached.data).toEqual({ threads: 3 });

    const env = buildCapabilityEnvelope({
      domain: "sessions",
      operation: "create_thread",
      scope: { channel: "desktop", machineId: "local-1", projectId: "proj-1" },
      payload: { title: "hello" },
    });
    const dispatched = await spine.dispatch(env, async () => ({ threadId: "t-1" }));
    expect(dispatched.ok).toBe(true);
    expect(dispatched.result).toEqual({ threadId: "t-1" });

    // Both sessions & snapshot revisions bumped monotonically
    expect(index.getRevision("sessions")).toBe(1);
    expect(index.getRevision("snapshot")).toBe(1);
    const recomputed = index.getOrCompute("snapshot", "local-1", () => {
      computeCount++;
      return { threads: 4 };
    });
    expect(computeCount).toBe(2);
    expect(recomputed.revision).toBe(1);
    expect(recomputed.data).toEqual({ threads: 4 });

    // Invalid channel scope rejected with 400
    expect(() =>
      buildCapabilityEnvelope({
        domain: "sessions",
        operation: "bad",
        scope: { channel: "unknown-channel" as never },
        payload: {},
      }),
    ).toThrow(/无效的调用通道/);
  });

  it("RC-01: tolerant renewal parser handles 已停订, 月度->月付, and collects malformed lines without throwing 400", () => {
    const dir = makeTempDir("syn-rc01-");
    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const store = new MarkdownStore(dir, kbDir);
    const renewals = new RenewalStore(store);

    const markdown = [
      "# 续费与成本台账",
      "",
      "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| AI订阅额度 | Claude 官方订阅 | 主力编码 | 月度 | $200 | 已停订 | 自动扣款 | P0 | 已退订停止后台探活 |",
      "| AI订阅额度 | Exa 免费档 | 联网检索 | 月度 | $0 | 长期 | 永久免费 | P2 | 正常 |",
      "| 损坏分类 | 坏行测试 | 缺列测试 | 月付 |",
      "| 域名证书 | example.com | 主域名 | 年付 | CNY 88 | 2027-01-15 | 手动续费 | P0 | 正常 |",
      "",
    ].join("\n");

    // Strict mode still throws for legacy strict callers
    expect(() => parseRenewalTable(markdown)).toThrow("9 列");

    // Tolerant mode parses valid rows, normalizes 月度->月付, supports 已停订, and records line anomaly
    const parsed = parseRenewalTable(markdown, { tolerant: true });
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0].cycle).toBe("月付");
    expect(parsed.rows[0].nextDueDate).toBe("已停订");
    expect(parsed.rows[1].cycle).toBe("月付");
    expect(parsed.parseAnomalies).toHaveLength(1);
    expect(parsed.parseAnomalies[0]).toMatchObject({
      line: 7,
      raw: "| 损坏分类 | 坏行测试 | 缺列测试 | 月付 |",
    });
    expect(parsed.parseAnomalies[0].reason).toContain("第 7 行");

    // RenewalStore.list() returns valid items + parseAnomalies without crashing
    fs.writeFileSync(path.join(kbDir, "续费与成本台账.md"), markdown, "utf8");
    const payload = renewals.list();
    expect(payload.items).toHaveLength(3);
    expect(payload.parseAnomalies).toHaveLength(1);
    expect(payload.summary.monthlyFixedUsd).toBe(0); // Stopped subscription does not inflate active recurring spend
    const claudeItem = payload.items.find((i) => i.name === "Claude 官方订阅");
    expect(claudeItem?.alertLevel).toBe("none");
    expect(claudeItem?.canQuickRenew).toBe(false);

    const tolerantResponse = renewals.listTolerant();
    expect(tolerantResponse.items).toHaveLength(3);
    expect(tolerantResponse.anomalies).toHaveLength(1);

    // LOW-1: dirty ledger must not break getIgnoredGatewayAnchors() or create/update writes; malformed row preserved in-place
    expect([...renewals.getIgnoredGatewayAnchors()]).toEqual([]);
    const afterCreate = renewals.create({
      category: "SaaS与保号",
      name: "New SaaS",
      purpose: "Test",
      cycle: "月付",
      costRaw: "$10",
      nextDueDate: "2027-02-01",
      method: "自动扣款",
      risk: "P2",
      notes: "正常",
    });
    expect(afterCreate.items).toHaveLength(4);
    expect(afterCreate.parseAnomalies).toHaveLength(1);
    const updatedMd = fs.readFileSync(path.join(kbDir, "续费与成本台账.md"), "utf8");
    expect(updatedMd).toContain("| 损坏分类 | 坏行测试 | 缺列测试 | 月付 |");
    expect(updatedMd).toContain("New SaaS");

    // MF-2: deleting row A from [A, B, malformed-C] preserves both B and trailing malformed-C verbatim
    const mf2Markdown = [
      "# 续费与成本台账",
      "",
      "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| SaaS与保号 | Row A | Keep Test A | 月付 | $10 | 2027-01-01 | 自动扣款 | P2 | A |",
      "| SaaS与保号 | Row B | Keep Test B | 月付 | $20 | 2027-02-01 | 自动扣款 | P2 | B |",
      "| 损坏分类 | Malformed C | 末尾坏行 |",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(kbDir, "续费与成本台账.md"), mf2Markdown, "utf8");
    const beforeDelete = renewals.list();
    const rowA = beforeDelete.items.find((i) => i.name === "Row A");
    expect(rowA).toBeDefined();
    const afterDelete = renewals.delete(rowA!.id);
    expect(afterDelete.items.map((i: { name: string }) => i.name)).toEqual(["Row B"]);
    expect(afterDelete.parseAnomalies).toHaveLength(1);
    const mf2AfterMd = fs.readFileSync(path.join(kbDir, "续费与成本台账.md"), "utf8");
    expect(mf2AfterMd).not.toContain("Row A");
    expect(mf2AfterMd).toContain("Row B");
    expect(mf2AfterMd).toContain("| 损坏分类 | Malformed C | 末尾坏行 |");
  });

  it("RC-01: gateway usage routes isolate corrupted renewal store failures and surface renewalsWarning", async () => {
    const dir = makeTempDir("syn-usage-iso-");
    const db = new IndexDb(dir);
    try {
      const machine = {
        machineId: "test-wsl",
        displayName: "Test WSL",
        hostname: "test",
        osKind: "wsl" as const,
      };
      const usage = new UsageService({
        dataDir: dir,
        machine,
        logRoots: { lenny: [], claude: [], codex: [], agy: [] },
      });
      const fakeCtx = {
        db,
        dir,
        machine,
        usage,
        usageRange: (await import("../../shared/protocol")).UsageRange,
        control: { routeMetadataPaths: { config: path.join(dir, "config") } },
        renewals: {
          list: () => {
            throw Object.assign(new Error("台账含 secret 泄露或格式崩坏"), { status: 400 });
          },
        } as unknown as RenewalStore,
        readModelIndex: new ReadModelIndex(),
      } as unknown as KernelContext;

      const ledger = (await handleGateway(fakeCtx, {
        section: "usage",
        id: "ledger",
        action: "",
        sub: "",
        rest: [],
        url: new URL("http://localhost/api/usage/ledger?range=7d"),
        method: "GET",
        data: {},
        headers: {},
      } as unknown as DomainRequest)) as { ledger: { recentTurns: unknown[] }; renewalsWarning?: string };
      expect(ledger.ledger.recentTurns).toEqual([]);
      expect(ledger.renewalsWarning).toContain("台账");

      const summary = (await handleGateway(fakeCtx, {
        section: "usage",
        id: "",
        action: "",
        sub: "",
        rest: [],
        url: new URL("http://localhost/api/usage?range=7d"),
        method: "GET",
        data: {},
        headers: {},
      } as unknown as DomainRequest)) as { overview: unknown; renewalsWarning?: string };
      expect(summary.overview).toBeDefined();
      expect(summary.renewalsWarning).toContain("台账");
    } finally {
      db.sql.close();
    }
  });

  it("RC-05: claudeStatus short-circuits in 0ms without spawning CLI when claudeOfficialStopped is true or ledger marks 已停订", async () => {
    const dir = makeTempDir("syn-claude-stop-");
    const db = new IndexDb(dir);
    try {
      const bus = new EventBus(() => {});
      const settings = new SettingsManager(dir);
      const commands = new ModuleRegistry();
      const machine = {
        machineId: "test-wsl",
        displayName: "Test WSL",
        hostname: "test",
        osKind: "wsl" as const,
      };
      const fakeBin = path.join(dir, "claude-fake");
      fs.writeFileSync(fakeBin, "#!/bin/sh\nsleep 2\n", { mode: 0o755 });
      const catalog = entries(dir, [
        {
          id: "claude",
          label: "Claude Team",
          command: fakeBin,
          installed: true,
          transport: "claude-cli",
          models: [],
          capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true },
        },
      ]);

      settings.update({ claudeOfficialStopped: true });
      const gw = createGatewayDomain({
        db,
        dir,
        machine,
        bus,
        settings,
        commands,
        options: {
          entries: Array.from(catalog.values()),
          gatewayService: {
            getQuotas: async () => ({ sources: [], updatedAt: new Date().toISOString() }) as never,
            getRouting: async () => ({ revision: "1", mcpConnections: [] }) as never,
            setRoutingStrategy: async () => ({}) as never,
            setAccountOrder: async () => ({}) as never,
            updateModels: async () => ({}) as never,
          },
        },
        getCatalog: () => catalog,
        setCatalog: () => {},
        entry: (id) => catalog.get(id)!,
        descriptors: () => [],
        getEngine: () => ({}) as AcpEngine,
        getTerminals: () => ({}) as TerminalManager,
        getDeleting: () => new Set(),
        getJobs: () => ({ registerPeriodic: () => {} }) as unknown as JobQueue,
        getRenewals: () => undefined,
        getMemoryOptional: () => null,
        getUsageSummary: async () => ({}) as never,
        usageRange: {} as never,
        notify: () => {},
        isClosing: () => false,
      });

      const t0 = performance.now();
      const status = await gw.claudeStatus();
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(20);
      expect(status.loggedIn).toBe(false);
      expect(status.subscriptionType).toBe("已停订");
      expect(status.installed).toBe(true);
    } finally {
      db.sql.close();
    }
  });

  it("RC-01 HTTP E2E: /api/usage and /api/usage/ledger return HTTP 200 even with malformed renewal markdown rows", async () => {
    const dir = makeTempDir("syn-usage-http-");
    const kbDir = makeTempDir("syn-usage-kb-");
    fs.writeFileSync(
      path.join(kbDir, "续费与成本台账.md"),
      [
        "# 续费与成本台账",
        "",
        "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| AI订阅额度 | Claude 官方订阅 | 主力 | 月度 | $200 | 已停订 | 自动扣款 | P0 | 已退订 |",
        "| 坏行 | 只有三列 |",
        "",
      ].join("\n"),
      "utf8",
    );

    const kernel = await startKernel({
      dataDir: dir,
      kbDir,
      port: 0,
      authToken: "test-usage-token",
      entries: [],
      disableAutoMagpie: true,
      opsDeps: { disableDailyFleetScan: true },
    });
    try {
      const headers = { authorization: "Bearer test-usage-token" };
      const usageRes = await fetch(`${kernel.baseUrl}/api/usage?range=7d`, { headers });
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as { range: string; ledger: unknown };
      expect(usageJson.range).toBe("7d");
      expect(usageJson.ledger).toBeDefined();

      const ledgerRes = await fetch(`${kernel.baseUrl}/api/usage/ledger?range=7d`, { headers });
      expect(ledgerRes.status).toBe(200);

      const renewalsRes = await fetch(`${kernel.baseUrl}/api/renewals`, { headers });
      expect(renewalsRes.status).toBe(200);
      const renewalsJson = (await renewalsRes.json()) as {
        items: Array<{ name: string; cycle: string; nextDueDate: string }>;
        parseAnomalies?: Array<{ line: number }>;
      };
      expect(renewalsJson.items).toHaveLength(1);
      expect(renewalsJson.items[0]).toMatchObject({
        name: "Claude 官方订阅",
        cycle: "月付",
        nextDueDate: "已停订",
      });
      expect(renewalsJson.parseAnomalies).toHaveLength(1);
    } finally {
      await kernel.dispose();
    }
  });
});
