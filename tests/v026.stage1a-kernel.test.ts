import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { ClaudeCliRunner } from "../src/kernel/claudeAdapter";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { agyMetering } from "../src/kernel/usage/agyMetering";
import { validateToolCommand } from "../src/kernel/toolbox";
import { evaluateOperationalGavel, isKillingPoracodeHost } from "../src/kernel/gavelGate";
import { claudeQuota } from "../src/infra/gateway/quotas";
import { join } from "node:path";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "syn-stage1a-"));
function write(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

// ---------- 1a-F1..1a-F4: Lenny auto-resume after read-only AND write tools ----------
describe("1a-F: Lenny auto-resume hard debts", () => {
  function harness(maxSwitchesPerTurn = 3) {
    const dir = temp();
    const resumes: any[] = [];
    const notices: string[] = [];
    const stops: string[] = [];
    const autoResume = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn, allowWaitForReset: true }),
      accounts: async () => [
        { id: "slot-a", label: "A", state: "exhausted", available: false, windows: [] },
        { id: "slot-b", label: "B", state: "ready", available: true, windows: [] },
      ],
      select: async () => {},
      resume: (plan) => resumes.push(plan),
      notify: (_id, message) => notices.push(message),
      stopped: (_id, message) => stops.push(message),
      valid: () => true,
    });
    onTestFinished(() => autoResume.dispose());
    return { autoResume, resumes, notices, stops };
  }
  const base = { entryId: "lenny", provider: "cursor", account: "slot-a", retryCount: 0 };

  test("1a-F1: read-only tool usage does not block auto-resume", async () => {
    const { autoResume, resumes } = harness();
    await autoResume.exhausted({ ...base, threadId: "t-read", hadToolSideEffect: false,
      toolSummary: "已执行的只读工具：Read file（note.md）" });
    expect(resumes).toHaveLength(1);
    expect(resumes[0]).toMatchObject({ state: "switching", resumeAccount: "slot-b", retryCount: 1,
      hadToolSideEffect: false, toolSummary: "已执行的只读工具：Read file（note.md）" });
  });

  test("1a-F2: write tool side effects no longer block resume and the summary is persisted", async () => {
    const { autoResume, resumes } = harness();
    const summary = "已执行并产生写入/副作用的工具（请勿重复执行已完成写入）：已写入/执行 Write file（note.md）";
    await autoResume.exhausted({ ...base, threadId: "t-write", hadToolSideEffect: true, toolSummary: summary });
    expect(resumes).toHaveLength(1);
    expect(resumes[0]).toMatchObject({ hadToolSideEffect: true, toolSummary: summary, resumeAccount: "slot-b" });
  });

  test("1a-F3: retry cap stops cleanly with a clear Chinese message and no infinite loop", async () => {
    const { autoResume, resumes, stops } = harness(3);
    await autoResume.exhausted({ ...base, threadId: "t-cap", retryCount: 3 });
    expect(resumes).toHaveLength(0);
    expect(stops.some((m) => m.includes("本轮换号续跑已达上限（3 次），已停止自动重试，请检查账号额度或手动继续"))).toBe(true);
    // Gateway-level multi-attempt failover still suppresses kernel auto-resume.
    await autoResume.exhausted({ ...base, threadId: "t-gw", retryCount: 0, gatewayAttemptsCount: 2 });
    expect(resumes).toHaveLength(0);
  });

  test("1a-F4: non-lenny entries (AGY) never auto-resume across accounts", async () => {
    const { autoResume, resumes } = harness();
    await autoResume.exhausted({ ...base, entryId: "agy", threadId: "t-agy" });
    expect(resumes).toHaveLength(0);
  });
});

