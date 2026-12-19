import type {
  ProjectVerifyCommandKind,
  ProjectVerifyRunStatus,
  ProjectVerifyZeroGuard,
} from "../../shared/contracts/projectHarnessVerify";

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Explicit zero-test / all-skipped patterns ported from `.harness/lib/verify.js`,
 * intentionally omitting the naive `OK (skipped=N)` pattern which falsely flagged
 * Python unittest partial skips (`Ran 10 tests ... OK (skipped=1)`).
 */
const EXPLICIT_ZERO_TEST_PATTERNS: readonly RegExp[] = [
  /\bcollected\s+0\s+items\b/i,
  /\bno\s+test\s+files?\s+found\b/i,
  /\bno\s+tests?\s+(?:found|ran|run|executed|to\s+run)\b/i,
  /\b(?:ran|executed)\s+0\s+tests?\b/i,
  /\b0\s+tests?\s+(?:ran|run|passed|executed)\b/i,
  /\btests?\s*:\s*0\s+total\b/i,
  /\btest\s+files\s+0\b/i,
  /^\s*[#ℹ]\s*tests\s+0\b/i,
  /^\s*1\.\.0\s*(?:#.*)?$/,
  /\b0\s+specs\b/i,
  /\b0\s+passed\s*\(\s*0\s*\)/i,
  /\b0\s+passing\b/i,
  /\[no\s+test\s+files\]/i,
  /\[no\s+tests\s+to\s+run\]/i,
  /<!--\s*tests\s+0\s*-->/i,
];

export interface VerifyOutputParseResult {
  testCount: number | null;
  passedCount: number | null;
  failedCount: number | null;
  skippedCount: number | null;
  zeroTestGuard: ProjectVerifyZeroGuard;
  status: ProjectVerifyRunStatus;
  evidenceComplete: boolean;
}

export interface VerifyOutputFinishOptions {
  kind: ProjectVerifyCommandKind;
  exitCode: number;
  timedOut?: boolean;
  spawnError?: boolean;
}

export interface VerifyOutputStreamParser {
  push(chunk: string): void;
  finish(opts: VerifyOutputFinishOptions): VerifyOutputParseResult;
}

export function stripAnsi(input: string): string {
  return String(input || "").replace(ANSI_ESCAPE_RE, "");
}

interface CountSnapshot {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}

function parseVitestTestsSummaryLine(line: string): CountSnapshot | null {
  const m = /^\s*Tests\s+(.+)$/i.exec(line);
  if (!m) return null;
  const rest = m[1]!;
  if (rest.startsWith(":")) return null;
  const passed = Number(/(\d+)\s+passed\b/i.exec(rest)?.[1] ?? NaN);
  const failed = Number(/(\d+)\s+failed\b/i.exec(rest)?.[1] ?? NaN);
  const skipped = Number(/(\d+)\s+(?:skipped|todo)\b/i.exec(rest)?.[1] ?? NaN);
  const totalMatch = /\((\d+)\)\s*$/.exec(rest);
  const total = totalMatch ? Number(totalMatch[1]) : NaN;
  const hasAny =
    Number.isFinite(passed) || Number.isFinite(failed) || Number.isFinite(skipped) || Number.isFinite(total);
  if (!hasAny) return null;
  const p = Number.isFinite(passed) ? passed : 0;
  const f = Number.isFinite(failed) ? failed : 0;
  const s = Number.isFinite(skipped) ? skipped : 0;
  return { passed: p, failed: f, skipped: s, total: Number.isFinite(total) ? total : p + f + s };
}

function parseJestTestsSummaryLine(line: string): CountSnapshot | null {
  const m = /^\s*Tests:\s+(.+)$/i.exec(line);
  if (!m) return null;
  const rest = m[1]!;
  const passed = Number(/(\d+)\s+passed\b/i.exec(rest)?.[1] ?? NaN);
  const failed = Number(/(\d+)\s+failed\b/i.exec(rest)?.[1] ?? NaN);
  const skipped = Number(/(\d+)\s+(?:skipped|pending|todo)\b/i.exec(rest)?.[1] ?? NaN);
  const total = Number(/(\d+)\s+total\b/i.exec(rest)?.[1] ?? NaN);
  const hasAny =
    Number.isFinite(passed) || Number.isFinite(failed) || Number.isFinite(skipped) || Number.isFinite(total);
  if (!hasAny) return null;
  const p = Number.isFinite(passed) ? passed : 0;
  const f = Number.isFinite(failed) ? failed : 0;
  const s = Number.isFinite(skipped) ? skipped : 0;
  return { passed: p, failed: f, skipped: s, total: Number.isFinite(total) ? total : p + f + s };
}

function parsePytestSummaryLine(line: string): CountSnapshot | null {
  if (!/\bin\s+\d+(?:\.\d+)?s\b/i.test(line)) return null;
  if (!/\b(?:passed|failed|skipped|errors?|xfailed|xpassed|deselected)\b/i.test(line)) return null;
  const passed = Number(/(\d+)\s+passed\b/i.exec(line)?.[1] ?? NaN);
  const failed = Number(/(\d+)\s+failed\b/i.exec(line)?.[1] ?? NaN);
  const errors = Number(/(\d+)\s+errors?\b/i.exec(line)?.[1] ?? NaN);
  const skipped = Number(/(\d+)\s+skipped\b/i.exec(line)?.[1] ?? NaN);
  const xfailed = Number(/(\d+)\s+xfailed\b/i.exec(line)?.[1] ?? NaN);
  const xpassed = Number(/(\d+)\s+xpassed\b/i.exec(line)?.[1] ?? NaN);
  const p = (Number.isFinite(passed) ? passed : 0) + (Number.isFinite(xpassed) ? xpassed : 0);
  const f = (Number.isFinite(failed) ? failed : 0) + (Number.isFinite(errors) ? errors : 0);
  const s = (Number.isFinite(skipped) ? skipped : 0) + (Number.isFinite(xfailed) ? xfailed : 0);
  if (p === 0 && f === 0 && s === 0) return null;
  return { passed: p, failed: f, skipped: s, total: p + f + s };
}

function parseCargoSummaryLine(line: string): CountSnapshot | null {
  const m =
    /test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored;/i.exec(line);
  if (!m) return null;
  const p = Number(m[1]);
  const f = Number(m[2]);
  const s = Number(m[3]);
  return { passed: p, failed: f, skipped: s, total: p + f + s };
}

function parsePlaywrightOrMochaLine(line: string): { passed?: number; failed?: number; skipped?: number } | null {
  const trimmed = line.trim();
  const pwPass = /^(\d+)\s+passed\s*\([^)]+\)\s*$/i.exec(trimmed);
  if (pwPass) return { passed: Number(pwPass[1]) };
  const mochaPass = /^(\d+)\s+passing\s*\([^)]+\)\s*$/i.exec(trimmed);
  if (mochaPass) return { passed: Number(mochaPass[1]) };
  const failOnly = /^(\d+)\s+(?:failed|failing)\s*$/i.exec(trimmed);
  if (failOnly) return { failed: Number(failOnly[1]) };
  const skipOnly = /^(\d+)\s+(?:skipped|pending)\s*$/i.exec(trimmed);
  if (skipOnly) return { skipped: Number(skipOnly[1]) };
  return null;
}

