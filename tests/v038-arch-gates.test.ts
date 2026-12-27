import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";
import {
  EMPTY_CATCH_BASELINE_TOTAL,
  EMPTY_CATCH_FILE_CEILINGS,
  EMPTY_CATCH_L2_L3_DIRS,
  EMPTY_CATCH_L4_DIRS,
  EMPTY_CATCH_RE,
  EMPTY_TRY_CATCH_BASELINE_TOTAL,
  EMPTY_TRY_CATCH_FILE_CEILINGS,
  EMPTY_TRY_CATCH_RE,
  L4_EMPTY_CATCH_BASELINE_TOTAL,
  L4_EMPTY_CATCH_FILE_CEILINGS,
  L4_EMPTY_TRY_CATCH_BASELINE_TOTAL,
  L4_EMPTY_TRY_CATCH_FILE_CEILINGS,
  // @ts-expect-error verify-arch-empty-catch-baselines.mjs is an untyped ESM script
} from "../scripts/verify-arch-empty-catch-baselines.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function makeFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v038-arch-gates-"));
  tempDirs.push(dir);
  for (const sub of [
    "src/shared",
    "src/infra",
    "src/kernel/agent",
    "src/kernel/modules",
    "src/kernel/upgrade",
    "src/account-gateway",
    "src/main",
    "src/cli",
    "src/mcp",
    "src/bridge",
    "src/renderer/ui",
    "src/renderer/store",
    "src/renderer/widgets/AppShell",
    "src/renderer/features/chat",
    "build",
    "scripts",
  ]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, "src/shared/protocol.ts"), "export const PROTOCOL_VERSION = 1;\n");
  fs.copyFileSync(
    path.resolve(REPO_ROOT, "src/shared/renewalOwnership.ts"),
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

function writeRel(repo: string, rel: string, content: string): string {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function hasRule(res: { violations: Array<{ rule: string; detail: string }> }, rule: string, detailMatch?: RegExp): boolean {
  return res.violations.some((v) => v.rule === rule && (!detailMatch || detailMatch.test(v.detail)));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.8 verify:arch Wave 2 business-contract gates (RED -> GREEN)", () => {
  it("real repository passes all 35 verify:arch rules with 0 violations and exact zero-slack empty-catch baselines", () => {
    const res = runVerifyArch(REPO_ROOT, []);
    expect(res.ok, JSON.stringify(res.violations, null, 2)).toBe(true);
    expect(res.violations).toEqual([]);
    // [旧预期：35 条 → 新预期：36 条 → 依据：第 3 波 W3-B 新增 unified-config-single-writer 单写边界门禁]
    expect(res.rules).toHaveLength(36);

    const sumMap = (m: Map<string, number>) => [...m.values()].reduce((acc, n) => acc + n, 0);
    expect(sumMap(EMPTY_CATCH_FILE_CEILINGS)).toBe(EMPTY_CATCH_BASELINE_TOTAL);
    expect(sumMap(EMPTY_TRY_CATCH_FILE_CEILINGS)).toBe(EMPTY_TRY_CATCH_BASELINE_TOTAL);
    expect(sumMap(L4_EMPTY_CATCH_FILE_CEILINGS)).toBe(L4_EMPTY_CATCH_BASELINE_TOTAL);
    expect(sumMap(L4_EMPTY_TRY_CATCH_FILE_CEILINGS)).toBe(L4_EMPTY_TRY_CATCH_BASELINE_TOTAL);

    // Ensure baseline ratchets have ZERO slack against actual repository counts
    expect(EMPTY_CATCH_L2_L3_DIRS.has("kernel")).toBe(true);
    expect(EMPTY_CATCH_L4_DIRS.has("renderer")).toBe(true);
    expect(EMPTY_CATCH_RE.global).toBe(true);
    expect(EMPTY_TRY_CATCH_RE.global).toBe(true);
  });

  it("1. single-bot-chat-controller: guards App/SpotlightApp entry boundaries, forbids hand-built reset URLs, post-send permission edits, and Spotlight localStorage", () => {
    const repo = makeFixtureRepo();

    // Clean baseline with legitimate entry imports (features/, widgets/, store/, ui/)
    writeRel(repo, "src/renderer/ui/index.ts", "export const Btn = () => null;\n");
    writeRel(repo, "src/renderer/store/useBotChatController.ts", 'export const resetUrl = (id: string) => `/api/bots/${id}/reset`;\nexport const useBotChatController = () => ({});\n');
    writeRel(repo, "src/renderer/store/workbenchStore.ts", "export const updateThreadPermissionMode = () => {};\n");
    writeRel(repo, "src/renderer/widgets/AppShell/BotShortcut.tsx", 'import { useBotChatController } from "../../store/useBotChatController";\nexport const BotShortcut = () => useBotChatController();\n');
    writeRel(repo, "src/renderer/features/chat/BotDraftChatView.tsx", 'import { useBotChatController } from "../../store/useBotChatController";\nexport const BotDraftChatView = () => useBotChatController();\n');
    const appFile = writeRel(
      repo,
      "src/renderer/App.tsx",
      [
        'import { Btn } from "./ui";',
        'import { BotShortcut } from "./widgets/AppShell/BotShortcut";',
        'import { BotDraftChatView } from "./features/chat/BotDraftChatView";',
        'import { updateThreadPermissionMode } from "./store/workbenchStore";',
        "export const App = () => [Btn, BotShortcut, BotDraftChatView, updateThreadPermissionMode];",
      ].join("\n") + "\n",
    );
    const spotlightFile = writeRel(
      repo,
      "src/renderer/SpotlightApp.tsx",
      [
        'import { Btn } from "./ui";',
        'import { useBotChatController } from "./store/useBotChatController";',
        "export const SpotlightApp = () => [Btn, useBotChatController()];",
      ].join("\n") + "\n",
    );

    expect(runVerifyArch(repo, ["--only=single-bot-chat-controller,fe-no-nested-max-h-scroll"]).ok).toBe(true);

    // RED -> GREEN (a): SpotlightApp importing forbidden renderer/mascot or legacy renderer/components
    writeRel(repo, "src/renderer/mascot/MascotApp.tsx", "export const MascotApp = () => null;\n");
    fs.writeFileSync(spotlightFile, 'import { MascotApp } from "./mascot/MascotApp";\nexport const SpotlightApp = () => MascotApp;\n');
    const redMascotImport = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
    expect(redMascotImport.ok).toBe(false);
    expect(hasRule(redMascotImport, "single-bot-chat-controller", /mascot/)).toBe(true);

    // RED -> GREEN (b): SpotlightApp & App nested scroll traps caught by both single-bot-chat-controller and fe-no-nested-max-h-scroll
    fs.writeFileSync(spotlightFile, 'export const SpotlightApp = () => <div className="max-h-[360px] overflow-y-auto" />;\n');
    expect(hasRule(runVerifyArch(repo, ["--only=single-bot-chat-controller"]), "single-bot-chat-controller", /nested scroll trap/)).toBe(true);
    expect(hasRule(runVerifyArch(repo, ["--only=fe-no-nested-max-h-scroll"]), "fe-no-nested-max-h-scroll", /nested scroll trap/)).toBe(true);
    fs.writeFileSync(spotlightFile, 'import { Btn } from "./ui";\nexport const SpotlightApp = () => Btn;\n');

    fs.writeFileSync(appFile, 'export const App = () => <div className="max-h-[420px] overflow-auto" />;\n');
    expect(hasRule(runVerifyArch(repo, ["--only=fe-no-nested-max-h-scroll"]), "fe-no-nested-max-h-scroll", /nested scroll trap/)).toBe(true);
    fs.writeFileSync(appFile, 'import { Btn } from "./ui";\nexport const App = () => Btn;\n');

    // RED -> GREEN (c): Hand-built /api/bots/.../reset URL (template literal & string concat) in renderer UI
    const rogueUi = writeRel(
      repo,
      "src/renderer/widgets/AppShell/RogueReset.tsx",
      "export const reset = (id: string) => fetch(`/api/bots/${encodeURIComponent(id)}/reset`, { method: 'POST' });\n",
    );
    const redResetTpl = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
    expect(redResetTpl.ok).toBe(false);
    expect(hasRule(redResetTpl, "single-bot-chat-controller", /\/api\/bots\/\.\.\.\/reset/)).toBe(true);

    fs.writeFileSync(rogueUi, 'export const reset = (id: string) => fetch("/api/bots/" + id + "/reset");\n');
    const redResetConcat = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
    expect(redResetConcat.ok).toBe(false);
    expect(hasRule(redResetConcat, "single-bot-chat-controller", /\/api\/bots\/\.\.\.\/reset/)).toBe(true);

    // Comments mentioning /api/bots/.../reset must not false-positive
    fs.writeFileSync(rogueUi, "// Never build /api/bots/:id/reset manually\nexport const ok = true;\n");
    expect(runVerifyArch(repo, ["--only=single-bot-chat-controller"]).ok).toBe(true);
    fs.rmSync(rogueUi);

    // RED -> GREEN (d): Post-send updateThreadPermissionMode forbidden in SpotlightApp / BotShortcut / BotDraftChatView
    for (const shellRel of [
      "src/renderer/SpotlightApp.tsx",
      "src/renderer/widgets/AppShell/BotShortcut.tsx",
      "src/renderer/features/chat/BotDraftChatView.tsx",
    ]) {
      const abs = path.join(repo, shellRel);
      const orig = fs.readFileSync(abs, "utf8");
      fs.writeFileSync(abs, `${orig}\nexport const bad = (fn: typeof updateThreadPermissionMode) => updateThreadPermissionMode();\n`);
      const redPerm = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
      expect(redPerm.ok, `${shellRel} calling updateThreadPermissionMode must fail`).toBe(false);
      expect(hasRule(redPerm, "single-bot-chat-controller", /updateThreadPermissionMode/)).toBe(true);
      fs.writeFileSync(abs, orig);
    }

    // RED -> GREEN (e): SpotlightApp.tsx must not use localStorage (or persistedState)
    fs.writeFileSync(
      spotlightFile,
      'export function SpotlightApp() { return localStorage.getItem("syn-mascot-bound-bot"); }\n',
    );
    const redLocalStorage = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
    expect(redLocalStorage.ok).toBe(false);
    expect(hasRule(redLocalStorage, "single-bot-chat-controller", /localStorage/)).toBe(true);

    fs.writeFileSync(
      spotlightFile,
      'export function SpotlightApp() { return writePersisted("syn-mascot-bound-bot", "n1:b1"); }\n',
    );
    const redPersisted = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
    expect(redPersisted.ok).toBe(false);
    expect(hasRule(redPersisted, "single-bot-chat-controller", /writePersisted/)).toBe(true);

    // RED -> GREEN (f): #20 mutation anti-bypass — optional chaining & direct resetBot / sendBotMessage / split reset URLs
    const bypassCases: Array<{ file: string; code: string; expectRe: RegExp }> = [
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (n: string) => governanceClient(n)?.sendBotMessage("b1", { text: "hi" });\n',
        expectRe: /sendBotMessage/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (c: any) => c?.sendBotMessage?.("b1");\n',
        expectRe: /sendBotMessage/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (c: any) => c?.["submitBotMessage"]?.("b1");\n',
        expectRe: /submitBotMessage/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (remote: any) => remote?.resetBot("b1");\n',
        expectRe: /resetBot/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (remote: any) => remote.resetBot?.("b1");\n',
        expectRe: /resetBot/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (remote: any) => remote?.["resetBot"]?.("b1");\n',
        expectRe: /resetBot/,
      },
      {
        file: spotlightFile,
        code: 'export const SpotlightApp = (id: string) => { const base = "/api/bots"; return fetch(base + "/" + id + "/reset"); };\n',
        expectRe: /\/api\/bots\/\.\.\.\/reset/,
      },
    ];
    for (const tc of bypassCases) {
      fs.writeFileSync(tc.file, tc.code);
      const redBypass = runVerifyArch(repo, ["--only=single-bot-chat-controller"]);
      expect(redBypass.ok, `mutation must fail: ${tc.code.trim()}`).toBe(false);
      expect(hasRule(redBypass, "single-bot-chat-controller", tc.expectRe)).toBe(true);
    }

    // Restore GREEN
    fs.writeFileSync(
      spotlightFile,
      "// Sole source of truth: main-process mascot-state.json (never localStorage).\nexport const SpotlightApp = () => null;\n",
    );
    expect(runVerifyArch(repo, ["--only=single-bot-chat-controller"]).ok).toBe(true);
  });

  it("2. capability-exposure-consistency: checks toolCheatSheet <-> CORE_MCP_TOOL_NAMES <-> capabilitySpecs <-> synHubLocalBridge", () => {
    const repo = makeFixtureRepo();
    const cheatSheet = writeRel(
      repo,
      "src/kernel/agent/toolCheatSheet.ts",
      [
        "export function build(hasBuiltinSyn: boolean) {",
        "  const lines: string[] = [];",
        "  if (hasBuiltinSyn) {",
        '    lines.push("- **Syn 内置核心（`syn`）**：`kb_search`/`browser_inspect`/`browser_act`");',
        "  }",
        "  return lines.join('\\n');",
        "}",
      ].join("\n") + "\n",
    );
    const mcpServer = writeRel(
      repo,
      "src/mcp/synMcpServer.ts",
      'export const CORE_MCP_TOOL_NAMES = ["kb_search", "browser_inspect", "browser_act"] as const;\n',
    );
    const specs = writeRel(
      repo,
      "src/shared/capabilitySpecs.ts",
      [
        'defineSpec("kb_search", {});',
        'defineSpec("browser_inspect", {});',
        'defineSpec("browser_act", {});',
      ].join("\n") + "\n",
    );
    const hubBridge = writeRel(
      repo,
      "src/account-gateway/synHubLocalBridge.ts",
      [
        'export const EXCLUDED_SYN_LOCAL_CAPABILITIES = new Set(["browser_inspect", "browser_act", "issue_token", "steer_thread"]);',
        'export function isCapabilityEligibleForSynLocal(id: string) { if (id.startsWith("browser_")) return false; return !EXCLUDED_SYN_LOCAL_CAPABILITIES.has(id); }',
      ].join("\n") + "\n",
    );

    expect(runVerifyArch(repo, ["--only=capability-exposure-consistency"]).ok).toBe(true);

    // RED 1 -> GREEN: browser_act dropped from CORE_MCP_TOOL_NAMES while advertised & excluded from syn-local (exact v0.3.8 black hole)
    fs.writeFileSync(mcpServer, 'export const CORE_MCP_TOOL_NAMES = ["kb_search", "browser_inspect"] as const;\n');
    const redMissingCore = runVerifyArch(repo, ["--only=capability-exposure-consistency"]);
    expect(redMissingCore.ok).toBe(false);
    expect(hasRule(redMissingCore, "capability-exposure-consistency", /browser_act/)).toBe(true);
    fs.writeFileSync(mcpServer, 'export const CORE_MCP_TOOL_NAMES = ["kb_search", "browser_inspect", "browser_act"] as const;\n');
    expect(runVerifyArch(repo, ["--only=capability-exposure-consistency"]).ok).toBe(true);

    // RED 2 -> GREEN: advertised direct syn tool missing from offline capabilitySpecs.ts
    fs.writeFileSync(specs, 'defineSpec("kb_search", {});\ndefineSpec("browser_inspect", {});\n');
    const redMissingSpec = runVerifyArch(repo, ["--only=capability-exposure-consistency"]);
    expect(redMissingSpec.ok).toBe(false);
    expect(hasRule(redMissingSpec, "capability-exposure-consistency", /capabilitySpecs\.ts/)).toBe(true);
    fs.writeFileSync(specs, 'defineSpec("kb_search", {});\ndefineSpec("browser_inspect", {});\ndefineSpec("browser_act", {});\n');
    expect(runVerifyArch(repo, ["--only=capability-exposure-consistency"]).ok).toBe(true);

    // RED 3 -> GREEN: undocumented business tool excluded from syn-local without being in CORE_MCP_TOOL_NAMES
    fs.writeFileSync(
      hubBridge,
      [
        'export const EXCLUDED_SYN_LOCAL_CAPABILITIES = new Set(["browser_inspect", "browser_act", "ops_devices"]);',
        'export function isCapabilityEligibleForSynLocal(id: string) { if (id.startsWith("browser_")) return false; return !EXCLUDED_SYN_LOCAL_CAPABILITIES.has(id); }',
      ].join("\n") + "\n",
    );
    const redBlackHole = runVerifyArch(repo, ["--only=capability-exposure-consistency"]);
    expect(redBlackHole.ok).toBe(false);
    expect(hasRule(redBlackHole, "capability-exposure-consistency", /ops_devices/)).toBe(true);
    fs.writeFileSync(
      hubBridge,
      [
        'export const EXCLUDED_SYN_LOCAL_CAPABILITIES = new Set(["browser_inspect", "browser_act", "issue_token"]);',
        'export function isCapabilityEligibleForSynLocal(id: string) { if (id.startsWith("browser_")) return false; return !EXCLUDED_SYN_LOCAL_CAPABILITIES.has(id); }',
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=capability-exposure-consistency"]).ok).toBe(true);

    // RED 4 -> GREEN: new browser_* spec excluded by startsWith("browser_") filter without CORE_MCP_TOOL_NAMES entry
    fs.writeFileSync(
      specs,
      'defineSpec("kb_search", {});\ndefineSpec("browser_inspect", {});\ndefineSpec("browser_act", {});\ndefineSpec("browser_tabs", {});\n',
    );
    const redBrowserPrefix = runVerifyArch(repo, ["--only=capability-exposure-consistency"]);
    expect(redBrowserPrefix.ok).toBe(false);
    expect(hasRule(redBrowserPrefix, "capability-exposure-consistency", /browser_tabs/)).toBe(true);
    fs.writeFileSync(specs, 'defineSpec("kb_search", {});\ndefineSpec("browser_inspect", {});\ndefineSpec("browser_act", {});\n');

    // RED 5 -> GREEN: cheat sheet adds direct tool not in CORE_MCP_TOOL_NAMES
    fs.writeFileSync(
      cheatSheet,
      'export const s = "- **Syn 内置核心（`syn`）**：`kb_search`/`unregistered_tool`";\n',
    );
    const redCheat = runVerifyArch(repo, ["--only=capability-exposure-consistency"]);
    expect(redCheat.ok).toBe(false);
    expect(hasRule(redCheat, "capability-exposure-consistency", /unregistered_tool/)).toBe(true);
    fs.writeFileSync(
      cheatSheet,
      'export const s = "- **Syn 内置核心（`syn`）**：`kb_search`/`browser_inspect`/`browser_act`";\n',
    );
    expect(runVerifyArch(repo, ["--only=capability-exposure-consistency"]).ok).toBe(true);
  });

  it("3. dynamic-mutation-contract: forbids mutating: false on inline and SHARED_CAPABILITY_SPECS capabilities with dynamic isMutating", () => {
    const repo = makeFixtureRepo();
    const specs = writeRel(
      repo,
      "src/shared/capabilitySpecs.ts",
      'defineSpec("g4_call", {}, { moduleId: "machines", permission: "normal", mutating: true });\n',
    );
    const fleet = writeRel(
      repo,
      "src/kernel/upgrade/fleetOrchestrator.ts",
      [
        "export function reg(pushDef: (d: unknown) => void) {",
        "  pushDef({",
        '    id: "fleet_upgrade_check_feed",',
        "    isMutating: (input: { stage?: boolean }) => !!input.stage,",
        "    mutating: true,",
        "    handler: async () => ({ mutating: false }),",
        "  });",
        "}",
      ].join("\n") + "\n",
    );
    writeRel(
      repo,
      "src/kernel/modules/routerCapabilities.ts",
      [
        "export function reg(register: (d: unknown) => void, id: string, meta: { mutating?: boolean }) {",
        '  const mixed = ["g4_call"].includes(id);',
        "  register({",
        "    id,",
        "    mutating: typeof meta.mutating === 'boolean' ? meta.mutating : true,",
        "    ...(mixed ? { isMutating: () => true } : {}),",
        "  });",
        "}",
      ].join("\n") + "\n",
    );

    // Note: nested `{ mutating: false }` inside handler must NOT false-positive
    expect(runVerifyArch(repo, ["--only=dynamic-mutation-contract"]).ok).toBe(true);

    // RED 1 -> GREEN: inline capability with isMutating sets static mutating: false
    fs.writeFileSync(
      fleet,
      [
        "export function reg(pushDef: (d: unknown) => void) {",
        "  pushDef({",
        '    id: "fleet_upgrade_check_feed",',
        "    isMutating: (input: { stage?: boolean }) => !!input.stage,",
        "    mutating: false,",
        "  });",
        "}",
      ].join("\n") + "\n",
    );
    const redInline = runVerifyArch(repo, ["--only=dynamic-mutation-contract"]);
    expect(redInline.ok).toBe(false);
    expect(hasRule(redInline, "dynamic-mutation-contract", /fleet_upgrade_check_feed/)).toBe(true);

    // RED 2 -> GREEN: inline method shorthand isMutating(input) {} with mutating: false
    fs.writeFileSync(
      fleet,
      [
        "export function reg(pushDef: (d: unknown) => void) {",
        "  pushDef({",
        '    id: "fleet_upgrade_plan",',
        "    isMutating(input: { stage?: boolean }) { return !!input.stage; },",
        "    mutating: false,",
        "  });",
        "}",
      ].join("\n") + "\n",
    );
    const redMethod = runVerifyArch(repo, ["--only=dynamic-mutation-contract"]);
    expect(redMethod.ok).toBe(false);
    expect(hasRule(redMethod, "dynamic-mutation-contract", /fleet_upgrade_plan/)).toBe(true);

    // Restore fleet GREEN
    fs.writeFileSync(
      fleet,
      'export function reg(pushDef: (d: unknown) => void) { pushDef({ id: "fleet_upgrade_plan", isMutating: () => true, mutating: true }); }\n',
    );
    expect(runVerifyArch(repo, ["--only=dynamic-mutation-contract"]).ok).toBe(true);

    // RED 3 -> GREEN: SHARED_CAPABILITY_SPECS entry for conditional isMutating capability flipped to mutating: false
    fs.writeFileSync(
      specs,
      'defineSpec("g4_call", {}, { moduleId: "machines", permission: "normal", mutating: false });\n',
    );
    const redSharedSpec = runVerifyArch(repo, ["--only=dynamic-mutation-contract"]);
    expect(redSharedSpec.ok).toBe(false);
    expect(hasRule(redSharedSpec, "dynamic-mutation-contract", /g4_call/)).toBe(true);
    fs.writeFileSync(
      specs,
      'defineSpec("g4_call", {}, { moduleId: "machines", permission: "normal", mutating: true });\n',
    );
    expect(runVerifyArch(repo, ["--only=dynamic-mutation-contract"]).ok).toBe(true);

    // RED 4 -> GREEN: #20 mutation anti-bypass — computed/non-literal mutating expressions must fail
    for (const badExpr of ["!1", "Boolean(0)", "true && false", "1 === 2", "(false)", "someFlag"]) {
      fs.writeFileSync(
        fleet,
        `export function reg(pushDef: (d: unknown) => void, someFlag = false) { pushDef({ id: "fleet_upgrade_plan", isMutating: () => true, mutating: ${badExpr} }); }\n`,
      );
      const redExpr = runVerifyArch(repo, ["--only=dynamic-mutation-contract"]);
      expect(redExpr.ok, `inline mutating: ${badExpr} must fail`).toBe(false);
      expect(hasRule(redExpr, "dynamic-mutation-contract", /fleet_upgrade_plan/)).toBe(true);
    }
    fs.writeFileSync(
      fleet,
      'export function reg(pushDef: (d: unknown) => void) { pushDef({ id: "fleet_upgrade_plan", isMutating: () => true, mutating: true }); }\n',
    );
    expect(runVerifyArch(repo, ["--only=dynamic-mutation-contract"]).ok).toBe(true);

    // RED 5 -> GREEN: #20 mutation anti-bypass — SHARED_CAPABILITY_SPECS computed expression must fail
    for (const badSpecExpr of ["!1", "true && false", "Boolean(0)"]) {
      fs.writeFileSync(
        specs,
        `defineSpec("g4_call", {}, { moduleId: "machines", permission: "normal", mutating: ${badSpecExpr} });\n`,
      );
      const redSpecExpr = runVerifyArch(repo, ["--only=dynamic-mutation-contract"]);
      expect(redSpecExpr.ok, `shared spec mutating: ${badSpecExpr} must fail`).toBe(false);
      expect(hasRule(redSpecExpr, "dynamic-mutation-contract", /g4_call/)).toBe(true);
    }

    fs.writeFileSync(
      specs,
      'defineSpec("g4_call", {}, { moduleId: "machines", permission: "normal", mutating: true });\n',
    );
    expect(runVerifyArch(repo, ["--only=dynamic-mutation-contract"]).ok).toBe(true);
  });

  it("4. upgrade-artifact-consistency: enforces build/release-artifacts.mjs manifest, all consumers, and long-timeout delegation", () => {
    const repo = makeFixtureRepo();
    const manifest = writeRel(
      repo,
      "build/release-artifacts.mjs",
      'export const BACKEND_OPTIONAL_BUNDLES = ["codemode-worker.mjs"];\n',
    );
    const consumerFiles: Array<{ rel: string; clean: string }> = [
      { rel: "src/shared/releaseArtifacts.ts", clean: 'export { BACKEND_OPTIONAL_BUNDLES } from "../../build/release-artifacts.mjs";\n' },
      { rel: "src/shared/selfUpgrade.ts", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "./releaseArtifacts";\nexport const x = BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "tsdown.config.ts", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "./build/release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "build/electron-builder.config.mjs", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "./release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "scripts/pack-win-delta.mjs", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "../build/release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "scripts/syn-release.mjs", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "../build/release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "scripts/verify-smoke-real.mjs", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "../build/release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
      { rel: "scripts/publish-oracle-release.mjs", clean: 'import { BACKEND_OPTIONAL_BUNDLES } from "../build/release-artifacts.mjs";\nexport default BACKEND_OPTIONAL_BUNDLES;\n' },
    ];
    for (const c of consumerFiles) writeRel(repo, c.rel, c.clean);

    const remoteTimeout = writeRel(
      repo,
      "src/shared/remoteClientTimeout.ts",
      [
        "export const LONG_POLL_TIMEOUT_MS = 660_000;",
        "export const LONG_TIMEOUT_CAPABILITY_IDS = new Set([",
        '  "agent_updates_upgrade",',
        '  "agent_updates_check",',
        '  "fleet_upgrade_check_feed",',
        '  "gateway_apikey_provider_verify",',
        "]);",
        "export function resolveRequestTimeoutMs(_p: string, _b?: unknown, d = 30_000) {",
        '  if (LONG_TIMEOUT_CAPABILITY_IDS.has("agent_updates_upgrade")) return LONG_POLL_TIMEOUT_MS;',
        "  return d;",
        "}",
      ].join("\n") + "\n",
    );
    const proxyTimeout = writeRel(
      repo,
      "src/main/proxyTimeout.ts",
      [
        'import { resolveRequestTimeoutMs } from "../shared/remoteClientTimeout";',
        "export function proxyTimeoutMs(_m: string, p: string, b?: unknown) { return resolveRequestTimeoutMs(p, b, 120_000); }",
      ].join("\n") + "\n",
    );

    expect(runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]).ok).toBe(true);

    // RED 1 -> GREEN: manifest drops codemode-worker.mjs
    fs.writeFileSync(manifest, 'export const BACKEND_CORE_BUNDLES = ["kernel.cjs"];\n');
    const redNoWorker = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
    expect(redNoWorker.ok).toBe(false);
    expect(hasRule(redNoWorker, "upgrade-artifact-consistency", /codemode-worker\.mjs/)).toBe(true);

    // RED 1b -> GREEN: #20 mutation anti-bypass — worker removed from BACKEND_OPTIONAL_BUNDLES/BACKEND_VERSION_BUNDLES while string remains elsewhere
    fs.writeFileSync(
      manifest,
      [
        'export const BACKEND_CORE_BUNDLES = Object.freeze(["kernel.cjs"]);',
        "export const BACKEND_OPTIONAL_BUNDLES = Object.freeze([]);",
        "export const BACKEND_VERSION_BUNDLES = Object.freeze([...BACKEND_CORE_BUNDLES, ...BACKEND_OPTIONAL_BUNDLES]);",
        'export const SMOKE_REAL_REQUIRED_ARTIFACTS = Object.freeze(["dist/main/codemode-worker.mjs"]);',
        'export const UNUSED_LABEL = "codemode-worker.mjs";',
      ].join("\n") + "\n",
    );
    const redDecoyWorker = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
    expect(redDecoyWorker.ok).toBe(false);
    expect(hasRule(redDecoyWorker, "upgrade-artifact-consistency", /BACKEND_OPTIONAL_BUNDLES|BACKEND_VERSION_BUNDLES/)).toBe(true);

    // RED 2 -> GREEN: manifest deleted while consumers exist
    fs.rmSync(manifest);
    const redMissingManifest = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
    expect(redMissingManifest.ok).toBe(false);
    expect(hasRule(redMissingManifest, "upgrade-artifact-consistency", /Missing canonical release artifact manifest/)).toBe(true);
    fs.writeFileSync(manifest, 'export const BACKEND_OPTIONAL_BUNDLES = ["codemode-worker.mjs"];\n');
    expect(runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]).ok).toBe(true);

    // RED 3 -> GREEN: every consumer detaching from canonical manifest fails
    for (const c of consumerFiles) {
      const abs = path.join(repo, c.rel);
      fs.writeFileSync(abs, 'export const hardcoded = ["kernel.cjs", "codemode-worker.mjs"];\n');
      const redConsumer = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
      expect(redConsumer.ok, `${c.rel} detaching from release-artifacts must fail`).toBe(false);
      expect(hasRule(redConsumer, "upgrade-artifact-consistency", new RegExp(c.rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBe(true);
      fs.writeFileSync(abs, c.clean);
    }
    expect(runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]).ok).toBe(true);

    // RED 4 -> GREEN: proxyTimeout stops delegating to remoteClientTimeout
    fs.writeFileSync(proxyTimeout, "export function proxyTimeoutMs() { return 120_000; }\n");
    const redProxy = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
    expect(redProxy.ok).toBe(false);
    expect(hasRule(redProxy, "upgrade-artifact-consistency", /remoteClientTimeout/)).toBe(true);
    fs.writeFileSync(
      proxyTimeout,
      'import { resolveRequestTimeoutMs } from "../shared/remoteClientTimeout";\nexport function proxyTimeoutMs(_m: string, p: string) { return resolveRequestTimeoutMs(p); }\n',
    );
    expect(runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]).ok).toBe(true);

    // RED 5 -> GREEN: missing any required capability from LONG_TIMEOUT_CAPABILITY_IDS
    for (const dropped of [
      "agent_updates_upgrade",
      "agent_updates_check",
      "fleet_upgrade_check_feed",
      "gateway_apikey_provider_verify",
    ]) {
      const kept = [
        "agent_updates_upgrade",
        "agent_updates_check",
        "fleet_upgrade_check_feed",
        "gateway_apikey_provider_verify",
      ].filter((id) => id !== dropped);
      fs.writeFileSync(
        remoteTimeout,
        `export const LONG_POLL_TIMEOUT_MS = 660_000;\nexport const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${JSON.stringify(kept)});\nexport function resolveRequestTimeoutMs() { return 30_000; }\n`,
      );
      const redTimeout = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
      expect(redTimeout.ok, `dropping ${dropped} must fail`).toBe(false);
      expect(hasRule(redTimeout, "upgrade-artifact-consistency", new RegExp(dropped))).toBe(true);
    }

    // RED 6 -> GREEN: #20 mutation anti-bypass — shortening LONG_POLL_TIMEOUT_MS (e.g. to 30s) or omitting it must fail
    const allIds = JSON.stringify([
      "agent_updates_upgrade",
      "agent_updates_check",
      "fleet_upgrade_check_feed",
      "gateway_apikey_provider_verify",
    ]);
    for (const badTimeoutSrc of [
      `export const LONG_POLL_TIMEOUT_MS = 30_000;\nexport const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${allIds});\n`,
      `export const LONG_POLL_TIMEOUT_MS = 30 * 1000;\nexport const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${allIds});\n`,
      `export const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${allIds});\n`,
      `export const LONG_POLL_TIMEOUT_MS = 660_000;\nexport const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${allIds});\nexport function f(id: string) { if (LONG_TIMEOUT_CAPABILITY_IDS.has(id)) return 30_000; return 30_000; }\n`,
    ]) {
      fs.writeFileSync(remoteTimeout, badTimeoutSrc);
      const redShort = runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]);
      expect(redShort.ok, `shortened timeout must fail: ${badTimeoutSrc.trim()}`).toBe(false);
      expect(hasRule(redShort, "upgrade-artifact-consistency", /600_000|600000/)).toBe(true);
    }

    fs.writeFileSync(
      remoteTimeout,
      `export const LONG_POLL_TIMEOUT_MS = 660_000;\nexport const LONG_TIMEOUT_CAPABILITY_IDS = new Set(${allIds});\nexport function resolveRequestTimeoutMs(id: string) { if (LONG_TIMEOUT_CAPABILITY_IDS.has(id)) return LONG_POLL_TIMEOUT_MS; return 30_000; }\n`,
    );
    expect(runVerifyArch(repo, ["--only=upgrade-artifact-consistency"]).ok).toBe(true);
  });

  it("5a. no-new-empty-catch: blocks catch(e){void e;} bypasses and locks L4 (main/renderer/cli/mcp/bridge)", () => {
    const repo = makeFixtureRepo();
    const bypassSnippets = [
      "export function f() { try { return 1; } catch (e) { void e; } return 0; }\n",
      "export function f() { try { return 1; } catch (err) { void err } return 0; }\n",
      "export function f() { try { return 1; } catch (err) { /* ignore */ void (err); } return 0; }\n",
      "export async function f(p: Promise<void>) { await p.catch((e) => { void e; }); }\n",
      "export async function f(p: Promise<void>) { await p.catch(err => void err); }\n",
      "export async function f(p: Promise<void>) { await p.catch(function (e) { void e; }); }\n",
      "export function f() { try { return 1; } catch {} return 0; }\n",
      "export async function f(p: Promise<void>) { await p.catch(() => {}); }\n",
    ];
    const targetFiles = [
      "src/kernel/newKernelMod.ts",
      "src/infra/newInfraMod.ts",
      "src/account-gateway/newGwMod.ts",
      "src/main/newMainMod.ts",
      "src/renderer/store/newStoreMod.ts",
      "src/cli/newCliMod.ts",
      "src/mcp/newMcpMod.ts",
      "src/bridge/newBridgeMod.ts",
    ];

    for (const rel of targetFiles) {
      const abs = path.join(repo, rel);
      for (const bad of bypassSnippets) {
        fs.writeFileSync(abs, bad);
        const red = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
        expect(red.ok, `${rel} with "${bad.trim()}" must fail`).toBe(false);
        expect(hasRule(red, "no-new-empty-catch")).toBe(true);
      }
      // GREEN: real handling or explicit fallback return value passes
      fs.writeFileSync(
        abs,
        [
          "export function f() { try { return 1; } catch (err) { void err; return null; } }",
          "export async function g(p: Promise<void>) { await p.catch((err) => { console.warn(err); }); }",
        ].join("\n") + "\n",
      );
      expect(runVerifyArch(repo, ["--only=no-new-empty-catch"]).ok, `${rel} handled catch must pass`).toBe(true);
      fs.rmSync(abs);
    }

    // Grandfathered L4 ceiling ratchet: main/fileClipboard.ts ceiling is 5 (5 passes, 6 fails)
    const clipFile = path.join(repo, "src/main/fileClipboard.ts");
    const makeVoidCatches = (n: number) =>
      Array.from({ length: n }, (_, i) => `export function f${i}() { try { return ${i}; } catch (err) { void err; } }`).join("\n") + "\n";
    fs.writeFileSync(clipFile, makeVoidCatches(6));
    const redL4Ceiling = runVerifyArch(repo, ["--only=no-new-empty-catch"]);
    expect(redL4Ceiling.ok).toBe(false);
    expect(hasRule(redL4Ceiling, "no-new-empty-catch", /L4 empty\/void catch \{\} count 6 exceeds ceiling 5/)).toBe(true);
    fs.writeFileSync(clipFile, makeVoidCatches(5));
    expect(runVerifyArch(repo, ["--only=no-new-empty-catch"]).ok).toBe(true);
  });

  it("5b. cycles: blocks same-layer static runtime cycles and allows pure type-only cycles", () => {
    const repo = makeFixtureRepo();
    const a = path.join(repo, "src/renderer/store/cycleA.ts");
    const b = path.join(repo, "src/renderer/store/cycleB.ts");
    const c = path.join(repo, "src/renderer/store/cycleC.ts");

    // RED 1: 2-file same-layer static runtime cycle
    fs.writeFileSync(a, 'import { bVal } from "./cycleB";\nexport const aVal = () => bVal();\n');
    fs.writeFileSync(b, 'import { aVal } from "./cycleA";\nexport const bVal = () => aVal();\n');
    const redSame2 = runVerifyArch(repo, ["--only=cycles"]);
    expect(redSame2.ok).toBe(false);
    expect(hasRule(redSame2, "cycles", /Same-layer runtime cycle/)).toBe(true);

    // RED 2: 3-file same-layer static runtime cycle
    fs.writeFileSync(a, 'import { bVal } from "./cycleB";\nexport const aVal = () => bVal();\n');
    fs.writeFileSync(b, 'import { cVal } from "./cycleC";\nexport const bVal = () => cVal();\n');
    fs.writeFileSync(c, 'import { aVal } from "./cycleA";\nexport const cVal = () => aVal();\n');
    const redSame3 = runVerifyArch(repo, ["--only=cycles"]);
    expect(redSame3.ok).toBe(false);
    expect(hasRule(redSame3, "cycles", /Same-layer runtime cycle/)).toBe(true);
    fs.rmSync(c);

    // RED 3: Mixed runtime + inline type import cycle (`import { aVal, type AType }`)
    fs.writeFileSync(a, 'import { bVal } from "./cycleB";\nexport interface AType { x: number }\nexport const aVal = () => bVal();\n');
    fs.writeFileSync(b, 'import { aVal, type AType } from "./cycleA";\nexport const bVal = (): AType => ({ x: Number(Boolean(aVal)) });\n');
    const redMixed = runVerifyArch(repo, ["--only=cycles"]);
    expect(redMixed.ok).toBe(false);
    expect(hasRule(redMixed, "cycles", /Same-layer runtime cycle/)).toBe(true);

    // GREEN 1: Pure `import type` cycle is allowed
    fs.writeFileSync(b, 'import type { AType } from "./cycleA";\nexport const bVal = (): AType => ({ x: 1 });\n');
    expect(runVerifyArch(repo, ["--only=cycles"]).ok).toBe(true);

    // GREEN 2: Pure inline `{ type Foo, type Bar }` cycle is allowed
    fs.writeFileSync(a, 'import { bVal } from "./cycleB";\nexport interface AType { x: number }\nexport type BType = string;\nexport const aVal = () => bVal();\n');
    fs.writeFileSync(b, 'import { type AType, type BType } from "./cycleA";\nexport const bVal = (): [AType, BType] => [{ x: 1 }, "ok"];\n');
    expect(runVerifyArch(repo, ["--only=cycles"]).ok).toBe(true);

    // GREEN 3: Pure `export type` cycle is allowed
    fs.writeFileSync(b, 'export type { AType } from "./cycleA";\nexport const bVal = () => 1;\n');
    expect(runVerifyArch(repo, ["--only=cycles"]).ok).toBe(true);

    // RED 4 -> GREEN: Cross-layer cycle remains blocked
    const kFile = path.join(repo, "src/kernel/crossA.ts");
    const iFile = path.join(repo, "src/infra/crossB.ts");
    fs.writeFileSync(kFile, 'import { infraVal } from "../infra/crossB";\nexport const kernelVal = () => infraVal();\n');
    fs.writeFileSync(iFile, 'import { kernelVal } from "../kernel/crossA";\nexport const infraVal = () => kernelVal();\n');
    const redCross = runVerifyArch(repo, ["--only=cycles"]);
    expect(redCross.ok).toBe(false);
    expect(hasRule(redCross, "cycles", /Cross-layer cycle/)).toBe(true);
    fs.rmSync(kFile);
    fs.rmSync(iFile);
    expect(runVerifyArch(repo, ["--only=cycles"]).ok).toBe(true);
  });

  it("6. v0316 negative mutations: rejects discarded isSystemOpenSafePath, inverted canAuthorize polarity, and hand-written renderer kbSync", () => {
    const repo = makeFixtureRepo();
    writeRel(repo, "src/shared/sensitivePaths.ts", "export const isSensitivePath = () => false;\n");

    // (a) Ignoring isSystemOpenSafePath return value (discarded check before shell.openPath) MUST fail no-unguarded-exec-or-open.
    const openFile = writeRel(
      repo,
      "src/main/openGuardTest.ts",
      [
        'export function openOk(shell: { openPath: (p: string) => Promise<string> }, target: string) {',
        '  if (!isSystemOpenSafePath(target)) throw new Error("unsafe");',
        "  return shell.openPath(target);",
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=no-unguarded-exec-or-open"]).ok).toBe(true);

    fs.writeFileSync(
      openFile,
      [
        'export function openBad(shell: { openPath: (p: string) => Promise<string> }, target: string) {',
        "  isSystemOpenSafePath(target);",
        "  return shell.openPath(target);",
        "}",
      ].join("\n") + "\n",
    );
    const redDiscardedOpen = runVerifyArch(repo, ["--only=no-unguarded-exec-or-open"]);
    expect(redDiscardedOpen.ok, "discarding isSystemOpenSafePath return value must fail").toBe(false);
    expect(hasRule(redDiscardedOpen, "no-unguarded-exec-or-open")).toBe(true);

    // (b) Inverting canAuthorize polarity (`if (canAuthorize) throw ...`) MUST fail single-sensitive-and-auth-gate.
    const convFile = writeRel(
      repo,
      "src/kernel/modules/conversations.ts",
      [
        "export function handle(action: string, canAuthorize: boolean, resolve: () => void, httpError: (s: number, m: string) => Error) {",
        '  if (action === "approvals") {',
        '    if (!canAuthorize) throw httpError(403, "forbidden");',
        "    resolve();",
        "  }",
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-sensitive-and-auth-gate"]).ok).toBe(true);

    fs.writeFileSync(
      convFile,
      [
        "export function handle(action: string, canAuthorize: boolean, resolve: () => void, httpError: (s: number, m: string) => Error) {",
        '  if (action === "approvals") {',
        '    if (canAuthorize) throw httpError(403, "inverted");',
        "    resolve();",
        "  }",
        "}",
      ].join("\n") + "\n",
    );
    const redInvertedAuth = runVerifyArch(repo, ["--only=single-sensitive-and-auth-gate"]);
    expect(redInvertedAuth.ok, "inverted canAuthorize polarity must fail").toBe(false);
    expect(hasRule(redInvertedAuth, "single-sensitive-and-auth-gate")).toBe(true);

    // (c) Renderer hand-writing `kbSync?: { status?: string }` MUST fail protocol-schema-ssot.
    writeRel(
      repo,
      "src/shared/protocol/memory.ts",
      'export type KbSyncStatus = "ok" | "pending" | "failed" | "skipped";\n',
    );
    const rendererFile = writeRel(
      repo,
      "src/renderer/features/chat/KbSyncConsumer.tsx",
      [
        'import type { KbSyncPublishResult } from "../../../shared/protocol";',
        "export interface Resp { kbSync?: KbSyncPublishResult; }",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=protocol-schema-ssot"]).ok).toBe(true);

    fs.writeFileSync(
      rendererFile,
      "export interface Resp { kbSync?: { status?: string; detail?: string }; }\n",
    );
    const redKbSync = runVerifyArch(repo, ["--only=protocol-schema-ssot"]);
    expect(redKbSync.ok, "hand-written renderer kbSync?: { status?: string } must fail").toBe(false);
    expect(hasRule(redKbSync, "protocol-schema-ssot", /kbSync|KbSyncPublishResult/i)).toBe(true);

    // R2-B11 必填字段也必须引用协议类型，运行时对象则不属于重复声明。
    fs.writeFileSync(rendererFile, "interface Foo { kbSync: { status: string } }\n");
    const required = runVerifyArch(repo, ["--only=protocol-schema-ssot"]);
    expect(required.ok).toBe(false);
    expect(hasRule(required, "protocol-schema-ssot", /kbSync|KbSyncPublishResult/i)).toBe(true);
    fs.writeFileSync(rendererFile, 'const x = { kbSync: { status: "synced" } };\n');
    expect(runVerifyArch(repo, ["--only=protocol-schema-ssot"]).ok).toBe(true);
  });
});