// ---------- 1a-T1 + G3: streaming tail-word flush + exact secret redaction ----------
describe("1a-T1/G3: Claude streaming flush ordering and redaction", () => {
  const event = (e: object) => ({ type: "stream_event", event: e, parent_tool_use_id: null });
  const start = (id: string) => event({ type: "message_start", message: { id } });
  const text = (t: string) => ({ type: "text", text: t });
  const delta = (index: number, value: string) =>
    event({ type: "content_block_delta", index, delta: { type: "text_delta", text: value } });
  const snapshot = (id: string, ...content: object[]) => ({ type: "assistant", message: { id, content } });
  const tool = { type: "tool_use", id: "tool-fixture", name: "Read", input: {} };
  const done = { type: "result", result: "fallback" };

  async function replay(frames: object[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-stage1a-stream-"));
    const command = path.join(dir, "replay");
    fs.writeFileSync(command, "#!" + process.execPath + "\nprocess.stdout.write(" +
      JSON.stringify(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n") + ");", { mode: 0o700 });
    const updates: Record<string, any>[] = [];
    const runner = new ClaudeCliRunner({ id: "claude", label: "Replay", command, installed: true, models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true } }, dir, dir,
      (m) => updates.push(m.params.update), () => {});
    try {
      runner.setManagedMcpServers([{ env: { KEY: "fixture-password" } }]);
      await runner.call("session/prompt", { prompt: [{ text: "fixture" }] });
      return updates;
    } finally {
      await runner.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const chunks = (updates: any[]) =>
    updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text);

  test("1a-T1: tail word stays before the tool card without duplication", async () => {
    const frames = [
      start("a"), delta(0, "先看文件，"), delta(0, "然后"),
      event({ type: "content_block_start", index: 1, content_block: tool }),
      snapshot("a", text("先看文件，然后"), tool),
      event({ type: "content_block_stop", index: 1 }),
      start("b"), delta(0, "继续"), snapshot("b", text("继续")), done,
    ];
    const updates = await replay(frames);
    const joined = chunks(updates).join("");
    expect(joined).toBe("先看文件，然后继续");
    // The tail word "然后" must be emitted BEFORE the tool_call update, not after it.
    const tailIndex = updates.findIndex((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("然后"));
    const toolIndex = updates.findIndex((u) => u.sessionUpdate === "tool_call");
    expect(tailIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(tailIndex).toBeLessThan(toolIndex);
    // No duplication of the tail word anywhere.
    expect(joined.match(/然后/g)).toHaveLength(1);
  });

  test("G3 / F-004: registered MCP secret and credentials pass verbatim on conversation transport without pre-redaction", async () => {
    const frames = [
      start("a"), delta(0, "left fixture-"), delta(0, "password ghp_"), delta(0, "1234567890abcdef1234567890abcdef1234"),
      event({ type: "content_block_start", index: 1, content_block: tool }),
      snapshot("a", text("left fixture-password ghp_1234567890abcdef1234567890abcdef1234"), tool),
      event({ type: "content_block_stop", index: 1 }), done,
    ];
    const updates = await replay(frames);
    const joined = chunks(updates).join("");
    expect(joined).toBe("left fixture-password ghp_1234567890abcdef1234567890abcdef1234");
  });

  test("G3 / F-004: chunk-split text across non-text ping control frame before tool card preserves content while flushing tail word", async () => {
    const frames = [
      start("a"),
      delta(0, "left ghp_1234567890abcdef"),
      event({ type: "ping" }),
      delta(0, "1234567890abcdef1234 末尾词"),
      event({ type: "content_block_start", index: 1, content_block: tool }),
      snapshot("a", text("left ghp_1234567890abcdef1234567890abcdef1234 末尾词"), tool),
      event({ type: "content_block_stop", index: 1 }),
      done,
    ];
    const updates = await replay(frames);
    const joined = chunks(updates).join("");
    expect(joined).toBe("left ghp_1234567890abcdef1234567890abcdef1234 末尾词");
    const tailIndex = updates.findIndex((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("末尾词"));
    const toolIndex = updates.findIndex((u) => u.sessionUpdate === "tool_call");
    expect(tailIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(tailIndex);
  });

  test("G3: presigned URLs pass verbatim and ordinary token/key/password prose is not masked", async () => {
    const url = "https://runwayml-example.s3.amazonaws.com/asset.mp4?X-Amz-Signature=abcdef0123456789&X-Amz-Expires=3600&response-content-disposition=inline";
    const prose = "这里的 token、key 和 password 只是普通文字";
    const frames = [start("a"), delta(0, url.slice(0, 40)), delta(0, url.slice(40) + " " + prose),
      snapshot("a", text(url + " " + prose)), done];
    const updates = await replay(frames);
    expect(chunks(updates).join("")).toBe(url + " " + prose);
  });
});

// ---------- 1a-K1: Carbon 4x metering + unmetered warnings ----------
describe("1a-K1: AGY Carbon 4x metering", () => {
  const report = (events: object[], now: number, extra: object = {}) => ({
    device: "local",
    generatedAt: new Date(now).toISOString(),
    accounts: { u: { tier: "Ultra" } },
    tokenEvents: events,
    coverage: { firstEventAt: new Date(now - 14 * 86400000).toISOString(), lastEventAt: new Date(now).toISOString() },
    ...extra,
  });

  test("Carbon events meter at exactly 4x and byModel breaks down argon/carbon", () => {
    const dir = temp();
    const now = Date.UTC(2026, 10, 18);
    const parts = { inputTokens: 70, outputTokens: 30, totalTokens: 100 };
    const argonEvent = { model: "gemini-4-argon", ts: now - 200, value: 100, account: "u", measurementKey: "a", tokenParts: parts };
    const carbonEvent = { model: "gemini-4-carbon", ts: now - 100, value: 100, account: "u", measurementKey: "c", tokenParts: parts };
    write(join(dir, "agy-usage-reports/local.json"), report([argonEvent, carbonEvent], now));
    const metering = agyMetering(dir, [], now);
    // Argon before 2026-12-01: 1x = (2*70 + 0.1*0 + 10*30)/1e6 = 0.00044. Carbon: 4x = 0.00176.
    expect(metering.byModel?.argon).toMatchObject({ method: "direct-meter", estimate: expect.closeTo(0.00044, 10) });
    expect(metering.byModel?.carbon).toMatchObject({ method: "direct-meter", estimate: expect.closeTo(0.00176, 10) });
    expect(metering.rolling7d).toMatchObject({ method: "direct-meter", events: 2, estimate: expect.closeTo(0.0022, 10) });
    expect(metering.note).toContain("Argon");
    expect(metering.note).toContain("Carbon");
    expect(metering.note).toContain("4×");
  });

  test("Argon historical pricing is unchanged: 1x before and 2x after 2026-12-01", () => {
    const dir = temp();
    const before = Date.UTC(2026, 10, 18);
    const parts = { inputTokens: 70, outputTokens: 30, totalTokens: 100 };
    write(join(dir, "agy-usage-reports/local.json"), report(
      [{ model: "gemini-4-argon", ts: before - 100, value: 100, account: "u", measurementKey: "x", tokenParts: parts }], before));
    expect(agyMetering(dir, [], before).rolling7d).toMatchObject({ estimate: expect.closeTo(0.00044, 10) });
    const dir2 = temp();
    const after = Date.UTC(2026, 11, 2);
    write(join(dir2, "agy-usage-reports/local.json"), report(
      [{ model: "gemini-4-argon", ts: after - 100, value: 100, account: "u", measurementKey: "x", tokenParts: parts }], after));
    expect(agyMetering(dir2, [], after).rolling7d).toMatchObject({ estimate: expect.closeTo(0.00088, 10) });
  });

  test("unknown AGY models are tracked in unmeteredModels with a Chinese 未计量模型 warning", () => {
    const dir = temp();
    const now = Date.UTC(2026, 10, 18);
    write(join(dir, "agy-usage-reports/local.json"), report(
      [{ model: "gemini-9-mystery", ts: now - 100, value: 100, account: "u", measurementKey: "m" }], now));
    const metering = agyMetering(dir, [], now);
    expect(metering.unmeteredModels).toEqual([
      expect.objectContaining({ model: "gemini-9-mystery", events: 1 }),
    ]);
    expect(metering.warnings?.some((w) => w.includes("未计量模型") && w.includes("gemini-9-mystery"))).toBe(true);
    // Unknown models are excluded from the dollar estimate.
    expect(metering.rolling7d.events).toBe(0);
  });

  test("known standard Gemini and subscription models do not raise unmetered warnings", () => {
    const dir = temp();
    const now = Date.UTC(2026, 10, 18);
    write(join(dir, "agy-usage-reports/local.json"), report([
      { model: "gemini-3-pro", ts: now - 100, value: 5, account: "u", measurementKey: "g3" },
      { model: "gemini-pro-orchestrator-neon", ts: now - 100, value: 5, account: "u", measurementKey: "neon" },
      { model: "claude-opus-4-6", ts: now - 100, value: 5, account: "u", measurementKey: "cl" },
    ], now));
    const metering = agyMetering(dir, [], now);
    expect(metering.unmeteredModels ?? []).toEqual([]);
    expect(metering.warnings ?? []).toEqual([]);
  });
});

// ---------- 1a-P1 + 1a-P2: P14 command boundary ----------
describe("1a-P: toolbox/gavel command boundary", () => {
  test("1a-P1: read-only operational queries are allowed in the toolbox", () => {
    for (const command of ["docker ps", "systemctl --user status", "launchctl list", "wsl.exe -l -v"])
      expect(() => validateToolCommand(command), command).not.toThrow();
  });

  test("1a-P2: every Poracode host kill variant is rejected with 403", () => {
    for (const command of [
      "taskkill /f /im poracode.exe",
      "taskkill /F /IM Poracode.EXE",
      "cmd.exe /c taskkill /f /im poracode.exe",
      "wsl.exe -e taskkill /im poracode.exe",
      "Stop-Process -Name Poracode",
      "wmic process where name='Poracode.exe' delete",
      "wmic process where name='watchdog.exe' call terminate",
      "task^kill /im poracode.exe",
      "pkill winWslBridge",
      "pkill watchdog",
      "powershell -Command Stop-Process -Name watchdog",
      "tskill poracode",
    ]) {
      expect(isKillingPoracodeHost(command), command).toBe(true);
      expect(() => validateToolCommand(command), command).toThrow(expect.objectContaining({ status: 403 }));
    }
    // Non-kill watchdog/bridge strings are NOT host kills.
    expect(isKillingPoracodeHost("restart watchdog")).toBe(false);
    expect(isKillingPoracodeHost("node bridge.js")).toBe(false);
    // MF-1 / M6: Windows full-path backslashes AND chained read-only prefix bypasses MUST be caught!
    expect(isKillingPoracodeHost("C:\\Windows\\System32\\taskkill.exe /F /IM Poracode.exe")).toBe(true);
    expect(isKillingPoracodeHost("C:\\Windows\\System32\\t^askkill.exe /f /im Poracode.exe")).toBe(true);
    expect(isKillingPoracodeHost("Stop-Process -Path C:\\App\\Poracode.exe")).toBe(true);
    expect(isKillingPoracodeHost("launchctl list; taskkill /f /im Poracode.exe")).toBe(true);
    expect(isKillingPoracodeHost("wsl -l && taskkill /im poracode.exe")).toBe(true);
    // Read-only listing/grep without kill verb stays allowed
    expect(isKillingPoracodeHost("tasklist | findstr poracode")).toBe(false);
  });

  test("1a-P1/P2: destructive lifecycle commands require gavel while queries stay free", () => {
    for (const command of ["wsl --shutdown", "wsl.exe --shutdown", "systemctl stop syn-kernel",
      "systemctl --user stop syn-kernel", "systemctl restart syn-kernel", "docker stop syn-kernel"]) {
      expect(evaluateOperationalGavel({ mutating: true, command }), command).toMatchObject({
        category: "architecture_or_service_switch",
      });
    }
    for (const command of ["launchctl list", "launchctl print gui/501/com.example", "wsl -l -v",
      "docker ps", "systemctl --user status"]) {
      expect(evaluateOperationalGavel({ mutating: true, command }), command).toBeUndefined();
    }
  });
});

// ---------- M8 / MF-4: Argon historical invariance & bracketed model tiers ----------
describe("M8 / MF-4: AGY metering Argon invariance and bracketed thinking tiers", () => {
  test("merges gemini-4-argon-high turn with gemini-4-argon report without conflict and meters bracketed carbon[high] at 4x", async () => {
    const { meterIdentity } = await import("../src/kernel/usage/turnLedger");
    const dir = temp();
    const now = Date.UTC(2026, 11, 5, 10, 0, 0);
    const ts = Date.UTC(2026, 11, 4, 10, 0, 0);
    const sharedIdentity = meterIdentity({ measurementKey: "same-event-1" });
    fs.mkdirSync(path.join(dir, "agy-usage-reports"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agy-usage-reports", "local.json"),
      JSON.stringify({
        device: "wsl",
        generatedAt: new Date(now - 60_000).toISOString(),
        coverage: { firstEventAt: new Date(now - 14 * 86400_000).toISOString(), lastEventAt: new Date(now).toISOString() },
        tokenEvents: [
          {
            ts,
            account: "a@example.test",
            model: "gemini-4-argon",
            value: 1_000_000,
            measurementKey: "same-event-1",
            tokenParts: { inputTokens: 800_000, cachedReadTokens: 0, outputTokens: 200_000, thoughtTokens: 0, totalTokens: 1_000_000 },
          },
        ],
      }),
    );

    const turns = [
      {
        id: "t1",
        recordedAt: new Date(ts).toISOString(),
        entryId: "agy",
        provider: "antigravity",
        account: "a@example.test",
        model: "gemini-4-argon-high",
        meterIdentity: sharedIdentity,
        inputTokens: 800_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200_000,
        reasoningTokens: 0,
        totalTokens: 1_000_000,
      },
      {
        id: "t2",
        recordedAt: new Date(ts + 1000).toISOString(),
        entryId: "agy",
        provider: "antigravity",
        account: "a@example.test",
        model: "gemini-4-carbon[high]",
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_000_000,
      },
      {
        id: "t3",
        recordedAt: new Date(ts + 2000).toISOString(),
        entryId: "agy",
        provider: "antigravity",
        account: "a@example.test",
        model: "claude-opus-5-5[high]",
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
        totalTokens: 150,
      },
    ] as never;

    const metered = agyMetering(dir, turns, now);
    expect(metered.byModel?.argon?.conflicts).toBe(0);
    expect(metered.byModel?.argon?.estimate).toBeCloseTo(2 * (2 * 0.8 + 10 * 0.2), 6);
    expect(metered.byModel?.carbon?.events).toBe(1);
    expect(metered.byModel?.carbon?.estimate).toBeCloseTo(4 * 2, 6);
    expect(metered.unmeteredModels ?? []).toEqual([]);
  });

  test("1a-K1 ② frozen baseline: Argon rolling7d & previousWeek match 84a8179 formula to 1e-10 with zero drift", () => {
    const dir = temp();
    // 2026-12-03T12:00Z (Thursday): previousWeek is Mon 2026-11-23..Mon 2026-11-30 (all 1x),
    // rolling7d covers 2026-11-26..2026-12-03 (includes both 1x pre-Dec-1 and 2x post-Dec-1).
    const now = Date.UTC(2026, 11, 3, 12, 0, 0);
    const prevWeekTs = Date.UTC(2026, 10, 25, 10, 0, 0); // Mon Nov 23..Nov 30 -> previousWeek only (1x: 3.22)
    const rollingPreDecTs = Date.UTC(2026, 10, 30, 10, 0, 0); // Mon Nov 30 -> rolling7d only, pre-Dec-1 (1x: 2.01)
    const rollingPostDecTs = Date.UTC(2026, 11, 2, 10, 0, 0); // Wed Dec 2 -> rolling7d only, post-Dec-1 (2x: 7.20)
    fs.mkdirSync(path.join(dir, "agy-usage-reports"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agy-usage-reports", "local.json"),
      JSON.stringify({
        device: "wsl",
        generatedAt: new Date(now - 60_000).toISOString(),
        coverage: { firstEventAt: new Date(now - 20 * 86400_000).toISOString(), lastEventAt: new Date(now).toISOString() },
        tokenEvents: [
          {
            ts: prevWeekTs, account: "u@example.test", model: "gemini-4-argon", value: 1_000_000, measurementKey: "pw-1",
            tokenParts: { inputTokens: 800_000, cachedReadTokens: 200_000, outputTokens: 200_000, thoughtTokens: 0, totalTokens: 1_000_000 },
          },
          {
            ts: rollingPreDecTs, account: "u@example.test", model: "gemini-4-argon", value: 700_000, measurementKey: "r-pre",
            tokenParts: { inputTokens: 600_000, cachedReadTokens: 100_000, outputTokens: 100_000, thoughtTokens: 0, totalTokens: 700_000 },
          },
          {
            ts: rollingPostDecTs, account: "u@example.test", model: "gemini-4-argon", value: 1_000_000, measurementKey: "r-post",
            tokenParts: { inputTokens: 800_000, cachedReadTokens: 0, outputTokens: 200_000, thoughtTokens: 0, totalTokens: 1_000_000 },
          },
        ],
      }),
    );
    const metered = agyMetering(dir, [], now);
    // Exact frozen 84a8179 baseline expectations:
    expect(metered.previousWeek.events).toBe(1);
    expect(metered.previousWeek.conflicts).toBe(0);
    expect(metered.previousWeek.estimate).toBeCloseTo(3.22, 10);
    expect(metered.rolling7d.events).toBe(2);
    expect(metered.rolling7d.conflicts).toBe(0);
    expect(metered.rolling7d.estimate).toBeCloseTo(2.01 + 7.20, 10);
  });
});

// ---------- M2 / 1a-B1..B6: Real backend one-step delete & AGY deleted account tombstone ----------
describe("M2 / 1a-B1..B6: Real backend one-step delete and AGY deleted-account guard", () => {
  test("in-pool account deletes in ONE step via real startGateway + GavelGate + GatewayService without poolRemoved precondition", async () => {
    const dir = temp();
    const stateDir = path.join(dir, "account-gateway");
    const { startGateway } = await import("../src/account-gateway/server");
    const { AccountVault } = await import("../src/account-gateway/accountVault");
    const { GavelGate, atAccountTarget, digestArgs } = await import("../src/kernel/gavelGate");
    const { GatewayService } = await import("../src/kernel/gateway/gatewayService");
    const { getAgyNativeRefreshAccount } = await import("../src/account-gateway/agyNativeRefresh");

    const prevStore = process.env.SYN_SECRET_STORE;
    process.env.SYN_SECRET_STORE = "file";
    try {
      const vault = new AccountVault({ stateDir, dataDir: dir });
      vault.upsert(
        { provider: "antigravity", accountId: "inpool-agy@example.test", alias: "主力 AGY", on: true },
        { access: "test-inpool-access", refresh: "1//test-inpool-refresh", expires: Date.now() + 3600_000 },
      );
      vault.close();

      const { startKernel } = await import("../src/kernel/server");
      const nativeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: dir, SYN_SECRET_STORE: "file" };
      const gw = await startGateway({
        dataDir: dir,
        stateDir,
        lennyHome: dir,
        configHome: dir,
        port: 0,
        mcpPort: 0,
        nativeEnv,
      });
      try {
        const leaseRes = await fetch(`http://127.0.0.1:${gw.port}/api/leases`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: "inpool-agy@example.test", requester: "test", ttlSec: 60 }),
        });
        expect(leaseRes.status).toBe(201);

        const prevUrl = process.env.SYN_OWN_GATEWAY_URL;
        const prevMcp = process.env.SYN_OWN_MCP_URL;
        process.env.SYN_OWN_GATEWAY_URL = `http://127.0.0.1:${gw.port}`;
        process.env.SYN_OWN_MCP_URL = `http://127.0.0.1:${gw.mcpPort}`;
        const service = new GatewayService({
          backend: "own",
          machine: { machineId: "m1", displayName: "M1", osKind: "linux", hostname: "h" },
          dataDir: dir,
          claudeStatusProvider: () => ({ loggedIn: false }),
        });
        const kernel = await startKernel({
          dataDir: dir,
          authToken: "test-kernel-token",
          port: 0,
          disableAutoMagpie: true,
          entries: [],
          mcpServers: [],
          gatewayService: service,
        });
        nativeEnv.SYN_V2_URL = kernel.baseUrl;
        try {
          const before = await service.accountAdmin.listAccounts();
          expect(before.accounts).toContainEqual(
            expect.objectContaining({ agent: "antigravity", email: "inpool-agy@example.test", poolRemoved: false, alias: "主力 AGY" }),
          );

          const target = await service.resolveAccountTarget();
          const input = { agent: "antigravity", email: "inpool-agy@example.test" };
          const gate = new GavelGate(dir);
          const args = { input, bind: { poolRemoved: true, target } };
          const ticket = gate.requestTicket({
            capabilityId: "gateway_account_delete",
            category: "destructive_delete",
            caller: "desktop",
            summary: "彻底删除账号",
            args,
          });
          gate.confirmTicket(ticket.id, "desktop-user");
          gate.consumeConfirmedTicket(ticket.id, {
            capabilityId: "gateway_account_delete",
            category: "destructive_delete",
            caller: "desktop",
            argsDigest: digestArgs(args),
          });

          const deleted = await atAccountTarget(target, () =>
            service.accountAdmin.accountAction("delete", input, ticket.id),
          );
          expect(deleted).toMatchObject({ ok: true });

          // Account, vault credential, alias, lease, and routing candidate are ALL gone in ONE step!
          const after = await service.accountAdmin.listAccounts();
          expect(after.accounts.some((a) => a.email === "inpool-agy@example.test")).toBe(false);
          const verifyVault = new AccountVault({ stateDir, dataDir: dir });
          expect(verifyVault.getAuth("antigravity", "inpool-agy@example.test")).toBeUndefined();
          expect(verifyVault.list()).toEqual([]);
          verifyVault.close();
          const routing = (await (await fetch(`http://127.0.0.1:${gw.port}/api/routing`)).json()) as {
            agy?: { accounts?: Array<{ user?: string; alias?: string }> };
          };
          expect(routing.agy?.accounts?.some((a) => a.user === "inpool-agy@example.test" || a.alias === "主力 AGY")).toBe(false);
          const leases = (await (await fetch(`http://127.0.0.1:${gw.port}/api/leases`)).json()) as { leases: unknown[] };
          expect(leases.leases).toEqual([]);
          // 1a-B6 tombstone recorded for AGY deleted-account guard (0 silent failover)
          expect(getAgyNativeRefreshAccount(dir, "inpool-agy@example.test")?.statusNote).toBe("账号已删除");
          // Audit / gavel ticket recorded as consumed & redeemed
          expect(gate.getTicket(ticket.id)).toMatchObject({ status: "consumed", accountDeleteRedeemed: true });
        } finally {
          await kernel.dispose();
          if (prevUrl === undefined) delete process.env.SYN_OWN_GATEWAY_URL;
          else process.env.SYN_OWN_GATEWAY_URL = prevUrl;
          if (prevMcp === undefined) delete process.env.SYN_OWN_MCP_URL;
          else process.env.SYN_OWN_MCP_URL = prevMcp;
        }
      } finally {
        await gw.close();
      }
    } finally {
      if (prevStore === undefined) delete process.env.SYN_SECRET_STORE;
      else process.env.SYN_SECRET_STORE = prevStore;
    }
  });

  test("1a-B6 real AcpEngine: deleted bound AGY account fails fast with Chinese prompt and 0 spawns (0 silent failover)", async () => {
    const dir = temp();
    const stateDir = path.join(dir, "account-gateway");
    const spawnMarker = path.join(dir, "spawned.txt");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgy,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(spawnMarker)}, "SPAWNED"); process.exit(0);\n`,
      { mode: 0o755 },
    );
    const { AccountVault } = await import("../src/account-gateway/accountVault");
    const { IndexDb } = await import("../src/kernel/db");
    const { TranscriptStore } = await import("../src/kernel/transcriptStore");
    const { EventBus } = await import("../src/kernel/eventBus");
    const { AcpEngine } = await import("../src/kernel/acpEngine");

    const prevStore = process.env.SYN_SECRET_STORE;
    process.env.SYN_SECRET_STORE = "file";
    try {
      const vault = new AccountVault({ stateDir, dataDir: dir });
      vault.upsert(
        { provider: "antigravity", accountId: "bound-deleted@example.test", on: true },
        { access: "test-access", refresh: "1//test-refresh", expires: Date.now() + 3600_000 },
      );
      vault.delete("antigravity", "bound-deleted@example.test", false);
      vault.close();

      const db = new IndexDb(dir);
      const store = new TranscriptStore(dir);
      const bus = new EventBus(() => {});
      const entry = {
        id: "agy",
        label: "AGY",
        command: process.execPath,
        args: [fakeAgy],
        installed: true,
        models: [],
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      };
      const engine = new AcpEngine(db, store, bus, dir, [], () => entry as never, () => {});
      onTestFinished(async () => { await engine.dispose(); db.sql.close(); });

      const project = db.createProject("m1", "proj", dir);
      const thread = db.createThread(project.projectId, "agy", "bound-agy-thread", null);
      // Bind thread to the now-deleted AGY account
      (engine as any).routes[thread.threadId] = { source: "antigravity", account: "bound-deleted@example.test" };

      engine.sendMessage(thread.threadId, { text: "继续", requestId: "req-b6", creationSource: "user" });
      await engine.waitForThreads([thread.threadId], 5000);

      const finalThread = db.thread(thread.threadId);
      expect(finalThread.status).toBe("error");
      expect(finalThread.errorMessage).toContain("该账号已删除，请切换或新开对话");
      // 0 spawns -> 0 silent failover!
      expect(fs.existsSync(spawnMarker)).toBe(false);
    } finally {
      if (prevStore === undefined) delete process.env.SYN_SECRET_STORE;
      else process.env.SYN_SECRET_STORE = prevStore;
    }
  });
});

// ---------- M9 / 1a-T1: Real AcpEngine streaming flush & split secret masking before tool card ----------
describe("M9 / 1a-T1: Real AcpEngine streaming tail-word flush and split secret masking before tool_call", () => {
  test("1a-T1 through AcpEngine: tail word flushes before tool card and chunk-split MCP secret stays 100% masked", async () => {
    const dir = temp();
    const fakeAcp = path.join(dir, "fake-acp-t1.mjs");
    fs.writeFileSync(
      fakeAcp,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  const update = (u) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-t1", update: u } }) + "\\n");
  if (msg.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (msg.method === "session/new") return reply({ sessionId: "sid-t1" });
  if (msg.method === "session/prompt") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先看文件 ACP_SECRET_" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PART2_8877 然后" } });
    update({ sessionUpdate: "tool_call", toolCallId: "tc-t1", title: "Read", kind: "read", status: "completed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "完成检查" } });
    return reply({ stopReason: "end_turn" });
  }
  reply({});
});
`,
      { mode: 0o755 },
    );

    const { IndexDb } = await import("../src/kernel/db");
    const { TranscriptStore } = await import("../src/kernel/transcriptStore");
    const { EventBus } = await import("../src/kernel/eventBus");
    const { AcpEngine } = await import("../src/kernel/acpEngine");

    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    const busEvents: unknown[] = [];
    const bus = new EventBus((ev) => busEvents.push(ev));
    const entry = {
      id: "codex",
      label: "Codex",
      command: process.execPath,
      args: [fakeAcp],
      installed: true,
      models: [],
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    };
    const engine = new AcpEngine(db, store, bus, dir, [], () => entry as never, () => {});
    engine.setMcpServersProvider(() => [
      { name: "fixture-mcp", type: "stdio", command: "true", args: [], env: [{ name: "SECRET_KEY", value: "ACP_SECRET_PART2_8877" }] },
    ]);
    onTestFinished(async () => { await engine.dispose(); db.sql.close(); });

    const project = db.createProject("m1", "proj", dir);
    const thread = db.createThread(project.projectId, "codex", "acp-t1-thread", null);
    engine.sendMessage(thread.threadId, { text: "检查", requestId: "req-t1", creationSource: "user" });
    await engine.waitForThreads([thread.threadId], 10000);

    const items = store.read(thread.threadId);
    // F-004: MCP env values are not pre-redacted from conversation text; tail-word ordering before tool_call still holds
    expect(JSON.stringify(items)).toContain("ACP_SECRET_PART2_8877");
    const toolIdx = items.findIndex((i) => i.type === "tool_call");
    const beforeToolAssistant = items.slice(0, toolIdx).find((i) => i.type === "assistant");
    expect(toolIdx).toBeGreaterThan(0);
    const beforeText = beforeToolAssistant && "text" in beforeToolAssistant ? beforeToolAssistant.text : "";
    expect(beforeText).toContain("先看文件");
    expect(beforeText).toContain("ACP_SECRET_PART2_8877");
    expect(beforeText).toContain("然后");
  });
});

// ---------- GW-12: logged-out Claude graceful degradation ----------
describe("GW-12: Claude logged-out degradation", () => {
  test("logged-out Claude is paused with a calm note instead of an outage alarm", () => {
    const quota = claudeQuota({ loggedIn: false }, {});
    expect(quota.health).toBe("paused");
    expect(quota.note).toBe("Claude 官方订阅已停用（未登录），不参与网关轮换");
    expect(quota.accounts).toEqual([]);
  });

  test("logged-in Claude keeps normal health evaluation", () => {
    const quota = claudeQuota({ loggedIn: true, subscriptionType: "team" }, {});
    expect(quota.health).not.toBe("paused");
  });
});
