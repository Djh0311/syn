#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SMOKE_REAL_REQUIRED_ARTIFACTS } from "../build/release-artifacts.mjs";
import { generateShadowFixture } from "./shadow-fixture-gen.mjs";
import {
  REPO_ROOT,
  installSubprocessShims,
  launchChromeCdp,
  startAccountGateway,
  startFrontendProxy,
  startKernel,
} from "../tests/smoke-real/harness.mjs";
import { runGate2 } from "../tests/smoke-real/gate2-matrix.mjs";
import { runGate3 } from "../tests/smoke-real/gate3-side-effects.mjs";
import { runGate4 } from "../tests/smoke-real/gate4-ux-budget.mjs";
import { runGate5 } from "../tests/smoke-real/gate5-invariants.mjs";
import { runGate6 } from "../tests/smoke-real/gate6-perf.mjs";
import { runGate7 } from "../tests/smoke-real/gate7-chaos.mjs";
import { runGate8 } from "../tests/smoke-real/gate8-electron.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  let reportPath = "";
  let keepTmp = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--report" && argv[i + 1]) {
      reportPath = argv[++i];
    } else if (a.startsWith("--report=")) {
      reportPath = a.slice("--report=".length);
    } else if (a === "--keep-tmp") {
      keepTmp = true;
    }
  }
  return { reportPath, keepTmp };
}

function assertCompiledBuildPresent() {
  for (const rel of SMOKE_REAL_REQUIRED_ARTIFACTS) {
    const abs = path.join(REPO_ROOT, rel);
    assert(fs.existsSync(abs), `Missing compiled build artifact: ${rel}. Run "pnpm run build" first.`);
  }
}

async function runGate(name, fn, report) {
  const t0 = Date.now();
  try {
    const res = await fn();
    report.gates.push(res);
    console.log(`[PASS] ${res.gate} (${res.durationMs}ms)`);
    return true;
  } catch (err) {
    const durationMs = Date.now() - t0;
    const errorInfo = {
      gate: name,
      status: "FAIL",
      durationMs,
      error: String(err?.message ?? err),
      ...(err?.details ? { details: err.details } : {}),
      stack: String(err?.stack ?? "").split("\n").slice(0, 10),
    };
    report.gates.push(errorInfo);
    console.error(`[FAIL] ${name} (${durationMs}ms): ${errorInfo.error}`);
    return false;
  }
}

async function main() {
  assertCompiledBuildPresent();

  const { reportPath: explicitReportPath, keepTmp } = parseCliArgs(process.argv.slice(2));
  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const shadowRoot = path.join("/tmp", `syn-shadow-${runId}`);
  const reportPath = explicitReportPath ? path.resolve(explicitReportPath) : path.join("/tmp", `syn-smoke-real-report-${runId}.json`);

  const report = {
    harness: "syn-v026-verify-smoke-real",
    runId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    overallStatus: "FAIL",
    shadowRoot,
    reportPath,
    gates: [],
  };

  let gw = null;
  let kernel = null;
  let front = null;
  let cdp = null;
  let fixture = null;

  try {
    // Gate 1: Real-Scale Desensitized Shadow Fixture
    let shims = null;
    await runGate(
      "Gate 1: Desensitized Real-Scale Shadow Fixture",
      async () => {
        const t0 = Date.now();
        fixture = await generateShadowFixture(shadowRoot);
        assert.equal(fixture.threadsCount, 150, `Expected 150 threads, got ${fixture.threadsCount}`);
        assert.equal(fixture.longThreadTurns, 250, `Expected 250 turns, got ${fixture.longThreadTurns}`);
        assert(fixture.routerStateBytes >= 5.1 * 1024 * 1024, `router_state.json < 5.1MB: ${fixture.routerStateBytes}`);
        assert(fixture.routerStateEntries >= 25_000, `router_state.json entries < 25000: ${fixture.routerStateEntries}`);
        assert(fixture.routerEventsBytes >= 12 * 1024 * 1024, `router_events.jsonl < 12MB: ${fixture.routerEventsBytes}`);
        assert.equal(fixture.totalGatewayAccounts, 13, `Expected 13 gateway accounts, got ${fixture.totalGatewayAccounts}`);
        assert(fs.existsSync(path.join(fixture.kbDir, "续费与成本台账.md")), "Dirty 续费与成本台账.md missing");
        shims = installSubprocessShims(fixture.binDir);
        return {
          gate: "Gate 1: Desensitized Real-Scale Shadow Fixture",
          status: "PASS",
          durationMs: Date.now() - t0,
          details: {
            threadsCount: fixture.threadsCount,
            longThreadTurns: fixture.longThreadTurns,
            routerStateBytes: fixture.routerStateBytes,
            routerStateEntries: fixture.routerStateEntries,
            routerEventsBytes: fixture.routerEventsBytes,
            totalGatewayAccounts: fixture.totalGatewayAccounts,
          },
        };
      },
      report,
    );

    if (!fixture) {
      throw new Error("Gate 1 fixture generation failed; aborting remaining gates.");
    }

    // Boot isolated runtime stack
    gw = await startAccountGateway(fixture);
    kernel = await startKernel(fixture, gw);
    front = await startFrontendProxy(() => kernel);
    cdp = await launchChromeCdp(path.join(shadowRoot, "chrome-profile"), {
      width: 1280,
      height: 800,
      scale: 1,
    });

    const ctx = {
      fixture,
      shims,
      cdp,
      front,
      getGateway: () => gw,
      setGateway: (next) => {
        gw = next;
      },
      getKernel: () => kernel,
      setKernel: (next) => {
        kernel = next;
      },
    };

    await runGate("Gate 2: Filter Matrix & UI/SSOT Consistency", () => runGate2(ctx), report);
    await runGate("Gate 3: Side-Effect Stub Interceptor", () => runGate3(ctx), report);
    await runGate("Gate 4: Step Budget, <100ms Feedback, 0 Dead Clicks & Rapid-Click Idempotency", () => runGate4(ctx), report);
    await runGate("Gate 5: Cross-Page Invariants, Restart Persistence & Multi-Node Isolation", () => runGate5(ctx), report);
    await runGate("Gate 6: Performance Hard Gate (5.1MB + 12MB + 150 Threads)", () => runGate6(ctx), report);
    await runGate("Gate 7: Fault Injection & 200-Step Seeded Chaos Monkey", () => runGate7(ctx), report);
    await runGate("Gate 8: Real Electron Headless Smoke (100% Isolated)", () => runGate8(ctx), report);
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (front) await front.stop().catch(() => {});
    if (kernel) await kernel.stop().catch(() => {});
    if (gw) await gw.stop().catch(() => {});
    if (!keepTmp) {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  }

  report.finishedAt = new Date().toISOString();
  const passed = report.gates.filter((g) => g.status === "PASS").length;
  const failed = report.gates.filter((g) => g.status === "FAIL").length;
  report.overallStatus = passed === 8 && failed === 0 ? "PASS" : "FAIL";

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

  console.log(`\n=== verify:smoke-real summary (${passed}/8 PASS) ===`);
  for (const g of report.gates) {
    console.log(`- [${g.status}] ${g.gate} (${g.durationMs}ms)${g.error ? ` -> ${g.error}` : ""}`);
  }
  console.log(`Report written to: ${reportPath}`);

  if (report.overallStatus !== "PASS") {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error("verify:smoke-real fatal error:", err);
  process.exitCode = 1;
});
