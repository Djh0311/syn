import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService, type PassiveGatewayAccount } from "../src/kernel/gateway/gatewayService";
import { reconcileGatewayRenewals } from "../src/kernel/memory/renewalReconcile";
import {
  docPath,
  evaluateRenewal,
  extractGatewayAnchor,
  isPendingGatewayConfirm,
  parseIgnoredGatewayAnchors,
  parseRenewalTable,
  RenewalStore,
  upsertIgnoredGatewayAnchors,
} from "../src/kernel/memory/renewals";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { getRenewalSources } from "../src/kernel/ops/renewalSources";
import { extractDescription, ToolboxManager } from "../src/kernel/toolbox";
import { matchRenewalSource, resolveRenewalCardPrimaryDisplay } from "../src/renderer/features/capabilities/RenewalParts";
import { GatewayQuotasResponse, type CreateRenewalRequest } from "../src/shared/protocol";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRenewalStore() {
  const dir = makeTmp("b4-renewals-");
  const kb = path.join(dir, "kb");
  const store = new MarkdownStore(dir, kb);
  const renewals = new RenewalStore(store);
  return { dir, kb, store, renewals };
}

const machine = { machineId: "m-test", displayName: "Test", hostname: "test-host", osKind: "linux" as const };
const today = new Date("2026-12-02T10:00:00Z");

