#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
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
} from "./verify-arch-empty-catch-baselines.mjs";
import {
  checkCapabilityExposureConsistency,
  checkDynamicMutationContract,
  checkSingleBotChatController,
  checkUpgradeArtifactConsistency,
} from "./verify-arch-v038.mjs";
import { checkV0316 } from "./verify-arch-v0316.mjs";

const ALL_RULES = [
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
];

const L0_PURE_FILES = new Set([
  "shared/appVersion.ts",
  "shared/brandCatalog.ts",
  "shared/errorEnvelope.ts",
  "shared/modelIdentity.ts",
  "shared/modelRules.ts",
  "shared/protocol.ts",
  "shared/providerProfiles.ts",
  "shared/redaction.ts",
  "shared/taskExitCode.ts",
  "shared/urlPolicy.ts",
]);

const ALLOWED_EXTERNAL_BRIDGE_SCRIPTS = new Set([
  "scripts/patch-account-strategy.mjs",
  "scripts/switch-lenny-entries.mjs",
  "scripts/switch-lenny-native-patches.mjs",
]);

// Documented offline-only CLI helpers (used only when no kernel is running and no remote URL is configured; F-018).
// All main/main.ts, mcp/synMcpServer.ts, cli/workbench.ts, and direct DB/syncBundle/config/redlineGate imports are permanently forbidden.
const L4_SHELL_TODO_EXEMPTIONS = new Map([
  [
    "cli/synCli.ts",
    new Set([
      "../kernel/backup",
      "../kernel/memory/renewals",
      "../kernel/memory/legacyDistillMigration",
      "../kernel/doctor",
    ]),
  ],
]);

const SCRIPTS_ALLOWED_LEGACY_FILES = new Set([
  "scripts/patch-account-strategy.mjs",
  "scripts/switch-lenny-entries.mjs",
  "scripts/switch-lenny-native-patches.mjs",
  "scripts/shadow-fixture-gen.mjs",
  "scripts/syn-release.mjs",
  "scripts/syn-playground-e2e.mjs",
  "scripts/v021-apply-and-poll.sh",
  "scripts/v021-morning-closeout.sh",
]);

function isVerificationHarnessScript(relToRoot) {
  return /^scripts\/(?:verify-|v025-cdp-|v026-)/.test(relToRoot);
}

const RENEWAL_OWNERSHIP_SHA256 = "c78108249a08ed28485635917ec3a2159d9fd88757226117cc19ec7560e0a864";
const EXPECTED_DB_TABLE_COUNT = 8;

const SINGLE_SECRET_BOX_OWNER = "infra/secretBox.ts";
const SECRET_BOX_CIPHER_RE = /\b(?:createCipheriv|createDecipheriv)\b/g;

const FORBIDDEN_ALERT_DEDUPE_REL = "kernel/evolution/alertDedupe.ts";
const SINGLE_ALERT_ENGINE_RE = /alertDedupe|TODO_SNOOZE_STORAGE_KEY/;

const NO_FIRST_RUN_PREPARE_RE = /prepare-first-run-config|prepareConfigOptions|config-options\/prepare/;

const DEFAULT_NEW_FILE_MAX_LINES = 1200;
const CORE_SPLIT_FILE_CEILINGS = new Map([
  ["kernel/acpEngine.ts", 900],
  ["renderer/store/workbenchStore.ts", 600],
  ["account-gateway/server.ts", 800],
  ["renderer/features/chat/ChatView.tsx", 800],
  ["renderer/features/chat/DraftChatView.tsx", 800],
  ["renderer/features/chat/BotDraftChatView.tsx", 800],
  ["renderer/features/chat/ActiveThreadView.tsx", 800],
  ["renderer/widgets/ChatCore/ContextBadge.tsx", 800],
  ["renderer/features/usage/UsageView.tsx", 800],
  ["renderer/store/unifiedInbox.ts", 200],
]);

const FORBIDDEN_KERNEL_VAULT_FILENAME_RE =
  /(?:^|[/\\])?(?:mcp-vault\.json|api-key-providers(?:\.enc)?\.json|account-vault\.json|account-gateway[/\\]mcp[/\\]vault\.json|accounts[/\\]vault\.json)\b/i;
const GATEWAY_VAULT_PATH_RE =
  /(?:account-gateway|mcp[/\\](?:vault|overrides)|accounts[/\\](?:vault|roster)|vault\.json|overrides\.json|roster\.json|mcp-vault|api-key-providers|account-vault)/i;
const KERNEL_DIRECT_WRITE_FN_RE =
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename)\s*\(/g;
const KERNEL_VAR_BIND_RE =
  /\b(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)(?:\s*:\s*[^=;]+)?\s*=\s*([^;]{1,600})/g;
const SYNC_BYPASS_STORE_RE =
  /\b(?:new\s+(?:McpVault|AccountVault)|upsertApiKeyProvider|deleteApiKeyProvider|saveApiKeyProviders|writeMcpVault|saveAccountVault|mutateMcpOverrides)\s*\(/g;
const ROOM_STORE_WRITE_METHODS =
  "create|update|archive|delete|restoreRoomFromSnapshot|appendMessages|appendMessagesAtomic|appendEventsAtomic|updateMessageAtomic|stageBlindAnswerAtomic|revealBlindRoundAtomic|upsertSubchannelBinding|removeSubchannelBinding|saveDraft|recordConclusionExport|writeRoomMemory|markRoomDistilled";

const GENERIC_PRIVATE_HARDCODING_PATTERNS = [
  {
    label: "personal email address",
    re: /\b[a-zA-Z0-9._%+-]+@(?:gmail|qq|163|126|icloud|outlook|hotmail|foxmail)\.com\b/i,
  },
  {
    label: "hardcoded local home path",
    re: /\/(?:home|Users)\/(?!user\b|dev\b|alice\b|test\b|you\b|runner\b|example\b)[a-zA-Z0-9._-]+\/workspace\/syn-v2/i,
  },
];

let PRIVATE_EXTENDED_PATTERNS = [];
const privatePatternsUrl = new URL("./verify-arch-private-patterns.mjs", import.meta.url);
if (fs.existsSync(privatePatternsUrl)) {
  const mod = await import(privatePatternsUrl.href);
  if (Array.isArray(mod.PRIVATE_EXTENDED_PATTERNS)) {
    PRIVATE_EXTENDED_PATTERNS = mod.PRIVATE_EXTENDED_PATTERNS;
  }
}

const PRIVATE_HARDCODING_PATTERNS = [
  ...GENERIC_PRIVATE_HARDCODING_PATTERNS,
  ...PRIVATE_EXTENDED_PATTERNS,
];

// v0.3.7 frontend layering (L4 renderer internals): ui (L1) <- store (L2) <- widgets (L3) <- features (L4).
// Lower layers must never import upward; a feature page must never import a sibling feature page.
const FE_LAYER_FORBIDDEN = [
  { rule: "fe-ui-layer", prefix: "renderer/ui/", forbidden: ["store", "widgets", "features", "mascot", "components"] },
  { rule: "fe-store-layer", prefix: "renderer/store/", forbidden: ["ui", "widgets", "features", "mascot", "components"] },
  { rule: "fe-widgets-layer", prefix: "renderer/widgets/", forbidden: ["features", "mascot", "components"] },
];
const FE_LEGACY_FLAT_DIR = "renderer/components";
const FE_FEATURE_PREFIX = "renderer/features/";
// Only an explicit opt-out is allowed; any other `draggable` means native HTML5 drag (sorting must use ui/AppleSortable).
const FE_DRAGGABLE_ATTR_RE = /(?<![.\w$-])draggable(?=\s*(?:=|\/?>|\s))/g;
const FE_DRAGGABLE_PROP_RE = /\.draggable\s*=(?!=)\s*(?!false\b)/g;
// The single allowed non-sorting drag source: dragging a thread reference into the composer (widgets/AppShell/threadDrag).
const FE_DRAGGABLE_NON_SORT_MARKER = /\bwriteThreadDrag\s*\(/;
const FE_MAX_H_ARBITRARY_RE = /(?:^|[\s"'`:])max-h-\[[^\]\s]+\]/;
const FE_SCROLL_OVERFLOW_RE = /(?:^|[\s"'`:])overflow(?:-y)?-(?:auto|scroll)(?=$|[\s"'`])/;

function findJsxTagBounds(code, idx) {
  let depth = 0;
  let start = -1;
  for (let i = idx - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === "}") depth++;
    else if (ch === "{") depth--;
    else if (ch === "<" && depth === 0 && /[A-Za-z]/.test(code[i + 1] ?? "")) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  depth = 0;
  for (let i = idx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0 && code[i - 1] !== "=") return { start, end: i + 1 };
  }
  return null;
}

function hasNestedMaxHScroll(text) {
  return FE_MAX_H_ARBITRARY_RE.test(text) && FE_SCROLL_OVERFLOW_RE.test(text);
}

function isL0PureFile(relToSrc) {
  return (
    L0_PURE_FILES.has(relToSrc) ||
    relToSrc.startsWith("shared/protocol/") ||
    relToSrc.startsWith("shared/contracts/")
  );
}

function extractCallArgs(code, openParenIdx) {
  let depth = 0;
  const args = [];
  let argStart = openParenIdx + 1;
  for (let i = openParenIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        args.push(code.slice(argStart, i));
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(code.slice(argStart, i));
      argStart = i + 1;
    }
  }
  return args;
}

function reconstructStrings(snippet, strings) {
  return snippet.replace(/"__STR_(\d+)__"/g, (_, idx) => {
    const s = strings[Number(idx)];
    return s ? JSON.stringify(s.text) : '""';
  });
}

function countFileLines(text) {
  return text.length === 0 ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
}

const L0_FORBIDDEN_DIRS = new Set([
  "kernel",
  "account-gateway",
  "renderer",
  "main",
  "cli",
  "bridge",
  "mcp",
  "adapters",
  "infra",
]);

const L1_ALLOWED_DIRS = new Set(["shared", "infra", "adapters"]);
const L2_ALLOWED_DIRS = new Set(["shared", "infra"]);
const L3_FORBIDDEN_UPWARD_DIRS = new Set(["main", "cli", "renderer", "preload"]);
const L4_RENDERER_FORBIDDEN_DIRS = new Set([
  "kernel",
  "account-gateway",
  "main",
  "cli",
  "adapters",
  "infra",
]);

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function parseArgs(argv) {
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg.startsWith("--only=")) {
      only = arg.slice("--only=".length);
    } else if (arg === "--only") {
      only = argv[i + 1] ?? "";
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (only === null) return new Set(ALL_RULES);
  const selected = only
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!selected.length) {
    throw new Error("--only requires at least one rule name");
  }
  for (const rule of selected) {
    if (!ALL_RULES.includes(rule)) {
      throw new Error(`Unknown verify:arch rule "${rule}". Valid rules: ${ALL_RULES.join(", ")}`);
    }
  }
  return new Set(selected);
}

function collectSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(?:ts|tsx|mts|cts)$/.test(entry.name) &&
      !/\.test\.(?:ts|tsx|mts|cts)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".d.mts") &&
      !entry.name.endsWith(".d.cts")
    ) {
      out.push(full);
    }
  }
  return out;
}

function collectScriptFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      collectScriptFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(?:mjs|js|ts|mts)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".d.mts")
    ) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Scan TypeScript/TSX source into:
 * - codeWithoutStringsOrComments (string literals replaced with placeholder `"__STR_n__"`)
 * - strings: Array<{ line: number, text: string }>
 */
function scanSource(text) {
  const codeChunks = [];
  const strings = [];
  let line = 1;
  let i = 0;
  let chunkStart = 0;
  const n = text.length;

  const flush = (end) => {
    if (end > chunkStart) codeChunks.push(text.slice(chunkStart, end));
  };

  const pushStr = (strText, startLine) => {
    const idx = strings.length;
    strings.push({ line: startLine, text: strText });
    codeChunks.push(`"__STR_${idx}__"`);
  };

  while (i < n) {
    const ch = text.charCodeAt(i);

    // '/' = 47
    if (ch === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        flush(i);
        i += 2;
        while (i < n && text.charCodeAt(i) !== 10) i++;
        chunkStart = i;
        continue;
      }
      if (next === 42) {
        flush(i);
        i += 2;
        while (i < n && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
          if (text.charCodeAt(i) === 10) {
            line++;
            codeChunks.push("\n");
          }
          i++;
        }
        i += 2;
        chunkStart = i;
        continue;
      }
    }

    // '\'' = 39, '"' = 34
    if (ch === 39 || ch === 34) {
      flush(i);
      const quote = ch;
      const startLine = line;
      i++;
      const strStart = i;
      let val = "";
      let hasEscape = false;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === quote) break;
        if (c === 92) {
          if (!hasEscape) {
            val = text.slice(strStart, i);
            hasEscape = true;
          }
          val += text.slice(i, i + 2);
          if (text.charCodeAt(i + 1) === 10) line++;
          i += 2;
          continue;
        }
        // The outer loop consumes this newline (e.g. a quote in a regexp).
        if (c === 10) break;
        if (hasEscape) val += text[i];
        i++;
      }
      if (!hasEscape) val = text.slice(strStart, i);
      if (text.charCodeAt(i) === quote) i++;
      pushStr(val, startLine);
      chunkStart = i;
      continue;
    }

    // '`' = 96
    if (ch === 96) {
      flush(i);
      const startLine = line;
      i++;
      let val = "";
      let segStart = i;
      while (i < n && text.charCodeAt(i) !== 96) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          val += text.slice(segStart, i + 2);
          if (text.charCodeAt(i + 1) === 10) line++;
          i += 2;
          segStart = i;
          continue;
        }
        if (c === 36 && text.charCodeAt(i + 1) === 123) {
          val += text.slice(segStart, i);
          i += 2;
          let depth = 1;
          const exprStart = i;
          while (i < n && depth > 0) {
            const ec = text.charCodeAt(i);
            if (ec === 123) depth++;
            else if (ec === 125) {
              depth--;
              if (depth === 0) break;
            } else if (ec === 10) {
              line++;
            }
            i++;
          }
          codeChunks.push(" ", text.slice(exprStart, i), " ");
          if (text.charCodeAt(i) === 125) i++;
          segStart = i;
          continue;
        }
        if (c === 10) line++;
        i++;
      }
      val += text.slice(segStart, i);
      if (text.charCodeAt(i) === 96) i++;
      pushStr(val, startLine);
      chunkStart = i;
      continue;
    }

    if (ch === 10) line++;
    i++;
  }

  flush(n);
  return { code: codeChunks.join(""), strings };
}

function lineOffsets(text) {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

function lineAtOffset(offsets, idx) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= idx) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo;
}

function isTypeOnlyImportExport(stmt) {
  const s = stmt.trim();
  if (/^(?:import|export)\s+type\b/.test(s)) return true;
  const braceMatch = /^(?:import|export)\s*\{([\s\S]*?)\}\s*from\s*"__STR_\d+__"$/.exec(s);
  if (braceMatch) {
    const items = braceMatch[1]
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
      return true;
    }
  }
  return false;
}

function extractImports(text) {
  const { code, strings } = scanSource(text);
  const offsets = lineOffsets(code);
  const imports = [];

  const record = (matchIdx, strIndex, kind, typeOnly) => {
    const str = strings[Number(strIndex)];
    if (!str) return;
    imports.push({
      specifier: str.text,
      line: lineAtOffset(offsets, matchIdx),
      kind,
      typeOnly,
    });
  };

  // ES static import/export from "..."
  for (const m of code.matchAll(/\b(?:import|export)\b(?:(?!\b(?:import|export)\b)[^;])*?\bfrom\s*"__STR_(\d+)__"/g)) {
    record(m.index, m[1], "static", isTypeOnlyImportExport(m[0]));
  }
  // ES side-effect import "..."
  for (const m of code.matchAll(/(?:^|[;\n])\s*import\s*"__STR_(\d+)__"/g)) {
    record(m.index, m[1], "static", false);
  }
  // Dynamic / TS type import("...")
  for (const m of code.matchAll(/\bimport\s*\(\s*"__STR_(\d+)__"\s*\)/g)) {
    record(m.index, m[1], "dynamic", false);
  }
  // CommonJS require("...")
  for (const m of code.matchAll(/\brequire\s*\(\s*"__STR_(\d+)__"\s*\)/g)) {
    record(m.index, m[1], "require", false);
  }

  return { imports, strings, code, offsets };
}

function classifySpecifier(specifier, importerFile, srcDir, repoRoot) {
  if (!specifier || specifier.startsWith("node:")) return { kind: "external" };
  if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("@/")) {
    return { kind: "external" };
  }

  const resolved = specifier.startsWith("@/")
    ? path.resolve(srcDir, specifier.slice(2))
    : specifier.startsWith("/")
      ? path.resolve(specifier)
      : path.resolve(path.dirname(importerFile), specifier);

  const relToSrc = toPosix(path.relative(srcDir, resolved));
  if (!relToSrc.startsWith("..") && !path.isAbsolute(relToSrc)) {
    const topDir = relToSrc.split("/")[0];
    return { kind: "src", topDir, relToSrc, resolved };
  }

  const relToRoot = toPosix(path.relative(repoRoot, resolved));
  return { kind: "repo", relToRoot, resolved };
}

function layerOfTopDir(topDir) {
  if (topDir === "shared") return "L0:shared";
  if (topDir === "adapters") return "L1:adapters";
  if (topDir === "infra") return "L2:infra";
  if (topDir === "account-gateway") return "L3:account-gateway";
  if (topDir === "kernel") return "L3:kernel";
  return `L4:${topDir}`;
}

function resolveSourceTarget(resolvedBase, fileSet) {
  const candidates = [
    resolvedBase,
    `${resolvedBase}.ts`,
    `${resolvedBase}.tsx`,
    `${resolvedBase}.mts`,
    path.join(resolvedBase, "index.ts"),
    path.join(resolvedBase, "index.tsx"),
  ];
  if (resolvedBase.endsWith(".js") || resolvedBase.endsWith(".mjs")) {
    const stem = resolvedBase.replace(/\.(?:js|mjs)$/, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function computeTarjanSccs(files, adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) sccs.push(component);
    }
  }

  for (const file of files) {
    if (!indices.has(file)) strongConnect(file);
  }
  return sccs;
}

