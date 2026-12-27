import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";

const tempDirs: string[] = [];

function makeFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v028-s4-arch-"));
  tempDirs.push(dir);
  for (const sub of [
    "src/shared",
    "src/infra",
    "src/kernel",
    "src/account-gateway",
    "src/renderer/store",
    "src/renderer/components",
    "scripts",
  ]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, "src/shared/protocol.ts"), "export const PROTOCOL_VERSION = 1;\n");
  fs.copyFileSync(
    path.resolve(process.cwd(), "src/shared/renewalOwnership.ts"),
    path.join(dir, "src/shared/renewalOwnership.ts"),
  );
  fs.writeFileSync(
    path.join(dir, "src/kernel/db.ts"),
    [
      "export const CURRENT_DB_SCHEMA_VERSION = 1;",
      ...Array.from({ length: 8 }, (_, i) => `CREATE TABLE IF NOT EXISTS t${i}(id TEXT);`),
    ].join("\n") + "\n",
  );
  return dir;
}

function makeLines(count: number): string {
  return Array.from({ length: count }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.2.8-S4 verify:arch 22-rule ratchet", () => {
  it("passes all 22 rules on the real repository", () => {
    const result = runVerifyArch(process.cwd(), []);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    // [旧预期：35 条 → 新预期：36 条 → 依据：第 3 波 W3-B 新增 unified-config-single-writer 单写边界门禁]
    expect(result.rules).toHaveLength(36);
    expect(result.rules).toEqual([
      "l0",
      "l1",
      "l2",
      "l3-gateway",
      "l3-kernel",
      "l4-renderer",
      "l4-shells",
      "scripts",
      "legacy-paths",
      "cycles",
      "redlines",
      "no-voice",
      "single-secret-box",
      "single-alert-engine",
      "no-first-run-prepare",
      "no-new-empty-catch",
      "no-unguarded-exec-or-open",
      "single-sensitive-and-auth-gate",
      "protocol-schema-ssot",
      "file-size-ratchet",
      "single-writer-boundaries",
      "unified-config-single-writer",
      "no-private-hardcoding",
      "capability-spec-executors",
      "capability-live-modules",
      "single-model-curation",
      "fe-ui-layer",
      "fe-store-layer",
      "fe-widgets-layer",
      "fe-no-sibling-features",
      "fe-no-html5-draggable",
      "fe-no-nested-max-h-scroll",
      "single-bot-chat-controller",
      "capability-exposure-consistency",
      "dynamic-mutation-contract",
      "upgrade-artifact-consistency",
    ]);
  });

  it("single-secret-box: blocks createCipheriv/createDecipheriv outside src/infra/secretBox.ts and allows it inside", () => {
    const repo = makeFixtureRepo();
    expect(runVerifyArch(repo, []).ok).toBe(true);

    // RED: createCipheriv in src/kernel/badCipher.ts
    const badCipher = path.join(repo, "src/kernel/badCipher.ts");
    fs.writeFileSync(
      badCipher,
      'import { createCipheriv } from "node:crypto";\nexport function seal(k: Buffer, iv: Buffer) { return createCipheriv("aes-256-gcm", k, iv); }\n',
    );
    const redCipher = runVerifyArch(repo, ["--only=single-secret-box"]);
    expect(redCipher.ok).toBe(false);
    expect(redCipher.violations.some((v: { rule: string }) => v.rule === "single-secret-box")).toBe(true);

    // RED: createDecipheriv outside secretBox.ts
    fs.writeFileSync(
      badCipher,
      'import { createDecipheriv } from "node:crypto";\nexport function open(k: Buffer, iv: Buffer) { return createDecipheriv("aes-256-gcm", k, iv); }\n',
    );
    const redDecipher = runVerifyArch(repo, ["--only=single-secret-box"]);
    expect(redDecipher.ok).toBe(false);
    expect(redDecipher.violations.some((v: { rule: string }) => v.rule === "single-secret-box")).toBe(true);

    // Comments mentioning createCipheriv must not false-positive
    fs.writeFileSync(badCipher, "// Do not call createCipheriv or createDecipheriv directly\nexport const ok = true;\n");
    expect(runVerifyArch(repo, ["--only=single-secret-box"]).ok).toBe(true);
    fs.rmSync(badCipher);

    // GREEN: moving cipher usage into src/infra/secretBox.ts
    const secretBox = path.join(repo, "src/infra/secretBox.ts");
    fs.writeFileSync(
      secretBox,
      'import { createCipheriv, createDecipheriv } from "node:crypto";\nexport { createCipheriv, createDecipheriv };\n',
    );
    expect(runVerifyArch(repo, ["--only=single-secret-box"]).ok).toBe(true);
  });

  it("single-alert-engine: forbids alertDedupe file, alertDedupe refs, and TODO_SNOOZE_STORAGE_KEY", () => {
    const repo = makeFixtureRepo();

    // RED -> GREEN: TODO_SNOOZE_STORAGE_KEY in src/renderer/bad.ts
    const rendererBad = path.join(repo, "src/renderer/bad.ts");
    fs.writeFileSync(rendererBad, 'export const KEY = "TODO_SNOOZE_STORAGE_KEY";\n');
    const redSnooze = runVerifyArch(repo, ["--only=single-alert-engine"]);
    expect(redSnooze.ok).toBe(false);
    expect(redSnooze.violations[0].rule).toBe("single-alert-engine");
    fs.rmSync(rendererBad);
    expect(runVerifyArch(repo, ["--only=single-alert-engine"]).ok).toBe(true);

    // RED -> GREEN: alertDedupe reference in src/kernel/bad.ts
    const kernelBad = path.join(repo, "src/kernel/bad.ts");
    fs.writeFileSync(kernelBad, 'export const legacy = "alertDedupe";\n');
    const redRef = runVerifyArch(repo, ["--only=single-alert-engine"]);
    expect(redRef.ok).toBe(false);
    expect(redRef.violations[0].rule).toBe("single-alert-engine");
    fs.rmSync(kernelBad);
    expect(runVerifyArch(repo, ["--only=single-alert-engine"]).ok).toBe(true);

    // RED -> GREEN: src/kernel/evolution/alertDedupe.ts existence
    const evoDir = path.join(repo, "src/kernel/evolution");
    fs.mkdirSync(evoDir, { recursive: true });
    const dedupeFile = path.join(evoDir, "alertDedupe.ts");
    fs.writeFileSync(dedupeFile, "export const x = 1;\n");
    const redFile = runVerifyArch(repo, ["--only=single-alert-engine"]);
    expect(redFile.ok).toBe(false);
    expect(redFile.violations[0].rule).toBe("single-alert-engine");
    fs.rmSync(dedupeFile);
    expect(runVerifyArch(repo, ["--only=single-alert-engine"]).ok).toBe(true);

    // RED -> GREEN: non-harness script referencing alertDedupe
    const badScript = path.join(repo, "scripts/bad-alert.mjs");
    fs.writeFileSync(badScript, 'console.log("alertDedupe");\n');
    expect(runVerifyArch(repo, ["--only=single-alert-engine"]).ok).toBe(false);
    fs.rmSync(badScript);
    expect(runVerifyArch(repo, ["--only=single-alert-engine"]).ok).toBe(true);
  });

  it("no-first-run-prepare: forbids prepareConfigOptions, prepare-first-run-config, and config-options/prepare", () => {
    const repo = makeFixtureRepo();
    const cases: Array<{ rel: string; snippet: string }> = [
      { rel: "src/kernel/badPrepare.ts", snippet: "export function prepareConfigOptions() { return []; }\n" },
      { rel: "src/renderer/badPrepare.ts", snippet: 'export const cmd = "prepare-first-run-config";\n' },
      { rel: "scripts/bad-prepare.mjs", snippet: 'export const url = "/api/config-options/prepare";\n' },
    ];

    for (const c of cases) {
      const target = path.join(repo, c.rel);
      fs.writeFileSync(target, c.snippet);
      const red = runVerifyArch(repo, ["--only=no-first-run-prepare"]);
      expect(red.ok).toBe(false);
      expect(red.violations[0].rule).toBe("no-first-run-prepare");

      fs.rmSync(target);
      expect(runVerifyArch(repo, ["--only=no-first-run-prepare"]).ok).toBe(true);
    }
  });

  it("no-new-empty-catch: rejects new empty promise catches in L2/L3 and passes when handled", () => {
    const repo = makeFixtureRepo();
    const badFile = path.join(repo, "src/kernel/bad.ts");

    // RED: bare .catch(() => {})
    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch(() => {}); }\n");
    const redBare = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redBare.ok).toBe(false);
    expect(redBare.violations[0].rule).toBe("no-new-empty-catch");

    // RED: comment-only .catch((_err) => { /* ignore */ }) caught via comment-stripped scanner
    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch((_err) => { /* ignore */ }); }\n");
    const redCommentOnly = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redCommentOnly.ok).toBe(false);
    expect(redCommentOnly.violations[0].rule).toBe("no-new-empty-catch");

    // RED: TypeScript-annotated arrow parameter .catch((_e: unknown) => {}) and .catch((err: Error) => {})
    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch((_e: unknown) => {}); }\n");
    const redTypedArrow = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redTypedArrow.ok).toBe(false);
    expect(redTypedArrow.violations[0].rule).toBe("no-new-empty-catch");

    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch((err: Error) => {}); }\n");
    const redTypedErr = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redTypedErr.ok).toBe(false);
    expect(redTypedErr.violations[0].rule).toBe("no-new-empty-catch");

    // RED: anonymous empty function expressions .catch(function () {}) and .catch(function (_e: unknown) {})
    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch(function () {}); }\n");
    const redAnonFn = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redAnonFn.ok).toBe(false);
    expect(redAnonFn.violations[0].rule).toBe("no-new-empty-catch");

    fs.writeFileSync(badFile, "export async function run(p: Promise<void>) { await p.catch(function (_e: unknown) {}); }\n");
    const redTypedAnonFn = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redTypedAnonFn.ok).toBe(false);
    expect(redTypedAnonFn.violations[0].rule).toBe("no-new-empty-catch");

    // GREEN: error handled in catch body (including typed arrow and anonymous function)
    fs.writeFileSync(
      badFile,
      "function log(_e: unknown) {}\nexport async function run(p: Promise<void>) { await p.catch((err: unknown) => { log(err); }); await p.catch(function (err: unknown) { log(err); }); }\n",
    );
    expect(runVerifyArch(repo, ["--only=no-new-empty-catch"]).ok).toBe(true);

    // RED -> GREEN: exceeding a grandfathered L3 file ceiling (kernel/acpEngine.ts ceiling is 1)
    const acpFile = path.join(repo, "src/kernel/acpEngine.ts");
    fs.writeFileSync(
      acpFile,
      "export async function run(p: Promise<void>) { await p.catch(() => {}); await p.catch(() => {}); }\n",
    );
    expect(runVerifyArch(repo, ["--only=no-new-empty-catch"]).ok).toBe(false);
    fs.writeFileSync(acpFile, "export async function run(p: Promise<void>) { await p.catch(() => {}); }\n");
    expect(runVerifyArch(repo, ["--only=no-new-empty-catch"]).ok).toBe(true);
  });

  it("file-size-ratchet: enforces core split ceilings, grandfathered ceilings, and 1200-line new-file ceiling", () => {
    const repo = makeFixtureRepo();

    const ceilingCases: Array<{ rel: string; ceiling: number }> = [
      { rel: "src/kernel/acpEngine.ts", ceiling: 900 },
      { rel: "src/renderer/store/workbenchStore.ts", ceiling: 600 },
      { rel: "src/account-gateway/server.ts", ceiling: 800 },
      { rel: "src/renderer/store/unifiedInbox.ts", ceiling: 200 },
      { rel: "src/kernel/brandNewMonolith.ts", ceiling: 1200 },
      { rel: "src/renderer/App.tsx", ceiling: 1200 },
    ];

    for (const c of ceilingCases) {
      const target = path.join(repo, c.rel);

      // RED: ceiling + 1 lines
      fs.writeFileSync(target, makeLines(c.ceiling + 1));
      const red = runVerifyArch(repo, ["--only=file-size-ratchet"]);
      expect(red.ok).toBe(false);
      expect(red.violations[0].rule).toBe("file-size-ratchet");

      // GREEN: exact ceiling lines
      fs.writeFileSync(target, makeLines(c.ceiling));
      const green = runVerifyArch(repo, ["--only=file-size-ratchet"]);
      expect(green.ok).toBe(true);

      fs.rmSync(target);
    }
  });
});
