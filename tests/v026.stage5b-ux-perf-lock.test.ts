import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { startKernel } from "../src/kernel/server";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { detectSelector, finishSelector, prepareSelector } from "../scripts/patch-account-strategy.mjs";
import {
  FRICTION_SUGGESTION_INTERVAL_MS,
  FrictionAnalyzerService,
} from "../src/kernel/friction/analyzer";
import { sanitizeFrictionNote } from "../src/shared/uxSensorSchema";
import { createUxSensorStore } from "../src/main/uxSensorStore";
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

describe("v026 Stage 5b: Friction Mark + 3-Day Cadence, Account Lock, Cross-Sub Guidance, Zero Cut Features", () => {
  test("5b-1: sanitizeFrictionNote & UxSensorStore redact secrets/paths in friction_mark notes", () => {
    const dir = makeTempDir("v026-5b1-store-");
    const store = createUxSensorStore({ dataDir: dir });
    const raw =
      "点击 /home/alice/secret/project 按钮卡住 Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.1234567890 sk-ant-api03-secretvalue1234567890";
    const cleaned = sanitizeFrictionNote(raw);
    expect(cleaned).not.toBeNull();
    expect(cleaned!).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned!).not.toContain("sk-ant-api03");
    expect(cleaned!).not.toContain("/home/alice");

    const rawShort = "点击 /home/alice/proj 卡住 sk-ant-api03-secretvalue123456";
    const res = store.appendBatch([
      {
        kind: "friction_mark",
        ts_iso: "2026-12-05T08:00:00.000Z",
        view: "chat",
        trigger: "hotkey",
        note: rawShort,
        x: 120,
        y: 340,
        viewport: { w: 1440, h: 900, dpr: 1 },
        role: "button",
        ariaLabel: null,
        testId: "composer-send-btn",
        componentPath: ["chat", "composer"],
      },
    ]);
    expect(res.written).toBe(1);
    const logText = fs.readFileSync(path.join(dir, "logs", "ux-friction.jsonl"), "utf8");
    expect(logText).toContain('"kind":"friction_mark"');
    expect(logText).not.toContain("sk-ant-api03");
    expect(logText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(logText).not.toContain("/home/alice");
  });

  test("5b-1: FrictionAnalyzerService enforces hard 3-day cadence cap (<= 1 per 3 days even under 20-mark 7-day burst) with concrete evidence", () => {
    const dataDir = makeTempDir("v026-5b1-cadence-");
    const day0 = Date.parse("2026-12-01T09:00:00.000Z");
    const DAY = 24 * 60 * 60 * 1000;
    let nowMs = day0;
    const svc = new FrictionAnalyzerService(dataDir, () => new Date(nowMs));

    // Empty signals -> insufficient_evidence
    const empty = svc.analyzeAndSuggest();
    expect(empty.emitted).toBe(false);
    expect(empty.throttled).toBe(false);
    expect(empty.reason).toBe("insufficient_evidence");

    // Simulate 7 consecutive days with 3 friction marks every day (21 marks total)
    const emittedAt: number[] = [];
    const results: ReturnType<FrictionAnalyzerService["analyzeAndSuggest"]>[] = [];
    for (let d = 0; d < 7; d++) {
      nowMs = day0 + d * DAY;
      for (let m = 0; m < 3; m++) {
        svc.recordMark({
          view: "usage",
          trigger: m === 0 ? "hotkey" : "button",
          testId: "account-lock-btn",
          note: `第 ${d + 1} 天第 ${m + 1} 次觉得锁定按钮反馈慢`,
          ts_iso: new Date(nowMs + m * 60_000).toISOString(),
        });
      }
      const res = svc.analyzeAndSuggest({ now: new Date(nowMs + 5 * 60_000) });
      results.push(res);
      if (res.emitted && res.suggestion) {
        emittedAt.push(Date.parse(res.suggestion.createdAt));
        // Concrete evidence verification
        expect(res.suggestion.suggestionId).toMatch(/^fs-\d{8}-f[0-9a-f]{7}$/);
        expect(res.suggestion.evidence.view).toBe("usage");
        expect(res.suggestion.evidence.target).toBe("account-lock-btn");
        expect(res.suggestion.evidence.markCount).toBeGreaterThanOrEqual(1);
        expect(res.suggestion.evidence.totalEvents).toBeGreaterThanOrEqual(1);
        expect(res.suggestion.evidence.sampleNotes.length).toBeGreaterThanOrEqual(1);
      }
    }

    // Days 0, 3, 6 emit (3 suggestions across 7 days); days 1, 2, 4, 5 are throttled
    expect(emittedAt).toHaveLength(3);
    expect(results[0].emitted).toBe(true);
    expect(results[1]).toMatchObject({ emitted: false, throttled: true, reason: "cadence_limit_3d" });
    expect(results[2]).toMatchObject({ emitted: false, throttled: true, reason: "cadence_limit_3d" });
    expect(results[3].emitted).toBe(true);
    expect(results[4]).toMatchObject({ emitted: false, throttled: true, reason: "cadence_limit_3d" });
    expect(results[5]).toMatchObject({ emitted: false, throttled: true, reason: "cadence_limit_3d" });
    expect(results[6].emitted).toBe(true);

    for (let i = 1; i < emittedAt.length; i++) {
      expect(emittedAt[i] - emittedAt[i - 1]).toBeGreaterThanOrEqual(FRICTION_SUGGESTION_INTERVAL_MS);
    }

    const listed = svc.listSuggestions();
    expect(listed.cadenceDays).toBe(3);
    expect(listed.maxPerWindow).toBe(1);
    expect(listed.suggestions).toHaveLength(3);
    expect(listed.nextAllowedAt).toBeTruthy();

    // Corrupt suggestions-state.json quarantines cleanly instead of crashing
    const stateFile = path.join(dataDir, "modules", "ux-friction", "suggestions-state.json");
    fs.writeFileSync(stateFile, "{corrupt json", "utf8");
    const recovered = svc.listSuggestions();
    expect(recovered.suggestions).toEqual([]);
    const quarantined = fs
      .readdirSync(path.join(dataDir, "modules", "ux-friction"))
      .filter((f) => f.includes(".corrupt-"));
    expect(quarantined.length).toBeGreaterThanOrEqual(1);
  });

  test("5b-1: real kernel HTTP E2E for POST /api/friction/marks, POST /api/friction/analyze, GET /api/friction/suggestions", async () => {
    const dataDir = makeTempDir("v026-5b1-http-");
    const prevProbe = process.env.SYN_V2_DISABLE_AUTO_PROBE;
    process.env.SYN_V2_DISABLE_AUTO_PROBE = "1";
    const kernel = await startKernel({
      dataDir,
      port: 0,
      host: "127.0.0.1",
      authToken: "test-token-stage5b",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(async () => {
      if (prevProbe === undefined) delete process.env.SYN_V2_DISABLE_AUTO_PROBE;
      else process.env.SYN_V2_DISABLE_AUTO_PROBE = prevProbe;
      await kernel.dispose();
    });

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "test-token-stage5b" });
    // MF-1: recording a friction mark automatically evaluates under 3-day cadence and delivers to Inbox notifications
    const markRes = await client.recordFrictionMark({
      view: "chat",
      trigger: "hotkey",
      testId: "chat-scroll-pane",
      note: "长对话滚动时工具条遮挡",
    });
    expect(markRes.ok).toBe(true);
    expect(markRes.view).toBe("chat");
    expect(markRes.analyzed?.emitted).toBe(true);
    expect(markRes.analyzed?.throttled).toBe(false);
    expect(markRes.analyzed?.suggestion?.suggestionId).toMatch(/^fs-\d{8}-f[0-9a-f]{7}$/);

    // Verify notification was actually delivered into existing kernel notifications / Inbox (zero new tables!)
    const snap = await client.snapshot();
    const delivered = (snap.notifications ?? []).find(
      (n) => n.dedupKey === `ux-friction:${markRes.analyzed!.suggestion!.suggestionId}`,
    );
    expect(delivered).toBeTruthy();

    // Second immediate mark or analyze MUST be throttled by hard 3-day cadence
    const secondAnalyze = await client.analyzeFriction();
    expect(secondAnalyze.emitted).toBe(false);
    expect(secondAnalyze.throttled).toBe(true);
    expect(secondAnalyze.reason).toBe("cadence_limit_3d");

    const list = await client.listFrictionSuggestions();
    expect(list.suggestions).toHaveLength(1);
    expect(list.suggestions[0].evidence.target).toBe("chat-scroll-pane");
    expect(list.cadenceDays).toBe(3);
  });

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