function findImportCycles(files, parsedMap, srcDir, repoRoot) {
  const fileSet = new Set(files);
  const allAdj = new Map();
  const runtimeAdj = new Map();
  const layerMap = new Map();

  for (const file of files) {
    const rel = toPosix(path.relative(srcDir, file));
    layerMap.set(file, layerOfTopDir(rel.split("/")[0]));
    const allEdges = new Set();
    const runtimeEdges = new Set();
    for (const imp of parsedMap.get(file).imports) {
      const target = classifySpecifier(imp.specifier, file, srcDir, repoRoot);
      if (target.kind !== "src") continue;
      const resolvedFile = resolveSourceTarget(target.resolved, fileSet);
      if (!resolvedFile || resolvedFile === file) continue;
      allEdges.add(resolvedFile);
      if (!imp.typeOnly && imp.kind !== "dynamic") {
        runtimeEdges.add(resolvedFile);
      }
    }
    allAdj.set(file, [...allEdges]);
    runtimeAdj.set(file, [...runtimeEdges]);
  }

  const violations = [];
  // 1. Cross-layer cycles (full import graph, preserving legacy cross-layer protection).
  for (const comp of computeTarjanSccs(files, allAdj)) {
    const layers = [...new Set(comp.map((f) => layerMap.get(f)))];
    if (layers.length > 1) {
      const names = comp
        .map((f) => toPosix(path.relative(repoRoot, f)))
        .sort()
        .slice(0, 6);
      const suffix = comp.length > 6 ? ` ... (+${comp.length - 6} more)` : "";
      violations.push(
        `Cross-layer cycle across [${layers.join(" <-> ")}]: ${names.join(" -> ")}${suffix}`,
      );
    }
  }

  // 2. Same-layer static runtime cycles (type-only imports/exports and lazy dynamic import() excluded).
  for (const comp of computeTarjanSccs(files, runtimeAdj)) {
    const layers = [...new Set(comp.map((f) => layerMap.get(f)))];
    if (layers.length === 1) {
      const names = comp
        .map((f) => toPosix(path.relative(repoRoot, f)))
        .sort()
        .slice(0, 6);
      const suffix = comp.length > 6 ? ` ... (+${comp.length - 6} more)` : "";
      violations.push(
        `Same-layer runtime cycle in [${layers[0]}]: ${names.join(" -> ")}${suffix}`,
      );
    }
  }

  return violations;
}

const LEGACY_PATH_PATTERNS = [
  { name: ".config/magpie", re: /\.config[/\\]magpie\b/i },
  { name: "official-agy", re: /(?:^|[/\\])official-agy(?:$|[/\\])/i },
  { name: "official-codex", re: /(?:^|[/\\])official-codex(?:$|[/\\])/i },
  { name: "patch-account-strategy.mjs", re: /\bpatch-account-strategy\.mjs\b/i },
  { name: "switch-lenny-entries.mjs", re: /\bswitch-lenny-entries\.mjs\b/i },
  { name: "switch-lenny-native-patches.mjs", re: /\bswitch-lenny-native-patches\.mjs\b/i },
];