function parseXmlIntAttr(attrs: string, name: string): number | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*["'](\\d+)["']`, "i").exec(attrs);
  return m ? Number(m[1]) : null;
}

/**
 * Create a streaming incremental parser that consumes raw test output BEFORE any log truncation:
 * - Accumulates multi-batch framework summaries and monotonically latches failures even when exitCode === 0
 * - Detects `node:test` `# cancelled N` as failure
 * - Requires balanced closing tags for JUnit XML (`</testsuites>`, `</testsuite>`, `</testcase>`)
 * - Latches zero-test / all-skipped per batch so a later passing batch can never wash out an earlier 0-test batch
 * - Validates Python unittest explicit terminal status line (`OK` / `FAILED (...)`).
 */
export function createVerifyOutputParser(): VerifyOutputStreamParser {
  let lineBuffer = "";
  let sawAnyText = false;
  let hasFailure = false;
  let hasZeroOrAllSkippedBatch = false;

  // Accumulated full-summary batches (Vitest / Jest / Pytest / Cargo)
  let summaryBatches = 0;
  let summaryPassed = 0;
  let summaryFailed = 0;
  let summarySkipped = 0;
  let summaryTotal = 0;

  // node --test TAP/spec per-batch & total accumulators
  let sawNodeTest = false;
  let nodeTests = 0;
  let nodePass = 0;
  let nodeFail = 0;
  let nodeCancelled = 0;
  let nodeSkip = 0;
  let curNodeBatch: { tests: number | null; pass: number; fail: number; cancelled: number; skip: number } | null =
    null;

  const flushNodeBatch = (): void => {
    if (!curNodeBatch) return;
    const t =
      curNodeBatch.tests !== null
        ? curNodeBatch.tests
        : curNodeBatch.pass + curNodeBatch.fail + curNodeBatch.cancelled + curNodeBatch.skip;
    if (
      t === 0 ||
      (t > 0 && curNodeBatch.skip >= t && curNodeBatch.pass === 0 && curNodeBatch.fail === 0 && curNodeBatch.cancelled === 0)
    ) {
      hasZeroOrAllSkippedBatch = true;
    }
    curNodeBatch = null;
  };

  // Python unittest state machine requiring explicit OK / FAILED (...) terminal line per Ran N tests
  let pyPendingRan: number | null = null;
  let pySawUnterminated = false;
  let pyClosedBatches = 0;
  let pyTotal = 0;
  let pyPassed = 0;
  let pyFailed = 0;
  let pySkipped = 0;
  let pyOrphanSkipped = 0;

  // Go test verbose counters
  let goPass = 0;
  let goFail = 0;
  let goSkip = 0;

  // Playwright / Mocha accumulators
  let sawPwMocha = false;
  let pwPass = 0;
  let pwFail = 0;
  let pwSkip = 0;

  // JUnit XML accumulators + tag balance tracking
  let sawJunit = false;
  let junitRootTests = 0;
  let junitRootFailures = 0;
  let junitRootErrors = 0;
  let junitRootSkipped = 0;
  let junitSuiteTests = 0;
  let junitSuiteFailures = 0;
  let junitSuiteErrors = 0;
  let junitSuiteSkipped = 0;
  let junitCaseTags = 0;
  let junitFailureTags = 0;
  let junitErrorTags = 0;
  let junitSkippedTags = 0;
  let junitZeroAttr = false;
  let junitRootOpen = 0;
  let junitRootClose = 0;
  let junitSuiteOpen = 0;
  let junitSuiteClose = 0;
  let junitCaseOpen = 0;
  let junitCaseClose = 0;
  let junitTruncatedTag = false;

  const addSummaryBatch = (batch: CountSnapshot): void => {
    summaryBatches++;
    summaryPassed += batch.passed;
    summaryFailed += batch.failed;
    summarySkipped += batch.skipped;
    summaryTotal += batch.total;
    if (batch.failed > 0) hasFailure = true;
    if (
      batch.total === 0 ||
      (batch.total > 0 && batch.skipped >= batch.total && batch.passed === 0 && batch.failed === 0)
    ) {
      hasZeroOrAllSkippedBatch = true;
    }
  };

  const inspectJunitLine = (line: string): void => {
    if (/<testsuites?\b/i.test(line)) sawJunit = true;

    // Detect truncated opening tag (e.g. `<testsuite name="foo"` cut off mid-tag without `>`)
    if (/<(?:testsuites?|testcase)\b[^>]*$/i.test(line)) {
      sawJunit = true;
      junitTruncatedTag = true;
    }

    for (const m of line.matchAll(/<testsuites\b([^>]*)>/gi)) {
      const attrs = m[1] ?? "";
      const selfClosing = attrs.trimEnd().endsWith("/");
      if (!selfClosing) junitRootOpen++;
      const t = parseXmlIntAttr(attrs, "tests");
      const f = parseXmlIntAttr(attrs, "failures");
      const e = parseXmlIntAttr(attrs, "errors");
      const s = parseXmlIntAttr(attrs, "skipped");
      if (t !== null) {
        junitRootTests += t;
        if (t === 0) {
          junitZeroAttr = true;
          hasZeroOrAllSkippedBatch = true;
        }
      }
      if (f !== null) {
        junitRootFailures += f;
        if (f > 0) hasFailure = true;
      }
      if (e !== null) {
        junitRootErrors += e;
        if (e > 0) hasFailure = true;
      }
      if (s !== null) junitRootSkipped += s;
      if (t !== null && t > 0 && s !== null && s >= t && (f ?? 0) === 0 && (e ?? 0) === 0) {
        hasZeroOrAllSkippedBatch = true;
      }
    }

    for (const m of line.matchAll(/<testsuite\b([^>]*)>/gi)) {
      const attrs = m[1] ?? "";
      const selfClosing = attrs.trimEnd().endsWith("/");
      if (!selfClosing) junitSuiteOpen++;
      const t = parseXmlIntAttr(attrs, "tests");
      const f = parseXmlIntAttr(attrs, "failures");
      const e = parseXmlIntAttr(attrs, "errors");
      const s = parseXmlIntAttr(attrs, "skipped");
      if (t !== null) {
        junitSuiteTests += t;
        if (t === 0) {
          junitZeroAttr = true;
          hasZeroOrAllSkippedBatch = true;
        }
      }
      if (f !== null) {
        junitSuiteFailures += f;
        if (f > 0) hasFailure = true;
      }
      if (e !== null) {
        junitSuiteErrors += e;
        if (e > 0) hasFailure = true;
      }
      if (s !== null) junitSuiteSkipped += s;
      if (t !== null && t > 0 && s !== null && s >= t && (f ?? 0) === 0 && (e ?? 0) === 0) {
        hasZeroOrAllSkippedBatch = true;
      }
    }

    if (sawJunit) {
      const rootCloses = line.match(/<\/testsuites\s*>/gi);
      if (rootCloses) junitRootClose += rootCloses.length;
      const suiteCloses = line.match(/<\/testsuite\s*>/gi);
      if (suiteCloses) junitSuiteClose += suiteCloses.length;

      for (const m of line.matchAll(/<testcase\b([^>]*)>/gi)) {
        junitCaseTags++;
        const attrs = m[1] ?? "";
        if (!attrs.trimEnd().endsWith("/")) junitCaseOpen++;
      }
      const caseCloses = line.match(/<\/testcase\s*>/gi);
      if (caseCloses) junitCaseClose += caseCloses.length;

      const failures = line.match(/<failure\b/gi);
      if (failures) {
        junitFailureTags += failures.length;
        hasFailure = true;
      }
      const errors = line.match(/<error\b/gi);
      if (errors) {
        junitErrorTags += errors.length;
        hasFailure = true;
      }
      const skips = line.match(/<skipped\b/gi);
      if (skips) junitSkippedTags += skips.length;
    }
  };

  const processLine = (rawLine: string): void => {
    const line = stripAnsi(rawLine).replace(/\r$/, "");
    if (!line.trim()) return;
    sawAnyText = true;

    if (EXPLICIT_ZERO_TEST_PATTERNS.some((re) => re.test(line))) {
      hasZeroOrAllSkippedBatch = true;
    }

    // 1. Vitest / Jest / Pytest / Cargo full summary lines (accumulate across multiple batches)
    const vitest = parseVitestTestsSummaryLine(line);
    if (vitest) {
      addSummaryBatch(vitest);
      return;
    }
    const jest = parseJestTestsSummaryLine(line);
    if (jest) {
      addSummaryBatch(jest);
      return;
    }
    const pytest = parsePytestSummaryLine(line);
    if (pytest) {
      addSummaryBatch(pytest);
      return;
    }
    const cargo = parseCargoSummaryLine(line);
    if (cargo) {
      addSummaryBatch(cargo);
      return;
    }

    // 2. node --test summary lines (accumulate per batch + detect `# cancelled N`)
    const ntTests = /^\s*[#ℹ]\s*tests\s+(\d+)\b/i.exec(line);
    if (ntTests) {
      flushNodeBatch();
      sawNodeTest = true;
      const n = Number(ntTests[1]);
      nodeTests += n;
      curNodeBatch = { tests: n, pass: 0, fail: 0, cancelled: 0, skip: 0 };
      if (n === 0) hasZeroOrAllSkippedBatch = true;
      return;
    }
    const ntPass = /^\s*[#ℹ]\s*pass\s+(\d+)\b/i.exec(line);
    if (ntPass) {
      sawNodeTest = true;
      const n = Number(ntPass[1]);
      nodePass += n;
      curNodeBatch ??= { tests: null, pass: 0, fail: 0, cancelled: 0, skip: 0 };
      curNodeBatch.pass += n;
      return;
    }
    const ntFail = /^\s*[#ℹ]\s*fail\s+(\d+)\b/i.exec(line);
    if (ntFail) {
      sawNodeTest = true;
      const n = Number(ntFail[1]);
      nodeFail += n;
      curNodeBatch ??= { tests: null, pass: 0, fail: 0, cancelled: 0, skip: 0 };
      curNodeBatch.fail += n;
      if (n > 0) hasFailure = true;
      return;
    }
    const ntCancelled = /^\s*[#ℹ]\s*cancelled\s+(\d+)\b/i.exec(line);
    if (ntCancelled) {
      sawNodeTest = true;
      const n = Number(ntCancelled[1]);
      nodeCancelled += n;
      curNodeBatch ??= { tests: null, pass: 0, fail: 0, cancelled: 0, skip: 0 };
      curNodeBatch.cancelled += n;
      if (n > 0) hasFailure = true;
      return;
    }
    const ntSkip = /^\s*[#ℹ]\s*skipped\s+(\d+)\b/i.exec(line);
    if (ntSkip) {
      sawNodeTest = true;
      const n = Number(ntSkip[1]);
      nodeSkip += n;
      curNodeBatch ??= { tests: null, pass: 0, fail: 0, cancelled: 0, skip: 0 };
      curNodeBatch.skip += n;
      return;
    }

    // 3. Python unittest (strictly requires explicit OK / FAILED terminal line after Ran N tests)
    const pyRanMatch = /^\s*Ran\s+(\d+)\s+tests?\s+in\b/i.exec(line);
    if (pyRanMatch) {
      if (pyPendingRan !== null) {
        if (pyPendingRan === 0) hasZeroOrAllSkippedBatch = true;
        else pySawUnterminated = true;
      }
      pyPendingRan = Number(pyRanMatch[1]);
      if (pyPendingRan === 0) hasZeroOrAllSkippedBatch = true;
      return;
    }
    const pyOkMatch = /^\s*OK(?:\s*\(\s*([a-z0-9_=\s,]+)\s*\))?\s*$/.exec(line);
    if (pyOkMatch) {
      const inner = pyOkMatch[1] ?? "";
      const skipped = Number(/\bskipped\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      const unexpectedSuccesses = Number(/\bunexpected\s+successes\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      if (unexpectedSuccesses > 0) hasFailure = true;
      if (pyPendingRan !== null) {
        pyClosedBatches++;
        pyTotal += pyPendingRan;
        pySkipped += skipped;
        pyFailed += unexpectedSuccesses;
        pyPassed += Math.max(0, pyPendingRan - skipped - unexpectedSuccesses);
        if (pyPendingRan === 0 || (pyPendingRan > 0 && skipped >= pyPendingRan && unexpectedSuccesses === 0)) {
          hasZeroOrAllSkippedBatch = true;
        }
        pyPendingRan = null;
      } else if (skipped > 0) {
        pyOrphanSkipped += skipped;
        hasZeroOrAllSkippedBatch = true;
      }
      return;
    }
    const pyFailMatch = /^\s*FAILED\s*\(\s*([^)]+)\s*\)\s*$/.exec(line);
    if (pyFailMatch) {
      const inner = pyFailMatch[1]!;
      const f1 = Number(/\bfailures\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      const f2 = Number(/\berrors\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      const f3 = Number(/\bunexpected\s+successes\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      const skipped = Number(/\bskipped\s*=\s*(\d+)\b/i.exec(inner)?.[1] ?? 0);
      const failCount = Math.max(1, f1 + f2 + f3);
      hasFailure = true;
      pyClosedBatches++;
      if (pyPendingRan !== null) {
        pyTotal += pyPendingRan;
        pyFailed += failCount;
        pySkipped += skipped;
        pyPassed += Math.max(0, pyPendingRan - failCount - skipped);
        pyPendingRan = null;
      } else {
        pyFailed += failCount;
        pySkipped += skipped;
        pyTotal += failCount + skipped;
      }
      return;
    }

    // 4. Go test verbose lines
    if (/^\s*---\s+PASS:\s+/.test(line)) {
      goPass++;
      return;
    }
    if (/^\s*---\s+FAIL:\s+/.test(line)) {
      goFail++;
      hasFailure = true;
      return;
    }
    if (/^\s*---\s+SKIP:\s+/.test(line)) {
      goSkip++;
      return;
    }

    // 5. Playwright / Mocha standalone summary lines
    const pm = parsePlaywrightOrMochaLine(line);
    if (pm) {
      sawPwMocha = true;
      if (pm.passed !== undefined) pwPass += pm.passed;
      if (pm.failed !== undefined) {
        pwFail += pm.failed;
        if (pm.failed > 0) hasFailure = true;
      }
      if (pm.skipped !== undefined) pwSkip += pm.skipped;
      return;
    }

    // 6. JUnit XML tags, attributes & balance verification
    if (/<\/?(?:testsuites?|testcase|failure|error|skipped)\b/i.test(line)) {
      inspectJunitLine(line);
    }

    // Generic "tests: N skipped" with no passed on same line
    if (/^\s*tests\s*:?\s*[1-9]\d*\s+skipped\b/i.test(line) && !/\b[1-9]\d*\s+passed\b/i.test(line)) {
      hasZeroOrAllSkippedBatch = true;
    }
  };

  const resolveAggregatedCounts = (): {
    counts: CountSnapshot | null;
    allSkippedOrZero: boolean;
    unterminated: boolean;
    junitIncomplete: boolean;
  } => {
    flushNodeBatch();

    let hasAny = false;
    let total = 0;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let allSkippedOrZero = false;

    const addBucket = (b: CountSnapshot) => {
      hasAny = true;
      total += b.total;
      passed += b.passed;
      failed += b.failed;
      skipped += b.skipped;
    };

    if (summaryBatches > 0) {
      addBucket({ total: summaryTotal, passed: summaryPassed, failed: summaryFailed, skipped: summarySkipped });
    }
    if (pyClosedBatches > 0) {
      addBucket({ total: pyTotal, passed: pyPassed, failed: pyFailed, skipped: pySkipped });
    } else if (pyOrphanSkipped > 0) {
      addBucket({ total: pyOrphanSkipped, passed: 0, failed: 0, skipped: pyOrphanSkipped });
      allSkippedOrZero = true;
    }
    if (sawNodeTest) {
      const nFailed = nodeFail + nodeCancelled;
      const t = nodeTests > 0 ? nodeTests : nodePass + nFailed + nodeSkip;
      addBucket({ total: t, passed: nodePass, failed: nFailed, skipped: nodeSkip });
    }
    if (sawPwMocha) {
      if (pwPass === 0 && pwFail === 0 && pwSkip > 0) hasZeroOrAllSkippedBatch = true;
      addBucket({ total: pwPass + pwFail + pwSkip, passed: pwPass, failed: pwFail, skipped: pwSkip });
    }
    if (goPass > 0 || goFail > 0 || goSkip > 0) {
      if (goPass === 0 && goFail === 0 && goSkip > 0) hasZeroOrAllSkippedBatch = true;
      addBucket({ total: goPass + goFail + goSkip, passed: goPass, failed: goFail, skipped: goSkip });
    }

    const junitIncomplete =
      sawJunit &&
      (junitTruncatedTag ||
        junitRootOpen !== junitRootClose ||
        junitSuiteOpen !== junitSuiteClose ||
        junitCaseOpen !== junitCaseClose);

    if (sawJunit) {
      const jTotal = Math.max(junitRootTests, junitSuiteTests, junitCaseTags);
      const jFailed = Math.max(
        junitRootFailures + junitRootErrors,
        junitSuiteFailures + junitSuiteErrors,
        junitFailureTags + junitErrorTags,
      );
      const jSkipped = Math.max(junitRootSkipped, junitSuiteSkipped, junitSkippedTags);
      const jPassed = Math.max(0, jTotal - jFailed - jSkipped);
      if (jTotal > 0 || jFailed > 0 || jSkipped > 0 || junitZeroAttr) {
        addBucket({ total: jTotal, passed: jPassed, failed: jFailed, skipped: jSkipped });
        if ((jTotal === 0 && junitZeroAttr) || (jTotal > 0 && jFailed === 0 && jSkipped >= jTotal)) {
          allSkippedOrZero = true;
        }
      }
    }

    const unterminated = pySawUnterminated || (pyPendingRan !== null && pyPendingRan > 0);
    if (!hasAny) {
      if (pyPendingRan === 0) {
        return {
          counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
          allSkippedOrZero: true,
          unterminated: false,
          junitIncomplete,
        };
      }
      return { counts: null, allSkippedOrZero: false, unterminated, junitIncomplete };
    }

    const bucketZeroOrAllSkipped = total === 0 || (passed === 0 && failed === 0 && skipped > 0);
    return {
      counts: { total, passed, failed, skipped },
      allSkippedOrZero: allSkippedOrZero || bucketZeroOrAllSkipped,
      unterminated,
      junitIncomplete,
    };
  };

  return {
    push(chunk: string): void {
      if (!chunk) return;
      lineBuffer += chunk;
      let nl = lineBuffer.indexOf("\n");
      while (nl >= 0) {
        processLine(lineBuffer.slice(0, nl));
        lineBuffer = lineBuffer.slice(nl + 1);
        nl = lineBuffer.indexOf("\n");
      }
      if (lineBuffer.length > 64 * 1024) {
        processLine(lineBuffer.slice(0, 32 * 1024));
        lineBuffer = lineBuffer.slice(32 * 1024);
      }
    },

    finish(opts: VerifyOutputFinishOptions): VerifyOutputParseResult {
      if (lineBuffer) {
        processLine(lineBuffer);
        lineBuffer = "";
      }

      const { counts, allSkippedOrZero, unterminated, junitIncomplete } = resolveAggregatedCounts();
      const testCount = counts?.total ?? null;
      const passedCount = counts?.passed ?? null;
      const failedCount = counts?.failed ?? null;
      const skippedCount = counts?.skipped ?? null;

      if (opts.spawnError || opts.timedOut) {
        return {
          testCount,
          passedCount,
          failedCount,
          skippedCount,
          zeroTestGuard: opts.kind === "test" ? "ok" : "not_applicable",
          status: "error",
          evidenceComplete: false,
        };
      }

      if (opts.kind === "check") {
        return {
          testCount,
          passedCount,
          failedCount,
          skippedCount,
          zeroTestGuard: "not_applicable",
          status: opts.exitCode === 0 ? "pass" : "fail",
          evidenceComplete: true,
        };
      }

      // kind === "test"
      const hasConfirmedFailure = hasFailure || (failedCount !== null && failedCount > 0);
      const isZeroOrAllSkipped = !hasConfirmedFailure && (hasZeroOrAllSkippedBatch || allSkippedOrZero);
      const incompleteStructure = unterminated || junitIncomplete;

      // 1. Any non-zero exit code OR any parsed failure/cancellation MUST fail!
      if (opts.exitCode !== 0 || hasConfirmedFailure) {
        return {
          testCount,
          passedCount,
          failedCount: hasConfirmedFailure ? Math.max(1, failedCount ?? 1) : failedCount,
          skippedCount,
          zeroTestGuard: isZeroOrAllSkipped ? "zero_tests_blocked" : "ok",
          status: "fail",
          evidenceComplete: !incompleteStructure,
        };
      }

      // 2. Truncated/unclosed XML or unterminated unittest batch -> incomplete_evidence (never pass!)
      if (incompleteStructure) {
        return {
          testCount,
          passedCount: unterminated ? null : passedCount,
          failedCount,
          skippedCount,
          zeroTestGuard: isZeroOrAllSkipped ? "zero_tests_blocked" : "ok",
          status: "incomplete_evidence",
          evidenceComplete: false,
        };
      }

      // 3. Any batch with 0 tests or all skipped -> zero_tests_fail (cannot be washed out by later passing batch!)
      if (isZeroOrAllSkipped) {
        return {
          testCount: testCount ?? 0,
          passedCount: passedCount ?? 0,
          failedCount: failedCount ?? 0,
          skippedCount: skippedCount ?? 0,
          zeroTestGuard: "zero_tests_blocked",
          status: "zero_tests_fail",
          evidenceComplete: false,
        };
      }

      // 4. Exit 0 without positive passed evidence -> incomplete_evidence
      if (!sawAnyText || passedCount === null || passedCount <= 0) {
        return {
          testCount,
          passedCount,
          failedCount,
          skippedCount,
          zeroTestGuard: "ok",
          status: "incomplete_evidence",
          evidenceComplete: false,
        };
      }

      return {
        testCount: testCount ?? passedCount + (skippedCount ?? 0),
        passedCount,
        failedCount: failedCount ?? 0,
        skippedCount: skippedCount ?? 0,
        zeroTestGuard: "ok",
        status: "pass",
        evidenceComplete: true,
      };
    },
  };
}

export function parseVerifyOutput(output: string, opts: VerifyOutputFinishOptions): VerifyOutputParseResult {
  const parser = createVerifyOutputParser();
  parser.push(output);
  return parser.finish(opts);
}
