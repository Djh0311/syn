import fs from "node:fs";
import path from "node:path";

const BOT_CHAT_SHELL_FILES = new Set([
  "renderer/SpotlightApp.tsx",
  "renderer/widgets/AppShell/BotShortcut.tsx",
  "renderer/features/chat/BotDraftChatView.tsx",
  "renderer/features/chat/ActiveThreadView.tsx",
]);

const BOT_RESET_ALLOWED_RENDERER_FILES = new Set([
  "renderer/store/useBotChatController.ts",
  "renderer/store/workbenchStore.ts",
]);

const RENDERER_ENTRY_SHELLS = new Set([
  "renderer/App.tsx",
  "renderer/SpotlightApp.tsx",
]);

const ENTRY_SHELL_FORBIDDEN_SUBDIRS = new Set(["components", "mascot"]);

// Documented non-direct `syn-local` exclusions in src/account-gateway/synHubLocalBridge.ts:
// live session/thread/queue/worktree/project/terminal control, self-replacement, auth tokens, and legacy meta aliases.
// Every other excluded capability (especially browser_* and direct core tools) MUST be exposed in CORE_MCP_TOOL_NAMES.
const SYN_LOCAL_GOVERNED_EXCLUSIONS = new Set([
  // Live thread / queue / session control
  "steer_thread",
  "wait_threads",
  "read_queue",
  "mutate_queue",
  "set_session_mcp",
  "send_message",
  "send_bot_message",
  "queue_message",
  "create_thread",
  "cancel_thread",
  "update_thread",
  "fork_thread",
  "compact_thread",
  "handoff_thread",
  "distill_thread",
  "cancel_auto_resume",
  // Project CRUD
  "create_project",
  "update_project",
  "delete_project",
  // Worktree lifecycle
  "get_thread_worktree",
  "merge_thread_worktree",
  "abort_thread_worktree_merge",
  "thread_worktree_cleanup",
  "discard_thread_worktree",
  // UI preview & terminal control
  "open_file_preview",
  "list_terminals",
  "read_terminal",
  // Desktop / backend binary self-replacement
  "desktop_upgrade_apply",
  "upgrade_apply",
  "upgrade_rollback",
  "desktop_upgrade_rollback",
  // Auth tokens, credential config mutations & legacy meta aliases
  "issue_token",
  "revoke_token",
  "manus_config_set",
  "invoke_command",
  "list_capabilities",
]);

const RELEASE_ARTIFACT_CONSUMERS = [
  { rel: "src/shared/releaseArtifacts.ts", allowBridge: false },
  { rel: "src/shared/selfUpgrade.ts", allowBridge: true },
  { rel: "tsdown.config.ts", allowBridge: true },
  { rel: "build/electron-builder.config.mjs", allowBridge: false },
  { rel: "scripts/pack-win-delta.mjs", allowBridge: false },
  { rel: "scripts/syn-release.mjs", allowBridge: false },
  { rel: "scripts/verify-smoke-real.mjs", allowBridge: false },
  { rel: "scripts/publish-oracle-release.mjs", allowBridge: false },
];

const REQUIRED_LONG_TIMEOUT_CAPABILITIES = [
  "agent_updates_upgrade",
  "agent_updates_check",
  "fleet_upgrade_check_feed",
  "gateway_apikey_provider_verify",
];