describe("v0.2.6 Block 4: gateway renewal reconciliation & anomaly detection", () => {
  it("reconciles AGY/Codex/Cursor/Factory accounts, enforces L1/L2/L3 dedup, and skips free/disabled unless includeFree=true", () => {
    const { renewals, store } = makeRenewalStore();

    // Seed pre-existing rows for L1, L2, L3 tests
    renewals.create({
      category: "AI订阅额度",
      name: "既有 L1 Codex",
      purpose: "账号池",
      cycle: "月付",
      costRaw: "$20",
      nextDueDate: "2026-12-20",
      method: "手动续费",
      risk: "P1",
      notes: "手动登记 [gw:codex/l1@example.com]",
    });
    renewals.create({
      category: "AI订阅额度",
      name: "Cursor · 团队主号",
      purpose: "IDE",
      cycle: "月付",
      costRaw: "$40",
      nextDueDate: "2026-12-25",
      method: "自动扣款",
      risk: "P0",
      notes: "已记录主号 cur_l2@example.com",
    });
    renewals.create({
      category: "AI订阅额度",
      name: "Devin Max 月度订阅",
      purpose: "AI 研发代理",
      cycle: "月付",
      costRaw: "$200",
      nextDueDate: "2026-12-21",
      method: "自动扣款",
      risk: "P0",
      notes: "单账号总括行",
    });

    const accounts: PassiveGatewayAccount[] = [
      // AGY two accounts -> creates both
      { provider: "agy", accountId: "agy1@example.com", alias: "主力号", planLabel: "AI Ultra", planTier: "ultra", state: "ready" },
      { provider: "antigravity", accountId: "agy2@example.com", planLabel: "AI Pro", planTier: "pro", state: "ready" },
      // Codex: 2 active accounts -> L1 matches l1@example.com, new2@example.com creates (L3 skipped because 2 active)
      { provider: "codex", accountId: "l1@example.com", planLabel: "Pro 200", planTier: "pro", state: "ready" },
      { provider: "codex", accountId: "new2@example.com", planLabel: "Plus", planTier: "plus", state: "ready" },
      // Cursor: L2 matches cur_l2@example.com via notes containment
      { provider: "cursor", accountId: "cur_l2@example.com", alias: "团队主号", planLabel: "Pro", planTier: "pro", state: "ready" },
      // Factory: new account
      { provider: "factory", accountId: "fac-team", planLabel: "Pro", planTier: "pro", state: "ready" },
      // Devin: 1 active account -> L3 matches "Devin Max 月度订阅"
      { provider: "devin", accountId: "devin-only-acct", planLabel: "Max", planTier: "max", state: "ready" },
      // Disabled & free accounts -> skipped by default
      { provider: "cursor", accountId: "disabled@example.com", planTier: "pro", state: "off", poolRemoved: true },
      { provider: "antigravity", accountId: "free@example.com", planLabel: "Starter", planTier: "free", state: "ready" },
    ];

    const res1 = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(res1.reconcile.scannedAccounts).toBe(9);
    expect(res1.reconcile.createdCount).toBe(4);
    expect(res1.reconcile.matchedCount).toBe(3);
    expect(res1.reconcile.skippedDisabled).toBe(1);
    expect(res1.reconcile.skippedFree).toBe(1);
    expect(res1.reconcile.createdNames).toEqual([
      "AGY · 主力号 (agy1@example.com)",
      "AGY (agy2@example.com)",
      "Codex (new2@example.com)",
      "Factory (fac-team)",
    ]);

    const agy1 = res1.items.find((i) => i.gatewayAnchor === "antigravity/agy1@example.com")!;
    expect(agy1).toMatchObject({
      category: "AI订阅额度",
      purpose: "账号网关池 · AI Ultra",
      cycle: "待确认",
      costRaw: "待补",
      nextDueDate: "待补",
      method: "手动续费",
      risk: "P1",
      pendingConfirm: true,
    });
    expect(agy1.notes).toContain("[待确认 · 网关同步]");
    expect(agy1.notes).toContain("套餐：AI Ultra");
    expect(agy1.notes).toContain("[gw:antigravity/agy1@example.com]");

    // Validate 9-column markdown on disk
    const parsed = parseRenewalTable(store.readDoc(docPath).content);
    expect(parsed.rows).toHaveLength(7);

    // Second run with includeFree=true imports the free tier and skips existing
    const res2 = reconcileGatewayRenewals({ store: renewals, accounts, includeFree: true, today });
    expect(res2.reconcile.createdCount).toBe(1);
    expect(res2.reconcile.skippedFree).toBe(0);
    expect(res2.reconcile.matchedCount).toBe(7);
    expect(res2.reconcile.createdNames).toEqual(["AGY (free@example.com)"]);
  });

  it("does not use an explicitly anchored row to cover a different account mentioned in its purpose", () => {
    const { renewals } = makeRenewalStore();
    const existing = renewals.create({
      category: "AI订阅额度", name: "Codex · Fixture account", purpose: "Shares work with second@example.test",
      cycle: "月付", costRaw: "$20", nextDueDate: "2027-01-01", method: "自动扣款", risk: "P1",
      notes: "[gw:codex/first@example.test]",
    }).items[0];
    const accounts: PassiveGatewayAccount[] = [
      { provider: "codex", accountId: "first@example.test", alias: "Fixture account", planTier: "plus" },
      { provider: "codex", accountId: "second@example.test", alias: "Fixture account", planTier: "plus" },
    ];
    const first = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(first.reconcile).toMatchObject({ createdCount: 1, matchedCount: 1 });
    expect(first.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: existing.id, gatewayAnchor: "codex/first@example.test" }),
      expect.objectContaining({ gatewayAnchor: "codex/second@example.test", pendingConfirm: true }),
    ]));
    const retried = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(retried.reconcile).toMatchObject({ createdCount: 0, matchedCount: 2 });
    expect(retried.items).toEqual(first.items);
  });

  it("removes a stopped gateway renewal from the pending confirmation list", () => {
    const { renewals } = makeRenewalStore();
    const accounts: PassiveGatewayAccount[] = [{ provider: "codex", accountId: "pending@example.test", planTier: "plus" }];
    const initial = reconcileGatewayRenewals({ store: renewals, accounts, today });
    const [pending] = initial.pendingConfirmItems ?? [];
    expect(pending).toMatchObject({ gatewayAnchor: "codex/pending@example.test", pendingConfirm: true });
    const stopped = renewals.update(pending.id, { nextDueDate: "已停订" });
    expect(stopped.items).toMatchObject([{ id: pending.id, nextDueDate: "已停订", alertLevel: "none", pendingConfirm: false }]);
    expect(stopped.pendingConfirmItems).toEqual([]);
    expect(stopped.summary.pendingConfirmCount).toBe(0);
    const syncedAgain = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(syncedAgain.reconcile).toMatchObject({ createdCount: 0, matchedCount: 1 });
    expect(syncedAgain.pendingConfirmItems).toEqual([]);
  });

  it("retains the provider summary fallback without matching a retired short account ID to an active one", () => {
    const accounts: PassiveGatewayAccount[] = [{ provider: "codex", accountId: "xyz", planTier: "plus" }];
    const row: CreateRenewalRequest = {
      category: "AI订阅额度", name: "Codex Plus 月度订阅", purpose: "Shared coding",
      cycle: "月付", costRaw: "$20", nextDueDate: "2027-01-01", method: "自动扣款", risk: "P1", notes: "",
    };
    const summary = makeRenewalStore().renewals;
    summary.create(row);
    const withSummary = reconcileGatewayRenewals({ store: summary, accounts, today });
    expect(withSummary.reconcile).toMatchObject({ createdCount: 0, matchedCount: 1 });

    const accountsLedger = makeRenewalStore().renewals;
    const [retired] = accountsLedger.create({ ...row, name: "Codex (abc)" }).items;
    const withRetired = reconcileGatewayRenewals({ store: accountsLedger, accounts, today });
    expect(withRetired.reconcile).toMatchObject({ createdCount: 1, matchedCount: 0, createdNames: ["Codex (xyz)"] });
    expect(withRetired.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: retired.id, name: "Codex (abc)" }),
      expect.objectContaining({ gatewayAnchor: "codex/xyz", pendingConfirm: true }),
    ]));
  });

  it("retains a canonical gateway exclusion after deleting a renewal anchored in its purpose", () => {
    const { renewals } = makeRenewalStore();
    const [record] = renewals.create({
      category: "AI订阅额度", name: "Fixture subscription", purpose: "Coding [gw:agy/fixture@example.test]",
      cycle: "月付", costRaw: "$20", nextDueDate: "2027-01-01", method: "自动扣款", risk: "P1", notes: "",
    }).items;
    const accounts: PassiveGatewayAccount[] = [{ provider: "antigravity", accountId: "fixture@example.test", planTier: "pro" }];
    const initial = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(initial.reconcile).toMatchObject({ createdCount: 0, matchedCount: 1 });
    expect(initial.items).toMatchObject([{ id: record.id }]);
    renewals.delete(record.id);
    expect.soft(renewals.getIgnoredGatewayAnchors()).toEqual(new Set(["antigravity/fixture@example.test"]));
    const retried = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(retried.reconcile).toMatchObject({ createdCount: 0, matchedCount: 0, skippedIgnored: 1 });
    expect(retried.items).toEqual([]);
  });

  it("blocks Claude redline & deprecated sources, ignores 5h/7d rate-limit windows, and preserves monthly reset only in notes", async () => {
    const dir = makeTmp("b4-gw-passive-");
    const magpieConfig = path.join(dir, "magpie");
    fs.mkdirSync(path.join(magpieConfig, "plugins/lenny-subscriptions/state"), { recursive: true });

    const execSpy = vi.fn(async () => ({ stdout: "[]" }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("127.0.0.1:3425")) throw new Error("FORBIDDEN 3425 PROBE");
      if (url.endsWith("/api/accounts")) {
        return Response.json({
          accounts: [
            { provider: "claude", accountId: "team@anthropic.com", storage: "vault", renewalOwner: "claude-cli" },
            { provider: "antigravity", accountId: "agy@example.com", alias: "主力", storage: "vault", renewalOwner: "syn-gateway", on: true },
            { provider: "cursor", accountId: "cur@example.com", storage: "vault", renewalOwner: "syn-gateway", on: true },
            { provider: "grok", accountId: "legacy-grok", storage: "magpie", renewalOwner: "magpie", on: true },
          ],
        });
      }
      if (url.endsWith("/api/quotas")) {
        return Response.json({
          at: "2026-12-02T00:00:00Z",
          machine,
          sources: [
            {
              id: "agy",
              name: "AGY",
              kind: "agent",
              health: "ok",
              remainingPct: 80,
              pools: [],
              accounts: [
                {
                  id: "agy@example.com",
                  label: "agy@example.com",
                  plan: "g1-ultra-tier",
                  available: true,
                  state: "ready",
                  windows: [
                    { id: "Gemini · 5 hours", label: "Gemini · 5 小时", remainingPct: 90, resetsAt: "2026-12-02T15:00:00Z" },
                    { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", remainingPct: 75, resetsAt: "2026-12-08T00:00:00Z" },
                  ],
                },
              ],
            },
            {
              id: "cursor",
              name: "Cursor",
              kind: "lenny",
              health: "ok",
              remainingPct: 60,
              pools: [],
              accounts: [
                {
                  id: "cur@example.com",
                  label: "cur@example.com",
                  plan: "Pro",
                  available: true,
                  state: "ready",
                  windows: [
                    { id: "30 days", label: "30 天", remainingPct: 60, resetsAt: "2026-12-28T12:00:00Z" },
                  ],
                },
              ],
            },
          ],
        });
      }
      throw new Error("unexpected url: " + url);
    });
    vi.stubGlobal("fetch", fetchMock);

    const gwOwn = new GatewayService({
      dataDir: dir,
      magpieConfigDir: magpieConfig,
      backend: "own",
      machine,
      execFileImpl: execSpy,
    });
    const passiveOwn = await gwOwn.listPassiveAccountsForReconcile();
    expect(execSpy).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("3425"))).toBe(false);
    expect(passiveOwn.some((a) => /claude|anthropic|grok/i.test(a.provider))).toBe(false);

    const agyAcc = passiveOwn.find((a) => a.provider === "antigravity")!;
    expect(agyAcc.monthlyResetHint).toBeUndefined();
    const curAcc = passiveOwn.find((a) => a.provider === "cursor")!;
    expect(curAcc.monthlyResetHint).toBe("2026-12-28");

    // Reconcile into store + directly try passing Claude & deprecated accounts
    const { renewals } = makeRenewalStore();
    const reconciled = reconcileGatewayRenewals({
      store: renewals,
      accounts: [
        ...passiveOwn,
        { provider: "claude", accountId: "claude-team@example.com", planLabel: "Team", planTier: "pro" },
        { provider: "claude-cli", accountId: "official@example.com", planTier: "max" },
        { provider: "anthropic", accountId: "team-seat", planTier: "pro" },
        { provider: "grok", accountId: "grok-user", planTier: "pro" },
        { provider: "chatgpt-web", accountId: "web-user", planTier: "plus" },
      ],
      today,
    });

    expect(reconciled.items.some((i) => /claude|anthropic|grok|chatgpt-web/i.test(i.name + i.notes))).toBe(false);
    const agyRow = reconciled.items.find((i) => i.gatewayAnchor === "antigravity/agy@example.com")!;
    expect(agyRow.nextDueDate).toBe("待补");
    expect(agyRow.notes).not.toContain("2026-12-08");
    expect(agyRow.notes).not.toContain("参考重置日");

    const monthly = renewals.update(agyRow.id, {
      cycle: "月付", costRaw: "USD 20", notes: "[gw:antigravity/agy@example.com]",
    });
    const monthlyAgy = monthly.items.find((item) => item.id === agyRow.id)!;
    expect(monthlyAgy.nextDueDate).toBe("待补");
    const live = await getRenewalSources({
      dataDir: dir, kbDir: path.join(dir, "kb"), now: () => today, g4BinPaths: [], fetch: fetchMock,
      readRenewals: () => monthly,
      getQuotas: async () => GatewayQuotasResponse.parse(await (await fetchMock("https://fixture.example.test/api/quotas")).json()),
    });
    const agySource = matchRenewalSource(monthlyAgy, live.items)!;
    expect(agySource).toMatchObject({ sourceKind: "gateway", resetAt: "2026-12-02T15:00:00Z" });
    expect(agySource.expiresAt).toBeUndefined();
    const reset = resolveRenewalCardPrimaryDisplay(monthlyAgy, agySource, today.getTime()).countdownText;
    expect(reset).toContain("2026-12-02");
    expect.soft(reset).toContain("额度重置");
    expect.soft(reset).not.toContain("今天到期");
    const expiry = resolveRenewalCardPrimaryDisplay(monthlyAgy, {
      ...agySource, expiresAt: "2026-12-02T20:00:00Z",
    }, today.getTime()).countdownText;
    expect(expiry).toBe("2026-12-02 · 今天到期");

    const curRow = reconciled.items.find((i) => i.gatewayAnchor === "cursor/cur@example.com")!;
    expect(curRow.nextDueDate).toBe("待补");
    expect(curRow.notes).toContain("参考重置日 2026-12-28");

    // Offline / magpie fallback mode: strictly reads local cache files without magpie CLI or 3425
    fs.writeFileSync(
      path.join(magpieConfig, "quotas.json"),
      JSON.stringify({
        "codex/offline@example.com": {
          at: "2026-12-02T01:00:00Z",
          quota: {
            user: "offline@example.com",
            plan: "Plus",
            windows: [
              { name: "5 hours", remainingPct: 95, resetsAt: "2026-12-02T06:00:00Z" },
              { name: "Monthly Reset", windowMinutes: 43200, remainingPct: 70, resetsAt: "2026-12-30T00:00:00Z" },
            ],
          },
        },
        "grok/old-grok": {
          at: "2026-12-02T01:00:00Z",
          quota: { user: "old-grok", plan: "Pro", windows: [] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(magpieConfig, "plugin-providers.json"),
      JSON.stringify([
        { id: "claude", accounts: [{ accountId: "team@example.com", on: true, plan: "Claude Team" }] },
      ]),
    );
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const gwOffline = new GatewayService({
      dataDir: dir,
      magpieConfigDir: magpieConfig,
      backend: "own",
      machine,
      execFileImpl: execSpy,
    });
    const passiveOffline = await gwOffline.listPassiveAccountsForReconcile();
    expect(execSpy).not.toHaveBeenCalled();
    expect(passiveOffline).toEqual([
      expect.objectContaining({
        provider: "codex",
        accountId: "offline@example.com",
        planLabel: "Plus",
        planTier: "plus",
        monthlyResetHint: "2026-12-30",
      }),
    ]);
  });

  it("writes <!-- syn-gw-ignored: ... --> tombstone on delete, supports kb-revert undo, and revives only with resyncIgnored=true", () => {
    const { renewals, store } = makeRenewalStore();
    const accounts: PassiveGatewayAccount[] = [
      { provider: "codex", accountId: "keep@example.com", planLabel: "Plus", planTier: "plus" },
      { provider: "cursor", accountId: "drop@example.com", planLabel: "Pro", planTier: "pro" },
    ];

    const first = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(first.reconcile.createdCount).toBe(2);
    const dropItem = first.items.find((i) => i.gatewayAnchor === "cursor/drop@example.com")!;

    // Delete synced row -> writes tombstone in same atomic commit
    const historyBeforeDelete = store.listHistory().length;
    renewals.delete(dropItem.id);
    expect(store.listHistory()).toHaveLength(historyBeforeDelete + 1);
    expect(renewals.getIgnoredGatewayAnchors()).toEqual(new Set(["cursor/drop@example.com"]));
    const mdAfterDelete = store.readDoc(docPath).content;
    expect(mdAfterDelete).toContain("<!-- syn-gw-ignored: cursor/drop@example.com -->");

    // Reconcile again -> ignored anchor stays skipped
    const second = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(second.reconcile.createdCount).toBe(0);
    expect(second.reconcile.matchedCount).toBe(1);
    expect(second.reconcile.skippedIgnored).toBe(1);

    // kb-revert restores BOTH the deleted row AND clears the tombstone
    const deleteChangeId = store.listHistory()[0].changeId;
    store.revertChange(deleteChangeId);
    expect(renewals.getIgnoredGatewayAnchors().size).toBe(0);
    expect(renewals.list(today).items.some((i) => i.gatewayAnchor === "cursor/drop@example.com")).toBe(true);

    // Delete again, then test resyncIgnored: true
    renewals.delete(renewals.list(today).items.find((i) => i.gatewayAnchor === "cursor/drop@example.com")!.id);
    expect(renewals.getIgnoredGatewayAnchors()).toEqual(new Set(["cursor/drop@example.com"]));

    const third = reconcileGatewayRenewals({ store: renewals, accounts, resyncIgnored: true, today });
    expect(third.reconcile.createdCount).toBe(1);
    expect(third.reconcile.skippedIgnored).toBe(0);
    expect(third.reconcile.createdNames).toEqual(["Cursor (drop@example.com)"]);
    expect(renewals.getIgnoredGatewayAnchors().size).toBe(0);
    expect(store.readDoc(docPath).content).not.toContain("syn-gw-ignored");

    // Helper sanity checks
    expect(extractGatewayAnchor("note [GW:Codex/User@Example.COM]")).toBe("codex/user@example.com");
    expect(isPendingGatewayConfirm({ costRaw: "$20", cycle: "月付", notes: "[待确认 · 网关同步]" })).toBe(true);
    expect(isPendingGatewayConfirm({ costRaw: "待补", cycle: "月付", notes: "[gw:codex/a]" })).toBe(true);
    expect(isPendingGatewayConfirm({ costRaw: "$20", cycle: "月付", notes: "[gw:codex/a]" })).toBe(false);
    const updatedAfter = upsertIgnoredGatewayAnchors(["", "## 附注", ""], new Set(["codex/b", "agy/a"]));
    expect(parseIgnoredGatewayAnchors(updatedAfter)).toEqual(new Set(["agy/a", "codex/b"]));
    expect(upsertIgnoredGatewayAnchors(updatedAfter, new Set())).toEqual(["", "## 附注", ""]);
  });

  it("isolates high-confidence secret-like accountId per-row with warning instead of aborting batch (F-005 allows 16-digit IDs)", () => {
    const { renewals } = makeRenewalStore();
    const secretLike = "sk-" + "A".repeat(32);
    const accounts: PassiveGatewayAccount[] = [
      { provider: "codex", accountId: secretLike, planLabel: "Plus", planTier: "plus" },
      { provider: "cursor", accountId: "safe-user@example.com", planLabel: "Pro", planTier: "pro" },
      { provider: "codex", accountId: "4242424242424242", planLabel: "Plus", planTier: "plus" },
    ];
    const res = reconcileGatewayRenewals({ store: renewals, accounts, today });
    expect(res.reconcile.createdCount).toBe(2);
    expect(res.reconcile.createdNames).toEqual(["Cursor (safe-user@example.com)", "Codex (4242424242424242)"]);
    expect(res.reconcile.warnings).toHaveLength(1);
    expect(res.reconcile.warnings[0]).not.toContain(secretLike);
    expect(res.items.some((i) => i.gatewayAnchor === "cursor/safe-user@example.com")).toBe(true);
  });

  it("detects all 7 anomaly kinds in-memory without mutating Markdown and preserves alertLevel='none' for 永久免费", () => {
    const { renewals, store } = makeRenewalStore();
    const rows: CreateRenewalRequest[] = [
      {
        category: "SaaS与保号",
        name: "免费但填到期日与费用",
        purpose: "测试",
        cycle: "长期",
        costRaw: "$12",
        nextDueDate: "2026-12-30",
        method: "永久免费",
        risk: "P0",
        notes: "免费异常测试",
      },
      {
        category: "SaaS与保号",
        name: "正常免费零元",
        purpose: "测试",
        cycle: "长期",
        costRaw: "$0",
        nextDueDate: "长期",
        method: "永久免费",
        risk: "P2",
        notes: "正常免费",
      },
      {
        category: "AI订阅额度",
        name: "重复   条目",
        purpose: "测试",
        cycle: "按月随便写",
        costRaw: "待补",
        nextDueDate: "2026-11-20",
        method: "手动续费",
        risk: "P1",
        notes: "在用",
      },
      {
        category: "AI订阅额度",
        name: "重复条目2",
        purpose: "测试",
        cycle: "月付",
        costRaw: "大约二十刀",
        nextDueDate: "2026-12-20",
        method: "自动扣款",
        risk: "P1",
        notes: "[gw:codex/dup@example.com]",
      },
      {
        category: "AI订阅额度",
        name: "重复 条目",
        purpose: "测试",
        cycle: "月付",
        costRaw: "$20",
        nextDueDate: "2026-12-20",
        method: "手动续费",
        risk: "P1",
        notes: "[gw:codex/dup@example.com]",
      },
      {
        category: "SaaS与保号",
        name: "Monid 按量",
        purpose: "社媒采集",
        cycle: "按量",
        costRaw: "$0.82",
        nextDueDate: "待补",
        method: "按量余额",
        risk: "P1",
        notes: "正常按量",
      },
    ];
    renewals.syncBatch(rows, [], "写入矛盾测试数据");
    const rawBefore = store.readDoc(docPath).content;
    const historyCountBefore = store.listHistory().length;

    const payload = renewals.list(today);

    // Zero silent Markdown rewrite
    expect(store.readDoc(docPath).content).toBe(rawBefore);
    expect(store.listHistory()).toHaveLength(historyCountBefore);

    const freeBad = payload.items.find((i) => i.name === "免费但填到期日与费用")!;
    expect(freeBad.alertLevel).toBe("none");
    expect(freeBad.alertReason).toBeNull();
    expect(evaluateRenewal(freeBad, today).alertLevel).toBe("none");
    expect(freeBad.anomalies?.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["free_with_due_date", "free_with_positive_cost"]),
    );

    const freeOk = payload.items.find((i) => i.name === "正常免费零元")!;
    expect(freeOk.anomalies).toEqual([]);

    const badPaid = payload.items.find((i) => i.name === "重复   条目" && i.costRaw === "待补")!;
    expect(badPaid.anomalies?.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["duplicate_entry", "missing_cost", "invalid_cycle", "expired_marked_normal"]),
    );
    expect(badPaid.anomalies?.find((a) => a.kind === "expired_marked_normal")?.severity).toBe("critical");

    const unparseable = payload.items.find((i) => i.name === "重复条目2")!;
    expect(unparseable.anomalies?.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["unparseable_cost", "duplicate_entry"]),
    );

    // 按量余额 nextDueDate === "待补" is normal and has 0 anomalies
    const payg = payload.items.find((i) => i.name === "Monid 按量")!;
    expect(payg.lowBalance).toBe(true);
    expect(payg.anomalies).toEqual([]);

    expect(payload.summary.anomalyCount).toBe(4);
    expect(payload.summary.lowBalanceCount).toBe(1);
    expect(payload.summary.pendingConfirmCount).toBe(0);
    expect(payload.anomalies).toHaveLength(4);
  });

  it("extracts Python docstrings and skips coding/linter/separator comments in toolbox discovery (UX-33)", async () => {
    expect(
      extractDescription(
        [
          "#!/usr/bin/env python3",
          "# -*- coding: utf-8 -*-",
          "# ====================",
          "# type: ignore",
          '"""',
          "汇总知识库今日变动并生成简报。支持增量模式。",
          "",
          "详细用法见 README。",
          '"""',
          "print('ok')",
        ].join("\n"),
        ".py",
      ),
    ).toBe("汇总知识库今日变动并生成简报。");

    expect(
      extractDescription(
        [
          "#!/bin/sh",
          "# shellcheck disable=SC2086",
          "# --- === ---",
          "# 清理过期临时构建缓存",
          "echo done",
        ].join("\n"),
        ".sh",
      ),
    ).toBe("清理过期临时构建缓存");

    expect(
      extractDescription(
        [
          "// eslint-disable-next-line",
          "// prettier-ignore",
          "// ************* ",
          "// 导出每日统计报表",
          "console.log(1);",
        ].join("\n"),
        ".mjs",
      ),
    ).toBe("导出每日统计报表");

    const dir = makeTmp("b4-toolbox-");
    const scanDir = path.join(dir, "bin");
    fs.mkdirSync(scanDir, { recursive: true });
    fs.writeFileSync(
      path.join(scanDir, "daily-brief.py"),
      "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n'''\n自动巡检本地服务健康度。含超时重试。\n'''\nprint('ok')\n",
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(scanDir, "clean-cache.sh"),
      "#!/bin/sh\n# shellcheck shell=sh\n### === ---\n# 清理构建缓存目录\necho ok\n",
      { mode: 0o755 },
    );

    const db = new IndexDb(dir);
    const manager = new ToolboxManager(db, new EventBus(vi.fn()), dir, new ModuleRegistry());
    try {
      const items = manager.discover({ scanDirs: [scanDir] });
      expect(items.find((i) => i.name === "daily-brief.py")?.purpose).toBe("自动巡检本地服务健康度。");
      expect(items.find((i) => i.name === "clean-cache.sh")?.purpose).toBe("清理构建缓存目录");
    } finally {
      await manager.dispose();
      db.sql.close();
    }
  });

  it("redline static guard: renewalOwnership.ts remains zero-diff and db.ts keeps schema v1 / 8 tables (D11 only)", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const diffOwnership = execFileSync("git", ["diff", "0da3290", "--", "src/shared/renewalOwnership.ts"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(diffOwnership).toBe("");
    const dbSrc = fs.readFileSync(path.join(repoRoot, "src/kernel/db.ts"), "utf8");
    const dbDiff = execFileSync("git", ["diff", "4dcb800", "--", "src/kernel/db.ts"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(dbSrc).toContain("export const CURRENT_DB_SCHEMA_VERSION = 1;");
    expect(dbSrc.match(/CREATE TABLE IF NOT EXISTS /g)).toHaveLength(8);
    // [旧预期：禁止任何 CREATE|ALTER|DROP TABLE 行 → 新预期：仅豁免幂等增量 ALTER TABLE ... ADD COLUMN，继续严格拦截 CREATE/DROP TABLE 及 DROP/RENAME COLUMN 等破坏性 DDL → 依据：W1-A/W1-D 增量列迁移 & Astra R1 复核收紧]
    const disallowedDdl = dbDiff
      .split("\n")
      .filter((l) => /^[+-]/.test(l) && !/^[+-]{3}/.test(l))
      .filter((l) => {
        if (/(?:CREATE|DROP)\s+TABLE/i.test(l)) return true;
        if (/ALTER\s+TABLE/i.test(l)) return !/ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b/i.test(l);
        return false;
      });
    expect(disallowedDdl).toEqual([]);
    expect(dbSrc).toContain("normalizeLegacyCompositeModelIds");
  });
});
