import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { detectSelector, finishSelector, prepareSelector } from "../scripts/patch-account-strategy.mjs";
import { AccountVault } from "../src/account-gateway/accountVault";
import { startGateway } from "../src/account-gateway/server";
import {
  clearLockedIfMatches,
  isAccountLocked,
  lockedAccount,
  readSelector,
  updateSelector,
} from "../src/infra/gateway/selector";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { buildCrossSubscriptionGuidance } from "../src/renderer/store/crossSubscriptionGuidance";
import type { QuotaSource } from "../src/shared/protocol";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("v026 Stage 5b: Account Lock, Cross-Sub Guidance, Zero Cut Features", () => {
  test("5b-3 (MF-2): patched account_strategy.py restricts AGY/Codex new-session ordered() to selector.locked under ALL strategies", () => {
    const dir = makeTempDir("v026-5b3-strategy-");
    const strategyFile = path.join(dir, "account_strategy.py");
    const backupDir = path.join(dir, "backups");
    fs.copyFileSync(path.resolve("tests/fixtures/v025/account_strategy_7a58.py"), strategyFile);

    const prepared = prepareSelector(strategyFile, backupDir);
    finishSelector(strategyFile, backupDir, prepared, false);
    expect(detectSelector(strategyFile).state).toBe("matched");

    const overridesPath = path.join(dir, "selector-overrides.json");
    fs.writeFileSync(
      overridesPath,
      JSON.stringify({
        order: { codex: ["codex-b@example.com", "codex-a@example.com"], antigravity: ["agy-b@example.com", "agy-a@example.com"] },
        excluded: {},
        strategy: { codex: "usage", antigravity: "usage" },
        locked: { codex: "codex-a@example.com", antigravity: "agy-a@example.com" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const py = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(dir)})`,
      "import account_strategy as s",
      "r_codex, o_codex = s.provider_setting('.', 'codex')",
      "picked_codex = s.ordered(['codex-b@example.com', 'codex-a@example.com'], o_codex, str, lambda x: x == 'codex-b@example.com')",
      "r_agy, o_agy = s.provider_setting('.', 'antigravity')",
      "picked_agy = s.ordered(['agy-b@example.com', 'agy-a@example.com'], o_agy, str, lambda x: x == 'agy-b@example.com')",
      "print(json.dumps({'r_codex': r_codex, 'picked_codex': picked_codex, 'r_agy': r_agy, 'picked_agy': picked_agy}))",
    ].join("\n");
    const out = JSON.parse(
      execFileSync("python3", ["-Bc", py], {
        env: { ...process.env, SYN_SELECTOR_OVERRIDES: overridesPath, SYN_GATEWAY_BACKEND: "own" },
        encoding: "utf8",
      }),
    );
    expect(out.r_codex).toBe("usage");
    expect(out.picked_codex).toEqual(["codex-a@example.com"]);
    expect(out.r_agy).toBe("usage");
    expect(out.picked_agy).toEqual(["agy-a@example.com"]);
  });

  test("5b-3: manual account lock persists across restarts, restricts routing to locked account (0 failover), blocks Claude Team, clears on disable, and stops LennyAutoResume", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dataDir = makeTempDir("v026-5b3-lock-");
    const stateDir = path.join(dataDir, "account-gateway");

    // Direct selector helper checks
    updateSelector(dataDir, (s) => {
      s.locked = { devin: "devin-a@example.com" };
    });
    const reloaded = readSelector(dataDir);
    expect(lockedAccount(reloaded, "devin")).toBe("devin-a@example.com");
    expect(isAccountLocked(reloaded, "devin", "DEVIN-A@EXAMPLE.COM")).toBe(true);
    expect(isAccountLocked(reloaded, "devin", "devin-b@example.com")).toBe(false);
    updateSelector(dataDir, (s) => {
      clearLockedIfMatches(s, "devin", "devin-a@example.com");
    });
    expect(lockedAccount(readSelector(dataDir), "devin")).toBeUndefined();

    // Seed two Devin accounts + one AGY account in AccountVault
    const vault = new AccountVault({ stateDir, dataDir });
    vault.upsert(
      { provider: "devin", accountId: "devin-a@example.com" },
      { access: "devin-a-access", expires: Date.now() + 3_600_000 },
    );
    vault.upsert(
      { provider: "devin", accountId: "devin-b@example.com" },
      { access: "devin-b-access", expires: Date.now() + 3_600_000 },
    );
    vault.upsert(
      { provider: "antigravity", accountId: "agy-a@example.com" },
      { access: "agy-a-access", refresh: "agy-a-refresh", expires: Date.now() + 3_600_000 },
    );
    vault.close();

    const gw1 = await startGateway({
      dataDir,
      stateDir,
      configHome: dataDir,
      lennyHome: dataDir,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      onLog() {},
    });
    const gw1Url = `http://127.0.0.1:${gw1.port}`;
    try {
      const backend = new OwnGatewayBackend(gw1Url, `http://127.0.0.1:${gw1.mcpPort}`, false, dataDir);

      // Lock devin-a via OwnGatewayBackend
      const lockRes = await backend.accountAction("lock", {
        agent: "devin",
        email: "devin-a@example.com",
        locked: true,
      });
      expect(lockRes).toMatchObject({ ok: true });

      const listed = await backend.listAccounts();
      const devinA = listed.accounts.find((a) => a.agent === "devin" && a.email === "devin-a@example.com");
      const devinB = listed.accounts.find((a) => a.agent === "devin" && a.email === "devin-b@example.com");
      expect(devinA?.locked).toBe(true);
      expect(devinB?.locked).toBe(false);

      // AGY lock must warn explicitly about 0-failover for in-flight sessions
      const agyLockRes = await backend.accountAction("lock", {
        agent: "antigravity",
        email: "agy-a@example.com",
        locked: true,
      });
      expect(agyLockRes).toMatchObject({ ok: true });
      expect((agyLockRes as { warning?: string }).warning).toContain("绝不中途切换");

      // MF-3: Non-native PATCH with mismatched expected.locked must reject 409 BEFORE mutating vault alias
      const stalePatch = await fetch(`${gw1Url}/api/accounts/devin/devin-b%40example.com`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ alias: "ShouldNotWrite", locked: true, expected: { locked: "wrong@example.com" } }),
      });
      expect(stalePatch.status).toBe(409);
      const afterStale = await backend.listAccounts();
      expect(afterStale.accounts.find((a) => a.agent === "devin" && a.email === "devin-b@example.com")?.alias).toBeNull();

      // MF-3: Switching lock from devin-a -> devin-b captures undo that restores devin-a (not unlocked!)
      let capturedUndo: { op?: string; input?: unknown; expected?: { value: unknown } } | undefined;
      await backend.accountAction(
        "lock",
        { agent: "devin", email: "devin-b@example.com", locked: true },
        undefined,
        { capture: (spec) => { if (spec.kind === "custom") capturedUndo = spec as typeof capturedUndo; } },
      );
      expect(capturedUndo?.input).toEqual({ agent: "devin", email: "devin-a@example.com", locked: true });
      expect(capturedUndo?.expected?.value).toBe("devin-b@example.com");
      // Replay undo -> restores devin-a as locked!
      await backend.accountAction("lock", capturedUndo!.input, undefined, { expected: capturedUndo!.expected });
      const afterUndo = await backend.listAccounts();
      expect(afterUndo.accounts.find((a) => a.agent === "devin" && a.email === "devin-a@example.com")?.locked).toBe(true);
      expect(afterUndo.accounts.find((a) => a.agent === "devin" && a.email === "devin-b@example.com")?.locked).toBe(false);

      // Claude Team lock must be rejected by redline gate
      await expect(
        backend.accountAction("lock", { agent: "claude-team", email: "team@example.com", locked: true }),
      ).rejects.toThrow();

      // Raw HTTP Claude Team PATCH lock returns 403
      const claudeHttp = await fetch(`${gw1Url}/api/accounts/claude-team/team%40example.com`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locked: true }),
      });
      expect(claudeHttp.status).toBe(403);
    } finally {
      await gw1.close();
    }

    // Restart gateway: lock state MUST persist across restarts
    const gw2 = await startGateway({
      dataDir,
      stateDir,
      configHome: dataDir,
      lennyHome: dataDir,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      onLog() {},
    });
    const gw2Url = `http://127.0.0.1:${gw2.port}`;
    try {
      const backend2 = new OwnGatewayBackend(gw2Url, `http://127.0.0.1:${gw2.mcpPort}`, false, dataDir);
      const afterRestart = await backend2.listAccounts();
      expect(afterRestart.accounts.find((a) => a.agent === "devin" && a.email === "devin-a@example.com")?.locked).toBe(
        true,
      );
      expect(
        afterRestart.accounts.find((a) => a.agent === "antigravity" && a.email === "agy-a@example.com")?.locked,
      ).toBe(true);

      // LennyAutoResume MUST NOT auto-switch when devin is locked!
      const selectCalls: string[] = [];
      const resumeCalls: string[] = [];
      const stopMessages: string[] = [];
      const autoResume = new LennyAutoResume(dataDir, {
        settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true }),
        accounts: async () => [
          {
            id: "devin-a@example.com",
            label: "devin-a@example.com",
            state: "exhausted",
            available: false,
            stale: false,
            windows: [],
          },
          {
            id: "devin-b@example.com",
            label: "devin-b@example.com",
            state: "ready",
            available: true,
            stale: false,
            windows: [],
          },
        ],
        select: async (_src, acct) => {
          selectCalls.push(acct);
        },
        resume: (_plan, acct) => {
          if (acct) resumeCalls.push(acct);
        },
        notify: (_id, msg) => {
          stopMessages.push(msg);
        },
        valid: () => true,
      });
      await autoResume.exhausted({
        entryId: "lenny",
        threadId: "t-locked-1",
        provider: "devin",
        account: "devin-a@example.com",
        retryCount: 0,
      });
      expect(selectCalls).toEqual([]);
      expect(resumeCalls).toEqual([]);
      expect(stopMessages.some((m) => m.includes("已手动锁定账号") && m.includes("devin-a@example.com"))).toBe(true);

      // Disabling a locked account automatically clears the lock, and re-locking while poolRemoved fails with 409
      await backend2.accountAction("pool", {
        agent: "devin",
        email: "devin-a@example.com",
        poolRemoved: true,
      });
      const afterDisable = await backend2.listAccounts();
      expect(afterDisable.accounts.find((a) => a.agent === "devin" && a.email === "devin-a@example.com")?.locked).toBe(
        false,
      );
      await expect(
        backend2.accountAction("lock", {
          agent: "devin",
          email: "devin-a@example.com",
          locked: true,
        }),
      ).rejects.toThrow(/放回号池|不可用|409/);
    } finally {
      await gw2.close();
    }
  });

  test("5b-3: buildCrossSubscriptionGuidance recommends healthy alternatives when primary Gemini/AGY is exhausted or locked-low, and NEVER recommends Claude Team", () => {
    const mkSource = (
      id: string,
      name: string,
      kind: QuotaSource["kind"],
      health: QuotaSource["health"],
      pct: number,
      accountId = `${id}@example.com`,
    ): QuotaSource => ({
      id,
      name,
      kind,
      health,
      stale: false,
      bottleneckPct: pct,
      remainingPct: pct,
      pools: [],
      accounts: [
        {
          id: accountId,
          label: accountId,
          state: pct <= 0 ? "exhausted" : "ready",
          available: pct > 0,
          stale: false,
          bottleneckPct: pct,
          windows: [],
        },
      ],
    });

    // Without backend guidance -> returns null (renderer never invents thresholds locally)
    const healthy = buildCrossSubscriptionGuidance([
      mkSource("agy", "Antigravity", "agent", "ok", 72),
      mkSource("codex", "Codex", "agent", "ok", 80),
      mkSource("claude", "Claude Team", "claude", "ok", 95),
    ]);
    expect(healthy).toBeNull();

    // Relays backend guidance for exhausted primary
    const exhausted = buildCrossSubscriptionGuidance(
      [
        mkSource("agy", "Antigravity", "agent", "exhausted", 0, "agy-1@example.com"),
        mkSource("codex", "Codex", "agent", "ok", 82),
        mkSource("factory", "Factory", "lenny", "ok", 65),
        mkSource("claude", "Claude Team", "claude", "ok", 100),
      ],
      [],
      {
        backendGuidance: {
          triggerSourceId: "agy",
          triggerSourceName: "Antigravity",
          severity: "exhausted",
          headline: "Antigravity 额度已耗尽",
          detail: "建议切至健康订阅",
          recommendations: [
            { sourceId: "codex", name: "Codex", remainingPct: 82, healthyAccounts: 1, reason: "余量充足" },
            { sourceId: "factory", name: "Factory", remainingPct: 65, healthyAccounts: 1, reason: "余量充足" },
          ],
        },
      },
    );
    expect(exhausted).not.toBeNull();
    expect(exhausted!.severity).toBe("exhausted");
    expect(exhausted!.recommendations.map((r) => r.sourceId)).toEqual(["codex", "factory"]);
    expect(exhausted!.recommendations.some((r) => r.sourceId.includes("claude"))).toBe(false);

    // Relays per-source backend guidance for locked low account, and blocks stale/error responses
    const lockedLow = buildCrossSubscriptionGuidance(
      [
        mkSource("agy", "Antigravity", "agent", "ok", 60, "agy-1@example.com"),
        {
          ...mkSource("devin", "Devin", "lenny", "partial", 10, "devin-locked@example.com"),
          crossSubscriptionGuidance: {
            triggerSourceId: "devin",
            triggerSourceName: "Devin",
            severity: "low",
            lockedAccountId: "devin-locked@example.com",
            headline: "锁定账号 devin-locked@example.com 额度偏低",
            detail: "可切至 Codex",
            recommendations: [{ sourceId: "codex", name: "Codex", remainingPct: 88, healthyAccounts: 1, reason: "可用" }],
          },
        } as unknown as QuotaSource,
        mkSource("codex", "Codex", "agent", "ok", 88),
        mkSource("claude", "Claude Team", "claude", "ok", 99),
      ],
      [{ agent: "devin", email: "devin-locked@example.com", locked: true, poolRemoved: false }],
    );
    expect(lockedLow).not.toBeNull();
    expect(lockedLow!.lockedAccountId).toBe("devin-locked@example.com");
    expect(lockedLow!.headline).toContain("devin-locked@example.com");
    expect(lockedLow!.recommendations.map((r) => r.sourceId)).toContain("codex");
    expect(lockedLow!.recommendations.some((r) => r.sourceId.includes("claude"))).toBe(false);
    expect(buildCrossSubscriptionGuidance([], [], { cacheStale: true, backendGuidance: exhausted })).toBeNull();
  });

  test("5b-4: zero cut features (互审熔断 / 三档灰度 / VIP 槽) exist anywhere in src/", () => {
    const srcRoot = path.resolve(process.cwd(), "src");
    const forbidden = /互审熔断|三档灰度|VIP\s*槽|vipSlot|threeTierGray/;
    const hits: string[] = [];

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (forbidden.test(text)) {
            hits.push(path.relative(srcRoot, full));
          }
        }
      }
    }

    walk(srcRoot);
    expect(hits).toEqual([]);
  });
});