function checkNestedScrollTrapInFile(rule, file, parsed, ctx) {
  const { code, strings, offsets } = parsed;
  const flagged = new Set();
  const flag = (line, sample) => {
    if (flagged.has(line)) return;
    flagged.add(line);
    ctx.addViolation(
      rule,
      file,
      line,
      `nested scroll trap in ${ctx.toPosix(path.relative(ctx.repoRoot, file))}: max-h-[…] combined with overflow-auto/overflow-y-auto (${sample.trim().slice(0, 80)})`,
    );
  };
  for (const str of strings) {
    if (ctx.hasNestedMaxHScroll(str.text)) flag(str.line, str.text);
  }
  for (const m of code.matchAll(/\bclassName\s*=\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const end = ctx.findMatchingDelimiter(code, open, "{", "}");
    if (end < 0) continue;
    const parts = [...code.slice(open, end).matchAll(/"__STR_(\d+)__"/g)].map((sm) => strings[Number(sm[1])]?.text ?? "");
    const joined = parts.join(" ");
    if (parts.length > 1 && ctx.hasNestedMaxHScroll(joined)) {
      flag(ctx.lineAtOffset(offsets, m.index), joined);
    }
  }
}

export function checkSingleBotChatController(ctx) {
  const rule = "single-bot-chat-controller";
  for (const file of ctx.files) {
    const relToSrc = ctx.toPosix(path.relative(ctx.srcDir, file));
    if (!relToSrc.startsWith("renderer/")) continue;
    const parsed = ctx.parsedMap.get(file);
    const { code, strings, imports, offsets } = parsed;

    // 1. Entry shells (App.tsx & SpotlightApp.tsx): cover legacy/mascot imports and scroll traps
    //    while allowing legitimate entry imports (features/, widgets/, store/, ui/, telemetry/).
    if (RENDERER_ENTRY_SHELLS.has(relToSrc)) {
      for (const imp of imports) {
        const target = ctx.classifySpecifier(imp.specifier, file, ctx.srcDir, ctx.repoRoot);
        if (target.kind === "src" && target.topDir === "renderer") {
          const targetSub = target.relToSrc.split("/")[1] ?? "";
          if (ENTRY_SHELL_FORBIDDEN_SUBDIRS.has(targetSub)) {
            ctx.addViolation(
              rule,
              file,
              imp.line,
              `src/${relToSrc} must not import src/renderer/${targetSub} (${imp.specifier})`,
            );
          }
        }
      }
      checkNestedScrollTrapInFile(rule, file, parsed, ctx);
    }

    // 2. Forbid hand-built /api/bots/.../reset URLs and direct resetBot calls anywhere in src/renderer/** outside single controller/store entry.
    if (!BOT_RESET_ALLOWED_RENDERER_FILES.has(relToSrc)) {
      const flaggedResetLines = new Set();
      const flagReset = (line, snippet) => {
        if (flaggedResetLines.has(line)) return;
        flaggedResetLines.add(line);
        ctx.addViolation(
          rule,
          file,
          line,
          `Hand-built /api/bots/.../reset URL is forbidden outside useBotChatController/workbenchStore/remoteClient (${snippet.slice(0, 80)})`,
        );
      };
      for (const str of strings) {
        if (/\/api\/bots\/[^"'`\s]*\/reset(?:\b|[/?#]|$)/i.test(str.text)) {
          flagReset(str.line, str.text);
        }
      }
      const codeLines = code.split("\n");
      const reconstructedLines = codeLines.map((line) => ctx.reconstructStrings(line, strings));
      for (let i = 0; i < reconstructedLines.length; i++) {
        const windowText = reconstructedLines.slice(i, Math.min(reconstructedLines.length, i + 3)).join(" ");
        if (
          /\/api\/bots\/[\s\S]{0,160}?\/reset\b/i.test(windowText) ||
          /["']\/api\/bots\/?["'][\s\S]{0,160}?["']\/?reset["']/i.test(windowText)
        ) {
          if (/\/api\/bots\b/i.test(reconstructedLines[i])) {
            flagReset(i + 1, reconstructedLines[i].trim());
          }
        }
      }

      const flaggedDirectResetLines = new Set();
      const flagDirectReset = (line, detail) => {
        if (flaggedDirectResetLines.has(line)) return;
        flaggedDirectResetLines.add(line);
        ctx.addViolation(rule, file, line, detail);
      };
      for (const m of code.matchAll(/\bresetBot\s*(?:\?\.)?\s*(?:\(|\.\s*(?:call|apply|bind)\s*\()/g)) {
        flagDirectReset(
          ctx.lineAtOffset(offsets, m.index),
          `src/${relToSrc} must route bot resets through resetBotSession/useBotChatController instead of calling resetBot directly`,
        );
      }
      for (const m of code.matchAll(/(?:\?\.)?\[\s*"__STR_(\d+)__"\s*\]\s*(?:\?\.)?\s*(?:\(|\.\s*(?:call|apply|bind)\s*\()/g)) {
        if (strings[Number(m[1])]?.text === "resetBot") {
          flagDirectReset(
            ctx.lineAtOffset(offsets, m.index),
            `src/${relToSrc} must route bot resets through resetBotSession/useBotChatController instead of calling ["resetBot"] directly`,
          );
        }
      }
    }

    // 3. Forbid post-send updateThreadPermissionMode & direct sendBotMessage/submitBotMessage/resetBot (including optional chaining) in bot chat shells.
    if (BOT_CHAT_SHELL_FILES.has(relToSrc)) {
      if (relToSrc !== "renderer/features/chat/ActiveThreadView.tsx") {
        for (const m of code.matchAll(/\bupdateThreadPermissionMode\b/g)) {
          ctx.addViolation(
            rule,
            file,
            ctx.lineAtOffset(offsets, m.index),
            `src/${relToSrc} must not call updateThreadPermissionMode (first-turn permission must submit atomically via useBotChatController)`,
          );
        }
      }
      const flaggedBotSendKeys = new Set();
      const flagBotSend = (line, methodName) => {
        const key = `${line}:${methodName}`;
        if (flaggedBotSendKeys.has(key)) return;
        flaggedBotSendKeys.add(key);
        ctx.addViolation(
          rule,
          file,
          line,
          `src/${relToSrc} must route bot sends through useBotChatController instead of calling ${methodName} directly`,
        );
      };
      for (const m of code.matchAll(
        /\b(sendBotMessage|submitBotMessage)\s*(?:\?\.)?\s*(?:\(|\.\s*(?:call|apply|bind)\s*\()/g,
      )) {
        flagBotSend(ctx.lineAtOffset(offsets, m.index), m[1]);
      }
      for (const m of code.matchAll(
        /(?:\?\.)?\[\s*"__STR_(\d+)__"\s*\]\s*(?:\?\.)?\s*(?:\(|\.\s*(?:call|apply|bind)\s*\()/g,
      )) {
        const methodName = strings[Number(m[1])]?.text;
        if (methodName === "sendBotMessage" || methodName === "submitBotMessage") {
          flagBotSend(ctx.lineAtOffset(offsets, m.index), methodName);
        }
      }
      for (const m of parsed.text.matchAll(/\/api\/bots\/[^\s"'`]*\/messages\b/g)) {
        ctx.addViolation(
          rule,
          file,
          ctx.lineAtOffset(offsets, m.index),
          `src/${relToSrc} must route assistant messages through useBotChatController instead of calling /api/bots/.../messages directly`,
        );
      }
    }

    if (relToSrc === "renderer/store/useBotChatController.ts") {
      for (const m of code.matchAll(/\b(?:steerMessageToNode|queueMessageToNode)\s*(?:\?\.)?\s*(?:\(|\.\s*(?:call|apply|bind)\s*\()/g)) {
        ctx.addViolation(
          rule,
          file,
          ctx.lineAtOffset(offsets, m.index),
          "src/renderer/store/useBotChatController.ts must route all assistant message delivery through submitBotMessage",
        );
      }
    }

    // 4. Forbid competing localStorage / persistedState mascot binding persistence in SpotlightApp.tsx.
    if (relToSrc === "renderer/SpotlightApp.tsx") {
      for (const m of code.matchAll(/\blocalStorage\b/g)) {
        ctx.addViolation(
          rule,
          file,
          ctx.lineAtOffset(offsets, m.index),
          "src/renderer/SpotlightApp.tsx must not use localStorage (mascot binding single source of truth is main-process mascot-state.json + syn:mascot-state IPC)",
        );
      }
      for (const m of code.matchAll(/\b(?:readPersisted|writePersisted|usePersistedState)\s*\(/g)) {
        ctx.addViolation(
          rule,
          file,
          ctx.lineAtOffset(offsets, m.index),
          `src/renderer/SpotlightApp.tsx must not persist competing state via ${m[0].replace(/\($/, "").trim()}`,
        );
      }
    }
  }
}

function parseNamedStringList(parsed, declRe, openChar, closeChar, findMatchingDelimiter, lineAtOffset) {
  const m = declRe.exec(parsed.code);
  if (!m) return null;
  const openIdx = parsed.code.indexOf(openChar, m.index + m[0].length - 1);
  if (openIdx < 0) return null;
  const closeIdx = findMatchingDelimiter(parsed.code, openIdx, openChar, closeChar);
  if (closeIdx < 0) return null;
  const body = parsed.code.slice(openIdx + 1, closeIdx);
  const out = new Map();
  for (const sm of body.matchAll(/"__STR_(\d+)__"/g)) {
    const str = parsed.strings[Number(sm[1])];
    if (str?.text && !out.has(str.text)) {
      out.set(str.text, lineAtOffset(parsed.offsets, openIdx + 1 + sm.index));
    }
  }
  return out;
}

function classifyTopLevelMutating(topLevelObjText) {
  const match = /(?:^|[,\s])mutating\s*:\s*([^,}]*)/.exec(topLevelObjText);
  if (!match) return { kind: "omitted", raw: "" };
  const raw = match[1].trim();
  if (raw === "true") return { kind: "true", raw };
  if (raw === "false") return { kind: "false", raw };
  return { kind: "expression", raw: raw || "<expression>" };
}

function parseSharedCapabilitySpecs(parsed, ctx) {
  const out = new Map();
  for (const m of parsed.code.matchAll(/\bdefineSpec\s*\(/g)) {
    const openParen = m.index + m[0].length - 1;
    const args = ctx.extractCallArgs(parsed.code, openParen);
    if (!args.length) continue;
    const idMatch = /^\s*"__STR_(\d+)__"/.exec(args[0]);
    if (!idMatch) continue;
    const id = parsed.strings[Number(idMatch[1])]?.text;
    if (!id) continue;
    let mutating = "omitted";
    if (args[2]) {
      const optsTop = extractTopLevelObjectText(args[2]);
      mutating = classifyTopLevelMutating(optsTop).kind;
    }
    out.set(id, { mutating, line: ctx.lineAtOffset(parsed.offsets, m.index) });
  }
  return out;
}

function parseCheatSheetDirectSynTools(parsed, ctx) {
  const tools = new Map();
  const skipTokens = new Set(["syn", "syn-hub", "syn-local", "find_tools", "call_tool", "execute_code"]);
  const collectFromString = (text, line) => {
    const splitIdx = text.indexOf("**：");
    const target = splitIdx >= 0 ? text.slice(splitIdx + 3) : text;
    for (const m of target.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
      const name = m[1];
      if (!skipTokens.has(name) && !tools.has(name)) {
        tools.set(name, line);
      }
    }
  };

  for (const str of parsed.strings) {
    if (/Syn\s*内置核心/.test(str.text) || /[（(]`syn`[）)]/.test(str.text)) {
      collectFromString(str.text, str.line);
    }
  }

  for (const m of parsed.code.matchAll(/\bif\s*\(\s*hasBuiltinSyn\s*\)\s*\{/g)) {
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = ctx.findMatchingDelimiter(parsed.code, openBrace, "{", "}");
    if (closeBrace < 0) continue;
    const block = parsed.code.slice(openBrace + 1, closeBrace);
    for (const sm of block.matchAll(/"__STR_(\d+)__"/g)) {
      const str = parsed.strings[Number(sm[1])];
      if (str?.text) collectFromString(str.text, str.line);
    }
  }
  return tools;
}

export function checkCapabilityExposureConsistency(ctx) {
  const rule = "capability-exposure-consistency";
  const cheatSheetPath = path.resolve(ctx.srcDir, "kernel/agent/toolCheatSheet.ts");
  const mcpServerPath = path.resolve(ctx.srcDir, "mcp/synMcpServer.ts");
  const hubBridgePath = path.resolve(ctx.srcDir, "account-gateway/synHubLocalBridge.ts");
  const specsPath = path.resolve(ctx.srcDir, "shared/capabilitySpecs.ts");

  const hasCheatSheet = ctx.parsedMap.has(cheatSheetPath);
  const hasMcpServer = ctx.parsedMap.has(mcpServerPath);
  const hasHubBridge = ctx.parsedMap.has(hubBridgePath);
  const hasSpecs = ctx.parsedMap.has(specsPath);

  const coreMcpTools = hasMcpServer
    ? parseNamedStringList(
        ctx.parsedMap.get(mcpServerPath),
        /\bexport\s+const\s+CORE_MCP_TOOL_NAMES\b[^=]*=\s*\[/,
        "[",
        "]",
        ctx.findMatchingDelimiter,
        ctx.lineAtOffset,
      )
    : null;

  const sharedSpecs = hasSpecs ? parseSharedCapabilitySpecs(ctx.parsedMap.get(specsPath), ctx) : null;

  if (hasMcpServer && !coreMcpTools) {
    ctx.addViolation(rule, mcpServerPath, 1, "src/mcp/synMcpServer.ts must export CORE_MCP_TOOL_NAMES array");
  }

  // 1. Cheat sheet advertised direct `syn` core tools must exist in CORE_MCP_TOOL_NAMES and SHARED_CAPABILITY_SPECS.
  if (hasCheatSheet) {
    const advertised = parseCheatSheetDirectSynTools(ctx.parsedMap.get(cheatSheetPath), ctx);
    if (advertised.size > 0) {
      if (!coreMcpTools) {
        ctx.addViolation(
          rule,
          cheatSheetPath,
          1,
          "toolCheatSheet.ts advertises direct syn core tools but src/mcp/synMcpServer.ts CORE_MCP_TOOL_NAMES is missing",
        );
      } else {
        for (const [toolName, line] of advertised) {
          if (!coreMcpTools.has(toolName)) {
            ctx.addViolation(
              rule,
              cheatSheetPath,
              line,
              `toolCheatSheet.ts advertises direct syn tool "${toolName}" which is missing from CORE_MCP_TOOL_NAMES in src/mcp/synMcpServer.ts`,
            );
          }
        }
      }
      if (sharedSpecs) {
        for (const [toolName, line] of advertised) {
          if (!sharedSpecs.has(toolName)) {
            ctx.addViolation(
              rule,
              cheatSheetPath,
              line,
              `toolCheatSheet.ts advertises direct syn tool "${toolName}" which is missing from src/shared/capabilitySpecs.ts (offline catalog)`,
            );
          }
        }
      }
    }
  }

  // 2. Every CORE_MCP_TOOL_NAMES entry must have an offline spec in SHARED_CAPABILITY_SPECS.
  if (coreMcpTools && sharedSpecs) {
    for (const [toolName, line] of coreMcpTools) {
      if (!sharedSpecs.has(toolName)) {
        ctx.addViolation(
          rule,
          mcpServerPath,
          line,
          `CORE_MCP_TOOL_NAMES entry "${toolName}" is missing from src/shared/capabilitySpecs.ts`,
        );
      }
    }
  }

  // 3. Cross-check EXCLUDED_SYN_LOCAL_CAPABILITIES (and browser_* auto-exclusion) against CORE_MCP_TOOL_NAMES
  //    to prevent capability black holes (excluded from syn-hub syn-local AND absent from direct syn MCP).
  if (hasHubBridge && coreMcpTools) {
    const hubParsed = ctx.parsedMap.get(hubBridgePath);
    const excluded = parseNamedStringList(
      hubParsed,
      /\bexport\s+const\s+EXCLUDED_SYN_LOCAL_CAPABILITIES\b[^=]*=\s*new\s+Set\s*\(\s*\[/,
      "[",
      "]",
      ctx.findMatchingDelimiter,
      ctx.lineAtOffset,
    );
    if (!excluded) {
      ctx.addViolation(
        rule,
        hubBridgePath,
        1,
        "src/account-gateway/synHubLocalBridge.ts must export EXCLUDED_SYN_LOCAL_CAPABILITIES Set",
      );
    } else {
      for (const [capId, line] of excluded) {
        if (capId.startsWith("browser_")) {
          if (!coreMcpTools.has(capId)) {
            ctx.addViolation(
              rule,
              hubBridgePath,
              line,
              `Browser capability "${capId}" is excluded from syn-local but missing from CORE_MCP_TOOL_NAMES (capability exposure black hole)`,
            );
          }
          continue;
        }
        if (!coreMcpTools.has(capId) && !SYN_LOCAL_GOVERNED_EXCLUSIONS.has(capId)) {
          ctx.addViolation(
            rule,
            hubBridgePath,
            line,
            `Capability "${capId}" is excluded from syn-local in EXCLUDED_SYN_LOCAL_CAPABILITIES without being exposed in CORE_MCP_TOOL_NAMES or documented session/governance exclusions`,
          );
        }
      }
    }

    // If synHubLocalBridge filters out all `browser_*` dynamically, every `browser_*` spec must be in CORE_MCP_TOOL_NAMES.
    const excludesAllBrowserPrefix = hubParsed.strings.some((s) => s.text === "browser_") &&
      /\.startsWith\s*\(\s*"__STR_\d+__"\s*\)/.test(hubParsed.code);
    if (excludesAllBrowserPrefix && sharedSpecs) {
      for (const [specId, info] of sharedSpecs) {
        if (specId.startsWith("browser_") && !coreMcpTools.has(specId)) {
          ctx.addViolation(
            rule,
            specsPath,
            info.line,
            `Browser capability spec "${specId}" is excluded from syn-local by browser_* filter but missing from CORE_MCP_TOOL_NAMES`,
          );
        }
      }
    }
  }
}

function findEnclosingBraceBounds(code, pos, findMatchingDelimiter) {
  let depth = 0;
  let openBrace = -1;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) {
        openBrace = i;
        break;
      }
      depth--;
    }
  }
  if (openBrace < 0) return null;
  const closeBrace = findMatchingDelimiter(code, openBrace, "{", "}");
  if (closeBrace < 0) return null;
  return { start: openBrace, end: closeBrace };
}

function extractTopLevelObjectText(rawObj) {
  let text = rawObj.trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    text = text.slice(1, -1);
  }
  const out = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[" || ch === "(") {
      depth++;
      out.push(" ");
    } else if (ch === "}" || ch === "]" || ch === ")") {
      if (depth > 0) depth--;
      out.push(" ");
    } else if (depth === 0) {
      out.push(ch);
    } else if (ch === "\n") {
      out.push("\n");
    }
  }
  return out.join("");
}

function extractStringListFromExpr(expr, fullCode, searchLimit, strings, findMatchingDelimiter) {
  const ids = new Set();
  const collectFromBrackets = (snippet) => {
    for (const sm of snippet.matchAll(/"__STR_(\d+)__"/g)) {
      const s = strings[Number(sm[1])]?.text;
      if (s) ids.add(s);
    }
  };

  // Inline array literal: ["a", "b"].includes(...)
  for (const m of expr.matchAll(/\[([\s\S]*?)\]\s*\.\s*includes\s*\(/g)) {
    collectFromBrackets(m[1]);
  }
  // Inline set literal: new Set(["a", "b"]).has(...)
  for (const m of expr.matchAll(/\bnew\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)\s*\.\s*has\s*\(/g)) {
    collectFromBrackets(m[1]);
  }
  if (ids.size > 0) return [...ids];

  // Identifier reference (e.g. mixedOpsCapability or MIXED_OPS_SET.has(id))
  const identMatches = [...expr.matchAll(/\b([a-zA-Z_$][a-zA-Z0-9_$]*)\b/g)].map((m) => m[1]);
  const prefixCode = fullCode.slice(0, searchLimit);
  for (const ident of identMatches) {
    if (ident === "id" || ident === "true" || ident === "false") continue;
    const declRe = new RegExp(`\\b(?:const|let|var)\\s+${ident}\\b[^=]*=`, "g");
    let lastMatch = null;
    for (const dm of prefixCode.matchAll(declRe)) lastMatch = dm;
    if (!lastMatch) continue;
    const rhsStart = lastMatch.index + lastMatch[0].length;
    const bracketIdx = prefixCode.indexOf("[", rhsStart);
    if (bracketIdx >= 0 && bracketIdx - rhsStart < 60) {
      const closeBracket = findMatchingDelimiter(prefixCode, bracketIdx, "[", "]");
      if (closeBracket > bracketIdx) {
        collectFromBrackets(prefixCode.slice(bracketIdx + 1, closeBracket));
      }
    }
  }
  return [...ids];
}

export function checkDynamicMutationContract(ctx) {
  const rule = "dynamic-mutation-contract";
  const specsPath = path.resolve(ctx.srcDir, "shared/capabilitySpecs.ts");
  const sharedSpecs = ctx.parsedMap.has(specsPath)
    ? parseSharedCapabilitySpecs(ctx.parsedMap.get(specsPath), ctx)
    : new Map();

  for (const file of ctx.files) {
    const relToSrc = ctx.toPosix(path.relative(ctx.srcDir, file));
    if (!relToSrc.startsWith("kernel/")) continue;
    const { code, strings, offsets } = ctx.parsedMap.get(file);

    for (const m of code.matchAll(/(?<!\.)\bisMutating\s*(?::|\()/g)) {
      if (m[0].endsWith("(")) {
        // Method shorthand `isMutating(input) { ... }` must have `{` after the parameter list (and optional return type),
        // not a plain function call `isMutating(input)`.
        const closeParen = ctx.findMatchingDelimiter(code, m.index + m[0].length - 1, "(", ")");
        if (closeParen < 0) continue;
        const afterParams = code.slice(closeParen + 1, closeParen + 80);
        if (!/^\s*(?::[^={;]+)?\{/.test(afterParams)) continue;
      }
      const enclosing = findEnclosingBraceBounds(code, m.index, ctx.findMatchingDelimiter);
      if (!enclosing) continue;

      // Skip interface/type definitions (`interface Foo { isMutating: ... }` or `type Foo = { ... }`)
      const beforeBrace = code.slice(Math.max(0, enclosing.start - 80), enclosing.start);
      if (/\b(?:interface|type)\s+[a-zA-Z_$][a-zA-Z0-9_$]*(?:\s*<[^>]*>)?(?:\s*extends\s+[^{]+)?\s*=?\s*$/.test(beforeBrace)) {
        continue;
      }

      // Skip destructuring parameter/binding (`({ ..., isMutating: _isMutating }) =>` or `const { isMutating: x } =`)
      const afterBrace = code.slice(enclosing.end + 1, enclosing.end + 30);
      if (/\(\s*$/.test(beforeBrace) && /^\s*(?::[^)=]+)?\)\s*=>/.test(afterBrace)) continue;
      if (/\b(?:const|let|var)\s*$/.test(beforeBrace) && /^\s*(?::[^=]+)?=/.test(afterBrace)) continue;

      const innerBody = code.slice(enclosing.start + 1, enclosing.end);
      const innerTop = extractTopLevelObjectText(innerBody);
      const line = ctx.lineAtOffset(offsets, m.index);

      // Case B: Conditional spread `...(cond ? { isMutating: ... } : {})` inside a capability object.
      const spreadBefore = code.slice(Math.max(0, enclosing.start - 140), enclosing.start);
      const isConditionalSpread =
        !/\bid\s*:/.test(innerTop) &&
        !/\bmutating\s*:/.test(innerTop) &&
        /\.\.\.\s*\([\s\S]*\?\s*$/.test(spreadBefore);

      if (isConditionalSpread) {
        const outer = findEnclosingBraceBounds(code, enclosing.start, ctx.findMatchingDelimiter);
        if (!outer) continue;
        const outerTop = extractTopLevelObjectText(code.slice(outer.start + 1, outer.end));
        const outerMut = classifyTopLevelMutating(outerTop);
        const delegatesToSharedMeta = outerMut.kind === "expression" && /\.\s*mutating\b/.test(outerMut.raw);
        if (outerMut.kind !== "true" && !delegatesToSharedMeta) {
          ctx.addViolation(
            rule,
            file,
            line,
            `Capability registration with dynamic isMutating in src/${relToSrc} must declare static literal mutating: true or delegate to SHARED_CAPABILITY_SPECS .mutating (found ${outerMut.kind === "omitted" ? "omitted" : outerMut.raw})`,
          );
        }
        const spreadStart = spreadBefore.lastIndexOf("...");
        const condExpr = spreadBefore.slice(spreadStart + 3).replace(/\?\s*$/, "");
        const governedIds = extractStringListFromExpr(
          condExpr,
          code,
          outer.start,
          strings,
          ctx.findMatchingDelimiter,
        );
        if (outerMut.kind !== "true" && governedIds.length === 0) {
          ctx.addViolation(
            rule,
            file,
            line,
            `Capability registration with conditional dynamic isMutating in src/${relToSrc} must declare static literal mutating: true or resolve governed capability IDs from SHARED_CAPABILITY_SPECS`,
          );
        }
        for (const capId of governedIds) {
          const spec = sharedSpecs.get(capId);
          if (!spec || spec.mutating !== "true") {
            ctx.addViolation(
              rule,
              specsPath,
              spec?.line ?? 1,
              `Shared capability spec "${capId}" registers dynamic isMutating in src/${relToSrc} and must declare static boolean literal mutating: true (found ${spec ? spec.mutating : "missing"})`,
            );
          }
        }
        continue;
      }

      // Case A: Direct / inline capability object literal `{ id: "...", isMutating: ..., mutating: true }`.
      const idMatch = /\bid\s*:\s*"__STR_(\d+)__"/.exec(innerTop);
      const capId = idMatch ? strings[Number(idMatch[1])]?.text ?? "<unknown>" : "<dynamic>";
      const mut = classifyTopLevelMutating(innerTop);

      if (mut.kind !== "true") {
        ctx.addViolation(
          rule,
          file,
          line,
          `Capability "${capId}" registers dynamic isMutating callback and must declare static boolean literal mutating: true (found ${mut.kind === "omitted" ? "omitted" : mut.raw})`,
        );
      }

      if (idMatch && capId) {
        const spec = sharedSpecs.get(capId);
        if (spec && spec.mutating !== "true") {
          ctx.addViolation(
            rule,
            specsPath,
            spec.line,
            `Shared capability spec "${capId}" registers dynamic isMutating in src/${relToSrc} and must declare static boolean literal mutating: true (found ${spec.mutating})`,
          );
        }
      }
    }
  }
}

function importsResolvedTarget(imports, importerFile, allowedTargets) {
  for (const imp of imports) {
    if (!imp.specifier || (!imp.specifier.startsWith(".") && !imp.specifier.startsWith("/"))) continue;
    const resolved = path.resolve(path.dirname(importerFile), imp.specifier);
    for (const target of allowedTargets) {
      if (resolved === target || `${resolved}.ts` === target || `${resolved}.mjs` === target) {
        return true;
      }
    }
  }
  return false;
}

const MIN_LONG_TIMEOUT_MS = 600_000;

function parseStaticPositiveMs(rawExpr) {
  const cleaned = rawExpr.replace(/\bas\s+const\b/g, "").trim();
  if (!cleaned) return null;
  const factors = cleaned.split("*").map((part) => part.trim());
  if (!factors.length) return null;
  let product = 1;
  for (const factor of factors) {
    if (!/^\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?$/i.test(factor)) return null;
    const num = Number(factor.replaceAll("_", ""));
    if (!Number.isFinite(num) || num <= 0) return null;
    product *= num;
  }
  return Number.isFinite(product) ? product : null;
}

export function checkUpgradeArtifactConsistency(ctx) {
  const rule = "upgrade-artifact-consistency";
  const manifestPath = path.resolve(ctx.repoRoot, "build/release-artifacts.mjs");
  const bridgePath = path.resolve(ctx.srcDir, "shared/releaseArtifacts.ts");

  const existingConsumers = RELEASE_ARTIFACT_CONSUMERS.map((entry) => ({
    ...entry,
    abs: path.resolve(ctx.repoRoot, entry.rel),
  })).filter((entry) => fs.existsSync(entry.abs));

  const hasManifest = fs.existsSync(manifestPath);

  // 1. Canonical release artifact manifest + all consumer references.
  if (hasManifest || existingConsumers.length > 0) {
    if (!hasManifest) {
      ctx.addViolation(
        rule,
        manifestPath,
        1,
        "Missing canonical release artifact manifest build/release-artifacts.mjs",
      );
    } else {
      const manifestParsed = ctx.extractImports(fs.readFileSync(manifestPath, "utf8"));
      const optionalBundles = parseNamedStringList(
        manifestParsed,
        /\bexport\s+const\s+BACKEND_OPTIONAL_BUNDLES\b[^=]*=\s*(?:Object\s*\.\s*freeze\s*\(\s*)?\[/,
        "[",
        "]",
        ctx.findMatchingDelimiter,
        ctx.lineAtOffset,
      );
      const versionBundles = parseNamedStringList(
        manifestParsed,
        /\bexport\s+const\s+BACKEND_VERSION_BUNDLES\b[^=]*=\s*(?:Object\s*\.\s*freeze\s*\(\s*)?\[/,
        "[",
        "]",
        ctx.findMatchingDelimiter,
        ctx.lineAtOffset,
      );
      const hasCodemodeWorker =
        Boolean(optionalBundles?.has("codemode-worker.mjs")) ||
        Boolean(versionBundles?.has("codemode-worker.mjs"));
      if (!hasCodemodeWorker) {
        ctx.addViolation(
          rule,
          manifestPath,
          1,
          'build/release-artifacts.mjs must include "codemode-worker.mjs" in exported BACKEND_OPTIONAL_BUNDLES or BACKEND_VERSION_BUNDLES',
        );
      }
    }

    for (const consumer of existingConsumers) {
      const parsed = ctx.parsedMap.get(consumer.abs) ?? ctx.extractImports(fs.readFileSync(consumer.abs, "utf8"));
      const allowedTargets = consumer.allowBridge ? [manifestPath, bridgePath] : [manifestPath];
      if (!importsResolvedTarget(parsed.imports, consumer.abs, allowedTargets)) {
        const expected = consumer.allowBridge
          ? "build/release-artifacts.mjs or src/shared/releaseArtifacts.ts"
          : "build/release-artifacts.mjs";
        ctx.addViolation(
          rule,
          consumer.abs,
          1,
          `${consumer.rel} must import canonical release artifacts from ${expected}`,
        );
      } else if (
        consumer.allowBridge &&
        !importsResolvedTarget(parsed.imports, consumer.abs, [manifestPath]) &&
        !fs.existsSync(bridgePath)
      ) {
        ctx.addViolation(
          rule,
          bridgePath,
          1,
          `Missing src/shared/releaseArtifacts.ts bridge referenced by ${consumer.rel}`,
        );
      }
    }
  }

  // 2. Long-running timeout contract: proxyTimeout delegates to remoteClientTimeout + required capability IDs.
  const proxyTimeoutPath = path.resolve(ctx.srcDir, "main/proxyTimeout.ts");
  const remoteTimeoutPath = path.resolve(ctx.srcDir, "shared/remoteClientTimeout.ts");
  const hasProxyTimeout = ctx.parsedMap.has(proxyTimeoutPath);
  const hasRemoteTimeout = ctx.parsedMap.has(remoteTimeoutPath);

  if (hasProxyTimeout) {
    const proxyParsed = ctx.parsedMap.get(proxyTimeoutPath);
    if (!importsResolvedTarget(proxyParsed.imports, proxyTimeoutPath, [remoteTimeoutPath])) {
      ctx.addViolation(
        rule,
        proxyTimeoutPath,
        1,
        "src/main/proxyTimeout.ts must import timeout resolution from src/shared/remoteClientTimeout.ts",
      );
    }
    if (!/\bresolveRequestTimeoutMs\s*\(/.test(proxyParsed.code)) {
      ctx.addViolation(
        rule,
        proxyTimeoutPath,
        1,
        "src/main/proxyTimeout.ts must delegate proxyTimeoutMs() to resolveRequestTimeoutMs()",
      );
    }
    for (const dup of proxyParsed.code.matchAll(
      /\b(?:LONG_TIMEOUT_EXACT_PATHS|LONG_TIMEOUT_PATH_PATTERNS|LONG_TIMEOUT_CAPABILITY_IDS)\b/g,
    )) {
      ctx.addViolation(
        rule,
        proxyTimeoutPath,
        ctx.lineAtOffset(proxyParsed.offsets, dup.index),
        `src/main/proxyTimeout.ts must not duplicate timeout table "${dup[0]}" (single source of truth is src/shared/remoteClientTimeout.ts)`,
      );
    }
    if (!hasRemoteTimeout) {
      ctx.addViolation(
        rule,
        remoteTimeoutPath,
        1,
        "Missing src/shared/remoteClientTimeout.ts required by src/main/proxyTimeout.ts",
      );
    }
  }

  if (hasRemoteTimeout) {
    const remoteParsed = ctx.parsedMap.get(remoteTimeoutPath);
    const longTimeoutConstMatch = /\bexport\s+const\s+(LONG_POLL_TIMEOUT_MS|LONG_TIMEOUT_MS)\b(?:\s*:\s*[^=]+)?\s*=\s*([^;\n]+)/.exec(
      remoteParsed.code,
    );
    if (!longTimeoutConstMatch) {
      ctx.addViolation(
        rule,
        remoteTimeoutPath,
        1,
        `src/shared/remoteClientTimeout.ts must export LONG_POLL_TIMEOUT_MS (or LONG_TIMEOUT_MS) >= ${MIN_LONG_TIMEOUT_MS}`,
      );
    } else {
      const constName = longTimeoutConstMatch[1];
      const constLine = ctx.lineAtOffset(remoteParsed.offsets, longTimeoutConstMatch.index);
      const parsedMs = parseStaticPositiveMs(longTimeoutConstMatch[2]);
      if (parsedMs === null) {
        ctx.addViolation(
          rule,
          remoteTimeoutPath,
          constLine,
          `${constName} in src/shared/remoteClientTimeout.ts must be a static numeric literal >= ${MIN_LONG_TIMEOUT_MS} (found "${longTimeoutConstMatch[2].trim()}")`,
        );
      } else if (parsedMs < MIN_LONG_TIMEOUT_MS) {
        ctx.addViolation(
          rule,
          remoteTimeoutPath,
          constLine,
          `${constName} in src/shared/remoteClientTimeout.ts must be >= ${MIN_LONG_TIMEOUT_MS}ms (found ${parsedMs}ms)`,
        );
      } else {
        const capReturnMatch = /LONG_TIMEOUT_CAPABILITY_IDS\s*\.\s*has\s*\([^)]*\)[\s\S]{0,80}?\breturn\s+([^;\n}]+)/.exec(
          remoteParsed.code,
        );
        if (capReturnMatch) {
          const retExpr = capReturnMatch[1].trim();
          const retMs = retExpr === constName ? parsedMs : parseStaticPositiveMs(retExpr);
          if (retMs === null || retMs < MIN_LONG_TIMEOUT_MS) {
            ctx.addViolation(
              rule,
              remoteTimeoutPath,
              ctx.lineAtOffset(remoteParsed.offsets, capReturnMatch.index),
              `LONG_TIMEOUT_CAPABILITY_IDS branch in src/shared/remoteClientTimeout.ts must return ${constName} (>= ${MIN_LONG_TIMEOUT_MS}ms), found "${retExpr}"`,
            );
          }
        }
      }
    }

    const longTimeoutIds = parseNamedStringList(
      remoteParsed,
      /\bexport\s+const\s+LONG_TIMEOUT_CAPABILITY_IDS\b[^=]*=\s*new\s+Set\s*\(\s*\[/,
      "[",
      "]",
      ctx.findMatchingDelimiter,
      ctx.lineAtOffset,
    );
    if (!longTimeoutIds) {
      ctx.addViolation(
        rule,
        remoteTimeoutPath,
        1,
        "src/shared/remoteClientTimeout.ts must export LONG_TIMEOUT_CAPABILITY_IDS Set",
      );
    } else {
      for (const reqId of REQUIRED_LONG_TIMEOUT_CAPABILITIES) {
        if (!longTimeoutIds.has(reqId)) {
          ctx.addViolation(
            rule,
            remoteTimeoutPath,
            1,
            `LONG_TIMEOUT_CAPABILITY_IDS in src/shared/remoteClientTimeout.ts must include "${reqId}"`,
          );
        }
      }
    }
  }
}