export function runVerifyArch(repoRoot = process.cwd(), argv = process.argv.slice(2)) {
  const started = performance.now();
  const activeRules = parseArgs(argv);
  const srcDir = path.resolve(repoRoot, "src");
  const files = collectSourceFiles(srcDir).sort();
  const parsedMap = new Map();

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    parsedMap.set(file, { ...extractImports(text), text });
  }

  const violations = [];
  const addViolation = (rule, file, line, detail) => {
    const rel = file ? toPosix(path.relative(repoRoot, file)) : "";
    violations.push({ rule, file: rel, line, detail });
  };

  for (const file of files) {
    const relToSrc = toPosix(path.relative(srcDir, file));
    const topDir = relToSrc.split("/")[0];
    const subDir = relToSrc.split("/")[1] ?? "";
    const { imports, strings } = parsedMap.get(file);

    for (const imp of imports) {
      const target = classifySpecifier(imp.specifier, file, srcDir, repoRoot);

      if (topDir === "shared" && activeRules.has("l0")) {
        if (isL0PureFile(relToSrc) && (imp.specifier === "fs" || imp.specifier === "node:fs" || imp.specifier === "fs/promises" || imp.specifier === "node:fs/promises")) {
          addViolation("l0", file, imp.line, `Pure L0 module ${relToSrc} must not import filesystem (${imp.specifier})`);
        }
        if (target.kind === "src" && L0_FORBIDDEN_DIRS.has(target.topDir)) {
          addViolation("l0", file, imp.line, `src/shared must not import ${target.topDir} (${imp.specifier})`);
        } else if (
          target.kind === "repo" &&
          (target.relToRoot.startsWith("scripts/") || target.relToRoot === "package.json")
        ) {
          addViolation("l0", file, imp.line, `src/shared must not import ${target.relToRoot} (${imp.specifier})`);
        }
      }

      if (topDir === "adapters" && activeRules.has("l1")) {
        if (target.kind === "src" && !L1_ALLOWED_DIRS.has(target.topDir)) {
          addViolation("l1", file, imp.line, `src/adapters may only import shared/infra/adapters, found ${target.topDir} (${imp.specifier})`);
        } else if (target.kind === "repo") {
          const allowedMigrationScript =
            subDir === "external-bridges" &&
            ALLOWED_EXTERNAL_BRIDGE_SCRIPTS.has(target.relToRoot);
          if (!allowedMigrationScript) {
            addViolation("l1", file, imp.line, `src/adapters must not import ${target.relToRoot} (${imp.specifier})`);
          }
        }
      }

      if (topDir === "infra" && activeRules.has("l2")) {
        if (target.kind === "src" && !L2_ALLOWED_DIRS.has(target.topDir)) {
          addViolation("l2", file, imp.line, `src/infra may only import shared/infra, found ${target.topDir} (${imp.specifier})`);
        } else if (target.kind === "repo") {
          addViolation("l2", file, imp.line, `src/infra must not import ${target.relToRoot} (${imp.specifier})`);
        }
      }

      if (topDir === "account-gateway" && activeRules.has("l3-gateway")) {
        if (target.kind === "src" && target.topDir === "kernel") {
          addViolation("l3-gateway", file, imp.line, `src/account-gateway must not import src/kernel (${imp.specifier})`);
        } else if (target.kind === "src" && L3_FORBIDDEN_UPWARD_DIRS.has(target.topDir)) {
          addViolation("l3-gateway", file, imp.line, `src/account-gateway must not import L4 ${target.topDir} (${imp.specifier})`);
        }
      }

      if (topDir === "kernel" && activeRules.has("l3-kernel")) {
        if (target.kind === "src" && target.topDir === "account-gateway") {
          addViolation("l3-kernel", file, imp.line, `src/kernel must not import src/account-gateway (${imp.specifier})`);
        } else if (target.kind === "src" && L3_FORBIDDEN_UPWARD_DIRS.has(target.topDir)) {
          addViolation("l3-kernel", file, imp.line, `src/kernel must not import L4 ${target.topDir} (${imp.specifier})`);
        }
      }

      if (topDir === "renderer" && activeRules.has("l4-renderer")) {
        if (target.kind === "src" && L4_RENDERER_FORBIDDEN_DIRS.has(target.topDir)) {
          addViolation("l4-renderer", file, imp.line, `src/renderer must not import src/${target.topDir} (${imp.specifier})`);
        }
      }

      if (topDir === "renderer" && target.kind === "src" && target.topDir === "renderer") {
        const targetSub = target.relToSrc.split("/")[1] ?? "";
        for (const layer of FE_LAYER_FORBIDDEN) {
          if (activeRules.has(layer.rule) && relToSrc.startsWith(layer.prefix) && layer.forbidden.includes(targetSub)) {
            addViolation(
              layer.rule,
              file,
              imp.line,
              `src/${layer.prefix.slice(0, -1)} must not import src/renderer/${targetSub} (${imp.specifier})`,
            );
          }
        }
        if (activeRules.has("fe-no-sibling-features") && relToSrc.startsWith(FE_FEATURE_PREFIX)) {
          const ownFeature = relToSrc.split("/")[2] ?? "";
          if (targetSub === "features") {
            const targetFeature = target.relToSrc.split("/")[2] ?? "";
            if (targetFeature && targetFeature !== ownFeature) {
              addViolation(
                "fe-no-sibling-features",
                file,
                imp.line,
                `features/${ownFeature} must not import sibling feature features/${targetFeature} (${imp.specifier}); lift shared code into widgets/ or store/`,
              );
            }
          } else if (targetSub === "components") {
            addViolation("fe-no-sibling-features", file, imp.line, `features/${ownFeature} must not import legacy src/renderer/components (${imp.specifier})`);
          }
        }
      }

      if (
        (topDir === "main" || topDir === "bridge" || topDir === "cli" || topDir === "mcp") &&
        activeRules.has("l4-shells")
      ) {
        const forbiddenTargets =
          topDir === "main"
            ? new Set(["kernel", "account-gateway", "renderer", "adapters"])
            : topDir === "bridge"
              ? new Set(["kernel", "account-gateway", "renderer"])
              : topDir === "mcp"
                ? new Set(["kernel", "account-gateway", "renderer", "main"])
                : new Set(["kernel", "account-gateway", "renderer", "main"]);
        if (target.kind === "src" && forbiddenTargets.has(target.topDir)) {
          const exemptSet = L4_SHELL_TODO_EXEMPTIONS.get(relToSrc);
          if (!exemptSet?.has(imp.specifier)) {
            addViolation(
              "l4-shells",
              file,
              imp.line,
              `L4 src/${topDir} must not import src/${target.topDir} (${imp.specifier})`,
            );
          }
        }
      }
    }

    if (topDir !== "adapters" && activeRules.has("legacy-paths")) {
      for (const str of strings) {
        for (const pattern of LEGACY_PATH_PATTERNS) {
          if (pattern.re.test(str.text)) {
            addViolation(
              "legacy-paths",
              file,
              str.line,
              `Hardcoded legacy path literal "${pattern.name}" outside src/adapters/`,
            );
          }
        }
      }
    }
  }

  if (activeRules.has("l4-renderer")) {
    const viewCachePath = path.resolve(srcDir, "renderer/store/viewCache.ts");
    if (fs.existsSync(viewCachePath)) {
      addViolation("l4-renderer", viewCachePath, 1, "src/renderer/store/viewCache.ts must not exist");
    }
  }

  if (activeRules.has("scripts")) {
    const scriptsDir = path.resolve(repoRoot, "scripts");
    const scriptFiles = collectScriptFiles(scriptsDir).sort();
    for (const sfile of scriptFiles) {
      const relToRoot = toPosix(path.relative(repoRoot, sfile));
      const stext = fs.readFileSync(sfile, "utf8");
      const { imports, strings } = extractImports(stext);
      if (!isVerificationHarnessScript(relToRoot)) {
        for (const imp of imports) {
          const target = classifySpecifier(imp.specifier, sfile, srcDir, repoRoot);
          if (target.kind === "src") {
            addViolation(
              "scripts",
              sfile,
              imp.line,
              `scripts/ must not import src/${target.topDir} (${imp.specifier})`,
            );
          }
        }
      }
      if (!SCRIPTS_ALLOWED_LEGACY_FILES.has(relToRoot) && !isVerificationHarnessScript(relToRoot)) {
        for (const str of strings) {
          for (const pattern of LEGACY_PATH_PATTERNS) {
            if (pattern.re.test(str.text)) {
              addViolation(
                "scripts",
                sfile,
                str.line,
                `Hardcoded legacy path literal "${pattern.name}" in ${relToRoot}`,
              );
            }
          }
        }
      }
    }
  }

  if (activeRules.has("cycles")) {
    for (const msg of findImportCycles(files, parsedMap, srcDir, repoRoot)) {
      addViolation("cycles", null, 0, msg);
    }
  }

  if (activeRules.has("redlines")) {
    const protocolFile = path.resolve(srcDir, "shared/protocol.ts");
    if (!fs.existsSync(protocolFile)) {
      addViolation("redlines", protocolFile, 0, "Missing src/shared/protocol.ts");
    } else {
      const protocolSrc = fs.readFileSync(protocolFile, "utf8");
      if (!/export\s+const\s+PROTOCOL_VERSION\s*=\s*1\b/.test(protocolSrc)) {
        addViolation("redlines", protocolFile, 0, "PROTOCOL_VERSION must equal 1 in src/shared/protocol.ts");
      }
    }

    const dbFile = path.resolve(srcDir, "kernel/db.ts");
    if (!fs.existsSync(dbFile)) {
      addViolation("redlines", dbFile, 0, "Missing src/kernel/db.ts");
    } else {
      const dbSrc = fs.readFileSync(dbFile, "utf8");
      if (!/export\s+const\s+CURRENT_DB_SCHEMA_VERSION\s*=\s*1\b/.test(dbSrc)) {
        addViolation("redlines", dbFile, 0, "CURRENT_DB_SCHEMA_VERSION must equal 1 in src/kernel/db.ts");
      }
      const tableMatches = dbSrc.match(/\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/gi) ?? [];
      if (tableMatches.length !== EXPECTED_DB_TABLE_COUNT) {
        addViolation(
          "redlines",
          dbFile,
          0,
          `src/kernel/db.ts must maintain exactly ${EXPECTED_DB_TABLE_COUNT} tables, found ${tableMatches.length}`,
        );
      }
    }

    const renewalOwnershipFile = path.resolve(srcDir, "shared/renewalOwnership.ts");
    if (!fs.existsSync(renewalOwnershipFile)) {
      addViolation("redlines", renewalOwnershipFile, 0, "Missing src/shared/renewalOwnership.ts");
    } else {
      const sha = createHash("sha256").update(fs.readFileSync(renewalOwnershipFile)).digest("hex");
      if (sha !== RENEWAL_OWNERSHIP_SHA256) {
        addViolation(
          "redlines",
          renewalOwnershipFile,
          0,
          `src/shared/renewalOwnership.ts is frozen (expected sha256 ${RENEWAL_OWNERSHIP_SHA256}, got ${sha})`,
        );
      }
    }
  }

  if (activeRules.has("no-voice")) {
    const voiceRe = /VoiceDictation|localVoiceAsr|sensevoice|\/api\/voice/i;
    const srcVoiceMediaRe = /\b(?:getUserMedia|MediaRecorder)\b/;
    const scanDirs = [srcDir, path.resolve(repoRoot, "scripts")];
    const collectAllFiles = (dir, out = []) => {
      if (!fs.existsSync(dir)) return out;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "__pycache__" || entry.name === ".git") continue;
          collectAllFiles(full, out);
        } else if (entry.isFile()) {
          out.push(full);
        }
      }
      return out;
    };
    const selfPath = path.resolve(repoRoot, "scripts/verify-arch.mjs");
    for (const rootDir of scanDirs) {
      const isSrcDir = rootDir === srcDir;
      for (const candidate of collectAllFiles(rootDir).sort()) {
        if (path.resolve(candidate) === selfPath) continue;
        if (/\.(?:png|ico|icns|pyc|woff2?|ttf|wasm)$/i.test(candidate)) continue;
        const isSrcNonTest = isSrcDir && !/\.test\.(?:ts|tsx|js|mjs)$/i.test(candidate);
        const text = fs.readFileSync(candidate, "utf8");
        const lines = text.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (voiceRe.test(lines[idx])) {
            addViolation("no-voice", candidate, idx + 1, `Forbidden voice reference matched (${voiceRe})`);
            break;
          }
          if (isSrcNonTest && srcVoiceMediaRe.test(lines[idx])) {
            addViolation("no-voice", candidate, idx + 1, `Forbidden voice capture API matched in src/** (${srcVoiceMediaRe})`);
            break;
          }
        }
      }
    }
  }

  if (activeRules.has("single-secret-box")) {
    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      if (relToSrc === SINGLE_SECRET_BOX_OWNER) continue;
      const { code, offsets } = parsedMap.get(file);
      for (const m of code.matchAll(SECRET_BOX_CIPHER_RE)) {
        addViolation(
          "single-secret-box",
          file,
          lineAtOffset(offsets, m.index),
          `Only src/${SINGLE_SECRET_BOX_OWNER} may use ${m[0]}`,
        );
      }
    }
  }

  if (activeRules.has("single-alert-engine")) {
    for (const retired of [
      "kernel/evolution/briefService.ts",
      "kernel/friction/analyzer.ts",
      "kernel/modules/friction.ts",
      "renderer/telemetry/uxSensor.ts",
      "infra/uxSensorStore.ts",
      "main/uxSensorStore.ts",
      "shared/uxSensorSchema.ts",
    ]) {
      const file = path.resolve(srcDir, retired);
      if (fs.existsSync(file)) addViolation("single-alert-engine", file, 1, `src/${retired} must not exist`);
    }
    const alertDedupePath = path.resolve(srcDir, FORBIDDEN_ALERT_DEDUPE_REL);
    if (fs.existsSync(alertDedupePath)) {
      addViolation(
        "single-alert-engine",
        alertDedupePath,
        1,
        `src/${FORBIDDEN_ALERT_DEDUPE_REL} must not exist`,
      );
    }
    for (const file of files) {
      const { text } = parsedMap.get(file);
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const m = lines[idx].match(SINGLE_ALERT_ENGINE_RE);
        if (m) {
          addViolation(
            "single-alert-engine",
            file,
            idx + 1,
            `Forbidden legacy alert reference "${m[0]}" (single-alert-engine)`,
          );
        }
      }
    }
    const scriptsDir = path.resolve(repoRoot, "scripts");
    const selfPath = path.resolve(repoRoot, "scripts/verify-arch.mjs");
    for (const sfile of collectScriptFiles(scriptsDir).sort()) {
      const relToRoot = toPosix(path.relative(repoRoot, sfile));
      if (path.resolve(sfile) === selfPath || isVerificationHarnessScript(relToRoot)) continue;
      const lines = fs.readFileSync(sfile, "utf8").split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const m = lines[idx].match(SINGLE_ALERT_ENGINE_RE);
        if (m) {
          addViolation(
            "single-alert-engine",
            sfile,
            idx + 1,
            `Forbidden legacy alert reference "${m[0]}" in ${relToRoot} (single-alert-engine)`,
          );
        }
      }
    }
  }

  if (activeRules.has("no-first-run-prepare")) {
    for (const file of files) {
      const { text } = parsedMap.get(file);
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const m = lines[idx].match(NO_FIRST_RUN_PREPARE_RE);
        if (m) {
          addViolation(
            "no-first-run-prepare",
            file,
            idx + 1,
            `Forbidden first-run prepare reference "${m[0]}" (no-first-run-prepare)`,
          );
        }
      }
    }
    const scriptsDir = path.resolve(repoRoot, "scripts");
    const selfPath = path.resolve(repoRoot, "scripts/verify-arch.mjs");
    for (const sfile of collectScriptFiles(scriptsDir).sort()) {
      if (path.resolve(sfile) === selfPath) continue;
      const relToRoot = toPosix(path.relative(repoRoot, sfile));
      const lines = fs.readFileSync(sfile, "utf8").split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const m = lines[idx].match(NO_FIRST_RUN_PREPARE_RE);
        if (m) {
          addViolation(
            "no-first-run-prepare",
            sfile,
            idx + 1,
            `Forbidden first-run prepare reference "${m[0]}" in ${relToRoot} (no-first-run-prepare)`,
          );
        }
      }
    }
  }

  if (activeRules.has("no-new-empty-catch")) {
    const tierScanners = [
      {
        tier: "L2/L3",
        dirs: EMPTY_CATCH_L2_L3_DIRS,
        scanners: [
          {
            label: "empty/void .catch()",
            re: EMPTY_CATCH_RE,
            ceilings: EMPTY_CATCH_FILE_CEILINGS,
            baselineTotal: EMPTY_CATCH_BASELINE_TOTAL,
          },
          {
            label: "empty/void catch {}",
            re: EMPTY_TRY_CATCH_RE,
            ceilings: EMPTY_TRY_CATCH_FILE_CEILINGS,
            baselineTotal: EMPTY_TRY_CATCH_BASELINE_TOTAL,
          },
        ],
      },
      {
        tier: "L4",
        dirs: EMPTY_CATCH_L4_DIRS,
        scanners: [
          {
            label: "empty/void .catch()",
            re: EMPTY_CATCH_RE,
            ceilings: L4_EMPTY_CATCH_FILE_CEILINGS,
            baselineTotal: L4_EMPTY_CATCH_BASELINE_TOTAL,
          },
          {
            label: "empty/void catch {}",
            re: EMPTY_TRY_CATCH_RE,
            ceilings: L4_EMPTY_TRY_CATCH_FILE_CEILINGS,
            baselineTotal: L4_EMPTY_TRY_CATCH_BASELINE_TOTAL,
          },
        ],
      },
    ];
    for (const group of tierScanners) {
      const totals = group.scanners.map(() => 0);
      for (const file of files) {
        const relToSrc = toPosix(path.relative(srcDir, file));
        const topDir = relToSrc.split("/")[0];
        if (!group.dirs.has(topDir)) continue;
        const { code, offsets } = parsedMap.get(file);
        for (let i = 0; i < group.scanners.length; i++) {
          const scanner = group.scanners[i];
          const matches = [...code.matchAll(scanner.re)];
          const count = matches.length;
          totals[i] += count;
          const ceiling = scanner.ceilings.get(relToSrc) ?? 0;
          if (count > ceiling) {
            const firstExcess = matches[ceiling] ?? matches[0];
            const line = firstExcess ? lineAtOffset(offsets, firstExcess.index) : 1;
            addViolation(
              "no-new-empty-catch",
              file,
              line,
              `${group.tier} ${scanner.label} count ${count} exceeds ceiling ${ceiling} for src/${relToSrc}`,
            );
          }
        }
      }
      for (let i = 0; i < group.scanners.length; i++) {
        const scanner = group.scanners[i];
        if (totals[i] > scanner.baselineTotal) {
          addViolation(
            "no-new-empty-catch",
            null,
            0,
            `Total ${group.tier} ${scanner.label} count ${totals[i]} exceeds baseline ${scanner.baselineTotal}`,
          );
        }
      }
    }
  }

  if (activeRules.has("fe-no-sibling-features")) {
    const legacyDir = path.resolve(srcDir, FE_LEGACY_FLAT_DIR);
    if (fs.existsSync(legacyDir)) {
      const legacyFiles = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.(?:ts|tsx|mts|cts|js|jsx)$/.test(entry.name)) legacyFiles.push(full);
        }
      };
      walk(legacyDir);
      for (const legacy of legacyFiles.sort()) {
        addViolation(
          "fe-no-sibling-features",
          legacy,
          1,
          "legacy flat src/renderer/components/ must not contain source files (use ui/ store/ widgets/ features/)",
        );
      }
    }
  }

  if (activeRules.has("fe-no-html5-draggable") || activeRules.has("fe-no-nested-max-h-scroll")) {
    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      if (!relToSrc.startsWith("renderer/")) continue;
      const { code, strings, offsets } = parsedMap.get(file);

      if (activeRules.has("fe-no-html5-draggable")) {
        for (const m of code.matchAll(FE_DRAGGABLE_ATTR_RE)) {
          const after = code.slice(m.index + m[0].length, m.index + m[0].length + 40);
          const valueMatch = /^\s*=\s*(?:\{\s*([^}]*?)\s*\}|"__STR_(\d+)__")/.exec(after);
          if (valueMatch) {
            const value = valueMatch[1] ?? strings[Number(valueMatch[2])]?.text ?? "";
            if (value.trim() === "false") continue;
          } else if (/^\s*[?:]/.test(after)) {
            continue; // type annotation / object key, not a JSX attribute
          }
          const tag = findJsxTagBounds(code, m.index);
          const tagText = tag ? code.slice(tag.start, tag.end) : "";
          if (tag && FE_DRAGGABLE_NON_SORT_MARKER.test(tagText) && !/\bonDrop\b/.test(tagText)) continue;
          addViolation(
            "fe-no-html5-draggable",
            file,
            lineAtOffset(offsets, m.index),
            "native HTML5 `draggable` is forbidden in src/renderer (sorting must use ui/AppleSortable; only draggable={false} or the writeThreadDrag composer reference is allowed)",
          );
        }
        for (const m of code.matchAll(FE_DRAGGABLE_PROP_RE)) {
          addViolation("fe-no-html5-draggable", file, lineAtOffset(offsets, m.index), "native HTML5 `.draggable = …` is forbidden in src/renderer");
        }
        for (const m of code.matchAll(/\bsetAttribute\s*\(\s*"__STR_(\d+)__"\s*,\s*(?:"__STR_(\d+)__"|([^)]*))\)/g)) {
          if (strings[Number(m[1])]?.text !== "draggable") continue;
          const value = m[2] !== undefined ? strings[Number(m[2])]?.text : m[3]?.trim();
          if (value === "false") continue;
          addViolation("fe-no-html5-draggable", file, lineAtOffset(offsets, m.index), "native HTML5 setAttribute(\"draggable\") is forbidden in src/renderer");
        }
      }

      if (
        activeRules.has("fe-no-nested-max-h-scroll") &&
        (relToSrc.startsWith(FE_FEATURE_PREFIX) ||
          relToSrc === "renderer/App.tsx" ||
          relToSrc === "renderer/SpotlightApp.tsx")
      ) {
        const flagged = new Set();
        const flag = (line, sample) => {
          if (flagged.has(line)) return;
          flagged.add(line);
          addViolation(
            "fe-no-nested-max-h-scroll",
            file,
            line,
            `nested scroll trap: max-h-[…] combined with overflow-auto/overflow-y-auto inside a feature page (${sample.trim().slice(0, 80)}); let the page container scroll`,
          );
        };
        for (const str of strings) {
          if (hasNestedMaxHScroll(str.text)) flag(str.line, str.text);
        }
        for (const m of code.matchAll(/\bclassName\s*=\s*\{/g)) {
          const open = m.index + m[0].length - 1;
          let depth = 0;
          let end = -1;
          for (let i = open; i < code.length; i++) {
            if (code[i] === "{") depth++;
            else if (code[i] === "}") {
              depth--;
              if (depth === 0) {
                end = i;
                break;
              }
            }
          }
          if (end < 0) continue;
          const parts = [...code.slice(open, end).matchAll(/"__STR_(\d+)__"/g)].map((sm) => strings[Number(sm[1])]?.text ?? "");
          const joined = parts.join(" ");
          if (parts.length > 1 && hasNestedMaxHScroll(joined)) flag(lineAtOffset(offsets, m.index), joined);
        }
      }
    }
  }

  if (activeRules.has("file-size-ratchet")) {
    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      const { text } = parsedMap.get(file);
      const lineCount = countFileLines(text);
      const coreCeiling = CORE_SPLIT_FILE_CEILINGS.get(relToSrc);
      const ceiling = coreCeiling ?? DEFAULT_NEW_FILE_MAX_LINES;
      if (lineCount > ceiling) {
        const kind =
          coreCeiling !== undefined
            ? "core split ceiling"
            : "default max-lines ceiling";
        addViolation(
          "file-size-ratchet",
          file,
          lineCount,
          `src/${relToSrc} has ${lineCount} lines, exceeding ${kind} of ${ceiling} lines`,
        );
      }
    }
  }

  if (activeRules.has("single-writer-boundaries")) {
    const cliCatalogPath = path.resolve(srcDir, "cli/cliCatalog.ts");
    if (fs.existsSync(cliCatalogPath) && parsedMap.has(cliCatalogPath)) {
      const hasSharedSpecs = parsedMap
        .get(cliCatalogPath)
        .imports.some((imp) => /(?:^|\/)shared\/capabilitySpecs$/.test(imp.specifier));
      if (!hasSharedSpecs) {
        addViolation(
          "single-writer-boundaries",
          cliCatalogPath,
          1,
          "src/cli/cliCatalog.ts must import capability specs from src/shared/capabilitySpecs.ts",
        );
      }
    }

    const kernelCatalogPath = path.resolve(srcDir, "kernel/capabilityCatalog.ts");
    if (fs.existsSync(kernelCatalogPath) && parsedMap.has(kernelCatalogPath)) {
      const hasSharedSpecs = parsedMap
        .get(kernelCatalogPath)
        .imports.some((imp) => /(?:^|\/)shared\/capabilitySpecs$/.test(imp.specifier));
      if (!hasSharedSpecs) {
        addViolation(
          "single-writer-boundaries",
          kernelCatalogPath,
          1,
          "src/kernel/capabilityCatalog.ts must import capability specs from src/shared/capabilitySpecs.ts",
        );
      }
    }

    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      const topDir = relToSrc.split("/")[0];
      const { code, strings, imports, offsets } = parsedMap.get(file);

      // (a) Forbid kernel/sync layers from directly writing gateway/vault storage files.
      if (topDir === "kernel") {
        for (const str of strings) {
          if (FORBIDDEN_KERNEL_VAULT_FILENAME_RE.test(str.text)) {
            addViolation(
              "single-writer-boundaries",
              file,
              str.line,
              `src/kernel/** must not reference gateway/vault persistence file "${str.text}" (use credentialBundleOwner or /sync-apply)`,
            );
          }
        }

        const vaultTargetVars = new Set();
        for (const vm of code.matchAll(KERNEL_VAR_BIND_RE)) {
          if (GATEWAY_VAULT_PATH_RE.test(reconstructStrings(vm[2], strings))) {
            vaultTargetVars.add(vm[1]);
          }
        }
        const varTargetRe =
          vaultTargetVars.size > 0
            ? new RegExp(`\\b(?:${[...vaultTargetVars].join("|")})\\b`)
            : null;

        for (const wm of code.matchAll(KERNEL_DIRECT_WRITE_FN_RE)) {
          const fnName = wm[1];
          const openParenIdx = wm.index + wm[0].length - 1;
          const args = extractCallArgs(code, openParenIdx);
          const targetArgs =
            fnName === "renameSync" || fnName === "rename"
              ? args.slice(0, 2)
              : args.slice(0, 1);
          const targetExpr = targetArgs.map((a) => reconstructStrings(a, strings)).join(" , ");
          if (GATEWAY_VAULT_PATH_RE.test(targetExpr) || (varTargetRe && varTargetRe.test(targetExpr))) {
            addViolation(
              "single-writer-boundaries",
              file,
              lineAtOffset(offsets, wm.index),
              "src/kernel/** must not write gateway/vault files directly (use credentialBundleOwner or /sync-apply)",
            );
          }
        }

        if (/(?:^|\/)[^/]*sync[^/]*\.(?:tsx?|mts|cts)$/i.test(relToSrc) || /\/sync\//.test(relToSrc)) {
          for (const bm of code.matchAll(SYNC_BYPASS_STORE_RE)) {
            addViolation(
              "single-writer-boundaries",
              file,
              lineAtOffset(offsets, bm.index),
              "Sync layer must not bypass credentialBundleOwner / gateway /sync-apply",
            );
          }
          for (const str of strings) {
            if (/account-gateway[/\\]mcp[/\\]overrides\.json/i.test(str.text)) {
              addViolation(
                "single-writer-boundaries",
                file,
                str.line,
                `Sync layer must not reference "${str.text}" directly (use credentialBundleOwner or /api/mcp/vault/sync-apply)`,
              );
            }
          }
        }
      }

      // (b) Forbid bypassing RoomService single writer to mutate RoomStore directly.
      if (relToSrc !== "kernel/rooms/roomService.ts" && relToSrc !== "kernel/rooms/roomStore.ts") {
        if (relToSrc !== "kernel/modules/rooms.ts") {
          for (const m of code.matchAll(/\bnew\s+RoomStore\s*\(/g)) {
            addViolation(
              "single-writer-boundaries",
              file,
              lineAtOffset(offsets, m.index),
              "Only RoomService (and modules/rooms.ts DI) may instantiate RoomStore",
            );
          }
        }
        const explicitRoomStoreWriteRe = new RegExp(
          `(?:^|[^a-zA-Z0-9_$])(?:roomStore|roomService\\.store)\\.(?:${ROOM_STORE_WRITE_METHODS})\\s*\\(`,
          "g",
        );
        for (const m of code.matchAll(explicitRoomStoreWriteRe)) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            "Bypassing RoomService via direct RoomStore write method is forbidden",
          );
        }
        const touchesRoomContext =
          relToSrc.startsWith("kernel/rooms/") ||
          relToSrc === "kernel/modules/rooms.ts" ||
          imports.some((imp) => /(?:^|\/)(?:roomStore|roomService)$/.test(imp.specifier)) ||
          /\b(?:RoomStore|RoomService|createRoomService)\b/.test(code);
        if (touchesRoomContext) {
          const storeVars = new Set(["store"]);
          for (const vm of code.matchAll(/\b(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*new\s+RoomStore\s*\(/g)) {
            storeVars.add(vm[1]);
          }
          const directStoreRe = new RegExp(
            `(?:^|[^a-zA-Z0-9_$])(?:(?:[a-zA-Z_$][a-zA-Z0-9_$]*\\.)*store|${[...storeVars].join("|")})\\.(?:${ROOM_STORE_WRITE_METHODS})\\s*\\(`,
            "g",
          );
          for (const m of code.matchAll(directStoreRe)) {
            addViolation(
              "single-writer-boundaries",
              file,
              lineAtOffset(offsets, m.index),
              "Bypassing RoomService via direct RoomStore write method is forbidden",
            );
          }
        }
      }

      // (c) Forbid duplicating shared capability catalog definitions or declaring local catalogs.
      if (relToSrc !== "shared/capabilitySpecs.ts") {
        for (const m of code.matchAll(
          /\b(?:const|let|var|function)\s+(?:SHARED_CAPABILITY_SPECS|SHARED_CAPABILITY_SPEC_MAP|SHARED_GATEWAY_CONTROL_TOOLS)\b/g,
        )) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            "Duplicate capability spec declaration outside src/shared/capabilitySpecs.ts is forbidden",
          );
        }
      }
      if (relToSrc !== "kernel/capabilityCatalog.ts") {
        for (const m of code.matchAll(/\b(?:function|const|let|var)\s+buildCapabilityCatalog\b/g)) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            "Duplicate buildCapabilityCatalog declaration outside src/kernel/capabilityCatalog.ts is forbidden",
          );
        }
      }
      if ((topDir === "cli" && relToSrc !== "cli/cliCatalog.ts") || topDir === "mcp") {
        for (const m of code.matchAll(
          /\b(?:const|let|var|function)\s+(?:capabilityTools|gatewayControlTools|toolCatalog|workbenchTools)\b/g,
        )) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            `src/${topDir}/ must consume src/cli/cliCatalog.ts instead of re-declaring a local capability catalog`,
          );
        }
        for (const m of code.matchAll(/\bnew\s+Map\s*<\s*string\s*,\s*CapabilityTool\s*>/g)) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            `src/${topDir}/ must not construct a duplicate CapabilityTool registry Map`,
          );
        }
        for (const m of code.matchAll(/\b(?:toolCatalog|capabilityTools|workbenchMap)\s*\.set\s*\(/g)) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            `src/${topDir}/ must not mutate or build a separate capability catalog`,
          );
        }
        for (const m of code.matchAll(/\bgatewayControlCapabilities\s*[:=]/g)) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            `src/${topDir}/ must not hardcode gatewayControlCapabilities`,
          );
        }
        for (const m of code.matchAll(
          /\b(?:const|let|var)\s+\w+(?:\s*:\s*[^=]+)?\s*=\s*\[\s*\{[^[\]]*?(?:\bid\s*:\s*"__STR_\d+__"[^[\]]*?\bschema\s*:|\bschema\s*:[^[\]]*?\bid\s*:\s*"__STR_\d+__")/gs,
        )) {
          addViolation(
            "single-writer-boundaries",
            file,
            lineAtOffset(offsets, m.index),
            `src/${topDir}/ must not hardcode duplicate capability spec arrays`,
          );
        }
      }
    }
  }

  if (activeRules.has("unified-config-single-writer")) {
    const UNIFIED_CONFIG_DIRECT_PATH_RE = /(?:^|[/\\])modules[/\\]config(?:$|[/\\])/i;
    const UNIFIED_CONFIG_DIRECT_FILE_RE = /(?:^|[/\\])(?:CURRENT\.json|global-rules\.md)$/i;
    const UNIFIED_CONFIG_WRITER_NAMES =
      "commitUnifiedConfig|rollbackUnifiedConfig|updateUnifiedConfigLocal|mirrorCommittedRevisionFromPrimary";
    const UNIFIED_CONFIG_WRITER_ANY_RE = new RegExp(`\\b(?:${UNIFIED_CONFIG_WRITER_NAMES})\\b`, "g");
    const UNIFIED_CONFIG_WRITER_BARE_RE = new RegExp(`(?<![.\\w$])(?:${UNIFIED_CONFIG_WRITER_NAMES})\\b`, "g");
    const UNIFIED_CONFIG_JOIN_RESOLVE_RE = /(?:\bpath\s*\.\s*(?:join|resolve)|(?<![.\w$])(?:join|resolve))\s*\(/g;

    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      const { code, strings, imports, offsets } = parsedMap.get(file);

      // (1) Only src/infra/config/** may construct direct filesystem paths to modules/config
      //     or open createModuleStorage(..., "config").
      if (!relToSrc.startsWith("infra/config/")) {
        for (const str of strings) {
          if (UNIFIED_CONFIG_DIRECT_PATH_RE.test(str.text)) {
            addViolation(
              "unified-config-single-writer",
              file,
              str.line,
              `Only src/infra/config/** may construct direct paths to modules/config (found "${str.text}")`,
            );
          }
        }
        for (const cm of code.matchAll(/\bcreateModuleStorage\s*\(/g)) {
          const openParen = cm.index + cm[0].length - 1;
          const args = extractCallArgs(code, openParen);
          const moduleArg = args[1] ? reconstructStrings(args[1], strings).trim() : "";
          if (/^["']config["']$/.test(moduleArg)) {
            addViolation(
              "unified-config-single-writer",
              file,
              lineAtOffset(offsets, cm.index),
              `Only src/infra/config/** may call createModuleStorage(..., "config")`,
            );
          }
        }
        for (const pm of code.matchAll(UNIFIED_CONFIG_JOIN_RESOLVE_RE)) {
          const openParen = pm.index + pm[0].length - 1;
          const argsExpr = extractCallArgs(code, openParen)
            .map((arg) => reconstructStrings(arg, strings))
            .join(" , ");
          const hasModulesAndConfig =
            /["']modules["']/.test(argsExpr) && /["']config["']/.test(argsExpr);
          const hasConfigArtifact =
            UNIFIED_CONFIG_DIRECT_PATH_RE.test(argsExpr) ||
            /["'](?:CURRENT\.json|global-rules\.md)["']/.test(argsExpr) ||
            UNIFIED_CONFIG_DIRECT_FILE_RE.test(argsExpr);
          if (hasModulesAndConfig || hasConfigArtifact) {
            addViolation(
              "unified-config-single-writer",
              file,
              lineAtOffset(offsets, pm.index),
              `Only src/infra/config/** may construct filesystem paths into modules/config (${argsExpr.slice(0, 80)})`,
            );
          }
        }
      }

      // (2) Only src/infra/config/** and src/kernel/** may import or call unified config writers
      //     (src/account-gateway/** and other layers remain strictly read-only on unifiedConfigStore;
      //      HTTP client methods in src/shared/remoteClient/gatewayOps.ts do not import unifiedConfigStore).
      if (!relToSrc.startsWith("infra/config/") && !relToSrc.startsWith("kernel/")) {
        const importsStore = imports.some((imp) => /(?:^|\/)unifiedConfigStore(?:\.js)?$/.test(imp.specifier));
        const writerRe = importsStore ? UNIFIED_CONFIG_WRITER_ANY_RE : UNIFIED_CONFIG_WRITER_BARE_RE;
        if (relToSrc !== "shared/remoteClient/gatewayOps.ts" || importsStore) {
          for (const wm of code.matchAll(writerRe)) {
            addViolation(
              "unified-config-single-writer",
              file,
              lineAtOffset(offsets, wm.index),
              `Only src/infra/config/** and src/kernel/** may import or call "${wm[0]}" (unified-config-single-writer)`,
            );
          }
        }
      }
    }
  }

  if (activeRules.has("no-private-hardcoding")) {
    const selfPath = path.resolve(new URL(import.meta.url).pathname);
    const bridgeScriptPaths = [...ALLOWED_EXTERNAL_BRIDGE_SCRIPTS]
      .map((rel) => path.resolve(repoRoot, rel))
      .filter((p) => fs.existsSync(p));
    const targets = [
      ...files.map((file) => ({ file, text: parsedMap.get(file).text })),
      ...bridgeScriptPaths.map((file) => ({ file, text: fs.readFileSync(file, "utf8") })),
    ];
    for (const { file, text } of targets) {
      if (path.resolve(file) === selfPath) continue;
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        for (const { label, re } of PRIVATE_HARDCODING_PATTERNS) {
          const m = line.match(re);
          if (m) {
            addViolation(
              "no-private-hardcoding",
              file,
              idx + 1,
              `Private hardcoding (${label}) matched "${m[0]}"`,
            );
            break;
          }
        }
      }
    }
  }

  const CAPABILITY_REG_CALL_RE =
    /(?:definitions\s*\.\s*push|pushDef|pushCapability|upsertDefinition|registerCapability|capabilities\s*\.\s*register|\bregister)\s*\(/g;

  function findMatchingDelimiter(code, openIdx, openChar, closeChar) {
    let depth = 0;
    for (let i = openIdx; i < code.length; i++) {
      if (code[i] === openChar) depth++;
      else if (code[i] === closeChar) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  if (activeRules.has("capability-spec-executors")) {
    const specsPath = path.resolve(srcDir, "shared/capabilitySpecs.ts");
    if (fs.existsSync(specsPath) && parsedMap.has(specsPath)) {
      const specsParsed = parsedMap.get(specsPath);
      const specEntries = [];
      for (const m of specsParsed.code.matchAll(/\bdefineSpec\s*\(\s*"__STR_(\d+)__"/g)) {
        const str = specsParsed.strings[Number(m[1])];
        if (str?.text) {
          specEntries.push({ id: str.text, line: lineAtOffset(specsParsed.offsets, m.index) });
        }
      }
      if (specEntries.length > 0) {
        const executorIds = new Set();
        const catalogPath = path.resolve(srcDir, "kernel/capabilityCatalog.ts");
        if (fs.existsSync(catalogPath) && parsedMap.has(catalogPath)) {
          const { code, strings } = parsedMap.get(catalogPath);
          for (const m of code.matchAll(/\bbindHandler\b/g)) {
            let i = m.index + m[0].length;
            while (i < code.length && /\s/.test(code[i])) i++;
            if (code[i] === "<") {
              const end = findMatchingDelimiter(code, i, "<", ">");
              if (end < 0) continue;
              i = end + 1;
              while (i < code.length && /\s/.test(code[i])) i++;
            }
            if (code[i] === "(") {
              const tail = code.slice(i + 1, i + 40);
              const strMatch = /^\s*"__STR_(\d+)__"/.exec(tail);
              if (strMatch) {
                const s = strings[Number(strMatch[1])];
                if (s?.text) executorIds.add(s.text);
              }
            }
          }
          for (const m of code.matchAll(
            /\bfor\s*\(\s*const\s*\[\s*\w+\s*,\s*\w+\s*\]\s*of\s*\[([\s\S]*?)\](?:\s*as\s+const)?\s*\)\s*\{[\s\S]{0,400}?\bbindHandler\b/g,
          )) {
            for (const pair of m[1].matchAll(/\[\s*"__STR_(\d+)__"\s*,\s*"__STR_\d+__"\s*\]/g)) {
              const s = strings[Number(pair[1])];
              if (s?.text) executorIds.add(s.text);
            }
          }
        }
        for (const file of files) {
          const relToSrc = toPosix(path.relative(srcDir, file));
          if (!relToSrc.startsWith("kernel/")) continue;
          const { code, strings } = parsedMap.get(file);
          for (const cm of code.matchAll(CAPABILITY_REG_CALL_RE)) {
            const before = code.slice(Math.max(0, cm.index - 20), cm.index);
            if (/\bfunction\s+$/.test(before)) continue;
            const openParen = cm.index + cm[0].length - 1;
            const args = extractCallArgs(code, openParen).join(",");
            for (const im of args.matchAll(/\bid\s*:\s*"__STR_(\d+)__"/g)) {
              const s = strings[Number(im[1])];
              if (s?.text) executorIds.add(s.text);
            }
          }
          for (const lm of code.matchAll(
            /\bfor\s*\(\s*const\s+id\s+of\s*\[([^\]]+)\](?:\s*as\s+const)?\s*\)\s*\{\s*register\s*\(/g,
          )) {
            for (const sm of lm[1].matchAll(/"__STR_(\d+)__"/g)) {
              const s = strings[Number(sm[1])];
              if (s?.text) executorIds.add(s.text);
            }
          }
        }
        for (const spec of specEntries) {
          if (!executorIds.has(spec.id)) {
            addViolation(
              "capability-spec-executors",
              specsPath,
              spec.line,
              `SHARED_CAPABILITY_SPECS entry "${spec.id}" has no corresponding kernel executor`,
            );
          }
        }
      }
    }
  }

  if (activeRules.has("capability-live-modules")) {
    const domainsPath = path.resolve(srcDir, "kernel/modules/domains.ts");
    if (fs.existsSync(domainsPath) && parsedMap.has(domainsPath)) {
      const domainsParsed = parsedMap.get(domainsPath);
      const importByIdent = new Map();
      for (const m of domainsParsed.code.matchAll(
        /\bimport\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s+from\s*"__STR_(\d+)__"/g,
      )) {
        const spec = domainsParsed.strings[Number(m[2])]?.text;
        if (spec) importByIdent.set(m[1], spec);
      }
      const liveModuleIds = new Set();
      const domainsArrMatch = /\bexport\s+const\s+domains\s*=\s*\[([\s\S]*?)\]/.exec(domainsParsed.code);
      if (domainsArrMatch) {
        for (const rawIdent of domainsArrMatch[1].split(",")) {
          const ident = rawIdent.trim();
          if (!ident) continue;
          const spec = importByIdent.get(ident);
          let resolvedId = ident;
          if (spec) {
            const target = classifySpecifier(spec, domainsPath, srcDir, repoRoot);
            if (target.kind === "src") {
              const targetFile = resolveSourceTarget(target.resolved, new Set(files));
              if (targetFile && parsedMap.has(targetFile)) {
                const targetParsed = parsedMap.get(targetFile);
                const defMatch = /\bdefineDomain\s*\(\s*"__STR_(\d+)__"/.exec(targetParsed.code);
                if (defMatch) {
                  const idStr = targetParsed.strings[Number(defMatch[1])]?.text;
                  if (idStr) resolvedId = idStr;
                }
              }
            }
          }
          liveModuleIds.add(resolvedId);
        }
      }

      if (liveModuleIds.size > 0) {
        const allowedList = [...liveModuleIds].sort().join(", ");
        for (const file of files) {
          const relToSrc = toPosix(path.relative(srcDir, file));
          if (!relToSrc.startsWith("kernel/")) continue;
          const { code, strings, offsets } = parsedMap.get(file);
          for (const cm of code.matchAll(CAPABILITY_REG_CALL_RE)) {
            const before = code.slice(Math.max(0, cm.index - 20), cm.index);
            if (/\bfunction\s+$/.test(before)) continue;
            const openParen = cm.index + cm[0].length - 1;
            const closeParen = findMatchingDelimiter(code, openParen, "(", ")");
            if (closeParen < 0) continue;
            const callBody = code.slice(openParen + 1, closeParen);
            for (const mm of callBody.matchAll(/\bmoduleId\s*:\s*([^,\n}]+)/g)) {
              const rhs = mm[1];
              const qIdx = rhs.indexOf("?");
              const valueExpr = qIdx >= 0 ? rhs.slice(qIdx + 1) : rhs;
              for (const sm of valueExpr.matchAll(/"__STR_(\d+)__"/g)) {
                const modId = strings[Number(sm[1])]?.text;
                if (modId && !liveModuleIds.has(modId)) {
                  const absIdx = openParen + 1 + mm.index;
                  addViolation(
                    "capability-live-modules",
                    file,
                    lineAtOffset(offsets, absIdx),
                    `Capability moduleId "${modId}" is not in live domains (${allowedList})`,
                  );
                }
              }
            }
          }
        }

        const specsPath = path.resolve(srcDir, "shared/capabilitySpecs.ts");
        if (fs.existsSync(specsPath) && parsedMap.has(specsPath)) {
          const { code, strings, offsets } = parsedMap.get(specsPath);
          for (const mm of code.matchAll(/\bmoduleId\s*:\s*"__STR_(\d+)__"/g)) {
            const modId = strings[Number(mm[1])]?.text;
            if (modId && !liveModuleIds.has(modId)) {
              addViolation(
                "capability-live-modules",
                specsPath,
                lineAtOffset(offsets, mm.index),
                `Shared capability spec moduleId "${modId}" is not in live domains (${allowedList})`,
              );
            }
          }
        }

        const summariesPath = path.resolve(srcDir, "shared/capabilitySummaries.ts");
        if (fs.existsSync(summariesPath) && parsedMap.has(summariesPath)) {
          const { code, strings, offsets } = parsedMap.get(summariesPath);
          const fnMatch = /\bexport\s+function\s+resolveCapabilityModuleId\b[^{]*\{/.exec(code);
          if (fnMatch) {
            const openBrace = fnMatch.index + fnMatch[0].length - 1;
            const closeBrace = findMatchingDelimiter(code, openBrace, "{", "}");
            if (closeBrace > openBrace) {
              const body = code.slice(openBrace + 1, closeBrace);
              for (const rm of body.matchAll(/\breturn\s+"__STR_(\d+)__"/g)) {
                const modId = strings[Number(rm[1])]?.text;
                if (modId && !liveModuleIds.has(modId)) {
                  addViolation(
                    "capability-live-modules",
                    summariesPath,
                    lineAtOffset(offsets, openBrace + 1 + rm.index),
                    `resolveCapabilityModuleId returns "${modId}" which is not in live domains (${allowedList})`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  if (activeRules.has("single-model-curation")) {
    const VENDOR_BYPASS_RE = /\b(?:distinct)?vendors\s*\.\s*size\s*>=\s*\d+/gi;

    const contextPath = path.resolve(srcDir, "kernel/modules/context.ts");
    if (fs.existsSync(contextPath) && parsedMap.has(contextPath)) {
      const { code, strings, offsets } = parsedMap.get(contextPath);
      const descMatch = /\bconst\s+descriptors\s*=\s*\(\s*\)\s*=>/.exec(code);
      if (descMatch) {
        let depth = 0;
        let endIdx = code.length;
        for (let i = descMatch.index + descMatch[0].length; i < code.length; i++) {
          const ch = code[i];
          if (ch === "(" || ch === "{" || ch === "[") depth++;
          else if (ch === ")" || ch === "}" || ch === "]") {
            depth--;
            if (depth === 0 && ch === "}") {
              endIdx = i + 1;
              break;
            }
          } else if (ch === ";" && depth === 0) {
            endIdx = i + 1;
            break;
          }
        }
        const descSnippet = code.slice(descMatch.index, endIdx);
        if (!/\b(?:applyEntryModelVisibility|curateLiveModels)\s*\(/.test(descSnippet)) {
          addViolation(
            "single-model-curation",
            contextPath,
            lineAtOffset(offsets, descMatch.index),
            "descriptors() in src/kernel/modules/context.ts must project models through applyEntryModelVisibility / curateLiveModels",
          );
        }
      }
      for (const sm of code.matchAll(/\.id\s*!==\s*"__STR_(\d+)__"/g)) {
        const skippedId = strings[Number(sm[1])]?.text;
        const nearby = code.slice(sm.index, sm.index + 240);
        if (skippedId === "lenny" && /\bapplyEntryModelVisibility\s*\(/.test(nearby)) {
          addViolation(
            "single-model-curation",
            contextPath,
            lineAtOffset(offsets, sm.index),
            "src/kernel/modules/context.ts must not skip lenny from applyEntryModelVisibility",
          );
        }
      }
    }

    const opencodeAuthPath = path.resolve(srcDir, "kernel/agent/opencodeAuth.ts");
    if (fs.existsSync(opencodeAuthPath) && parsedMap.has(opencodeAuthPath)) {
      const { code, offsets } = parsedMap.get(opencodeAuthPath);
      if (!/\bcurateLiveModels\s*\(/.test(code)) {
        addViolation(
          "single-model-curation",
          opencodeAuthPath,
          1,
          "src/kernel/agent/opencodeAuth.ts must delegate visibility curation to curateLiveModels",
        );
      }
      for (const bm of code.matchAll(VENDOR_BYPASS_RE)) {
        addViolation(
          "single-model-curation",
          opencodeAuthPath,
          lineAtOffset(offsets, bm.index),
          `Forbidden vendor-count curation bypass "${bm[0]}" in src/kernel/agent/opencodeAuth.ts`,
        );
      }
    }

    const apiKeyProvidersPath = path.resolve(srcDir, "account-gateway/apiKeyProviders.ts");
    if (fs.existsSync(apiKeyProvidersPath) && parsedMap.has(apiKeyProvidersPath)) {
      const { code, offsets } = parsedMap.get(apiKeyProvidersPath);
      if (!/\bcurateLiveModels\s*\(/.test(code)) {
        addViolation(
          "single-model-curation",
          apiKeyProvidersPath,
          1,
          "src/account-gateway/apiKeyProviders.ts must delegate model curation to curateLiveModels",
        );
      }
      for (const bm of code.matchAll(VENDOR_BYPASS_RE)) {
        addViolation(
          "single-model-curation",
          apiKeyProvidersPath,
          lineAtOffset(offsets, bm.index),
          `Forbidden vendor-count curation bypass "${bm[0]}" in src/account-gateway/apiKeyProviders.ts`,
        );
      }
    }

    for (const file of files) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      if (
        (!relToSrc.startsWith("kernel/") && !relToSrc.startsWith("account-gateway/")) ||
        relToSrc === "kernel/agent/opencodeAuth.ts" ||
        relToSrc === "account-gateway/apiKeyProviders.ts"
      ) {
        continue;
      }
      const { code, offsets } = parsedMap.get(file);
      for (const bm of code.matchAll(VENDOR_BYPASS_RE)) {
        addViolation(
          "single-model-curation",
          file,
          lineAtOffset(offsets, bm.index),
          `Forbidden vendor-count curation bypass "${bm[0]}"`,
        );
      }
    }
  }

  const v038Ctx = {
    repoRoot,
    srcDir,
    files,
    parsedMap,
    addViolation,
    toPosix,
    lineAtOffset,
    extractImports,
    extractCallArgs,
    findMatchingDelimiter,
    reconstructStrings,
    classifySpecifier,
    hasNestedMaxHScroll,
  };
  if (activeRules.has("single-bot-chat-controller")) {
    checkSingleBotChatController(v038Ctx);
  }
  if (activeRules.has("capability-exposure-consistency")) {
    checkCapabilityExposureConsistency(v038Ctx);
  }
  if (activeRules.has("dynamic-mutation-contract")) {
    checkDynamicMutationContract(v038Ctx);
  }
  if (activeRules.has("upgrade-artifact-consistency")) {
    checkUpgradeArtifactConsistency(v038Ctx);
  }

  checkV0316(v038Ctx, activeRules);

  const elapsedMs = Math.round(performance.now() - started);
  return {
    ok: violations.length === 0,
    rules: [...activeRules],
    filesScanned: files.length,
    elapsedMs,
    violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    const result = runVerifyArch();
    if (result.ok) {
      console.log(
        `[verify:arch] PASS (${result.filesScanned} files, rules=[${result.rules.join(",")}], ${result.elapsedMs}ms)`,
      );
      process.exit(0);
    } else {
      console.error(
        `[verify:arch] FAIL: ${result.violations.length} violation(s) (${result.filesScanned} files, rules=[${result.rules.join(",")}], ${result.elapsedMs}ms)`,
      );
      for (const v of result.violations) {
        const loc = v.file ? `${v.file}${v.line ? `:${v.line}` : ""}` : "<graph>";
        console.error(`  [${v.rule}] ${loc} - ${v.detail}`);
      }
      process.exit(1);
    }
  } catch (err) {
    console.error(`[verify:arch] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
