#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function deterministicUuid(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function localDay(d = new Date()) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

function addDaysIso(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

function futureDateStr(days) {
  return localDay(new Date(Date.now() + days * 86_400_000));
}

function writeJson(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode });
}

function createFakeJwt(email) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      email,
      exp: Math.floor(Date.now() / 1000) + 86_400,
      "https://api.openai.com/profile": { email },
      "https://api.openai.com/auth": { chatgpt_account_id: `acct_${createHash("md5").update(email).digest("hex").slice(0, 10)}` },
    }),
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

function initKernelSqlite(dataDir, projects, threads, extras) {
  const dbPath = path.join(dataDir, "kernel.sqlite");
  fs.rmSync(dbPath, { force: true });
  const sql = new DatabaseSync(dbPath);
  try {
    sql.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS projects(project_id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,name TEXT NOT NULL,cwd TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,is_system INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS threads(thread_id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,title TEXT NOT NULL,entry_id TEXT NOT NULL,model_id TEXT,acp_session_id TEXT,status TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,load_error_code TEXT,load_error_message TEXT,error_message TEXT,usage_used INTEGER,usage_size INTEGER,last_activity_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,origin_kind TEXT NOT NULL DEFAULT 'user',origin_id TEXT,bot_id TEXT,previous_thread_id TEXT,bootstrap_context TEXT,queued_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS idempotency_requests(thread_id TEXT NOT NULL,request_id TEXT NOT NULL,run_id TEXT NOT NULL,response_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(thread_id,request_id));
      CREATE TABLE IF NOT EXISTS touched_files(thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,rel_path TEXT NOT NULL,action TEXT NOT NULL,updated_at TEXT NOT NULL,run_id TEXT,PRIMARY KEY(thread_id,rel_path));
      CREATE TABLE IF NOT EXISTS schedules(schedule_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE, name TEXT NOT NULL, cron TEXT NOT NULL, cron_text TEXT NOT NULL, prompt TEXT NOT NULL, entry_id TEXT NOT NULL, model_id TEXT, enabled INTEGER NOT NULL, auto_archive_on_success INTEGER NOT NULL, last_run_at TEXT, last_run_slot TEXT, last_thread_id TEXT, last_outcome TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS toolbox_items(tool_id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL, kind TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, last_run_at TEXT, last_duration_ms INTEGER, last_exit_code INTEGER, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bots(bot_id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, recipe_file TEXT NOT NULL, entry_id TEXT NOT NULL, model_id TEXT, allowed_commands_json TEXT NOT NULL, active_thread_id TEXT, previous_thread_id TEXT, native_compact_count INTEGER NOT NULL, max_native_compacts INTEGER NOT NULL, compact_trigger_ratio REAL NOT NULL, post_compact_rollover_ratio REAL NOT NULL, fallback_rollover_ratio REAL NOT NULL, last_ratio REAL, last_used INTEGER, last_size INTEGER, status TEXT NOT NULL, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notifications(notification_id TEXT PRIMARY KEY, title TEXT NOT NULL, message TEXT NOT NULL, level TEXT NOT NULL, dedup_key TEXT, project_id TEXT, thread_id TEXT, resolved INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 1;
      PRAGMA journal_mode = WAL;
    `);

    const insProj = sql.prepare(
      "INSERT INTO projects(project_id,machine_id,name,cwd,created_at,updated_at,is_system) VALUES(?,?,?,?,?,?,?)",
    );
    for (const p of projects) {
      insProj.run(p.projectId, p.machineId, p.name, p.cwd, p.createdAt, p.updatedAt, p.isSystem ? 1 : 0);
    }

    const insThread = sql.prepare(
      "INSERT INTO threads(thread_id,project_id,title,entry_id,model_id,acp_session_id,status,archived,last_activity_at,created_at,updated_at,origin_kind,queued_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)",
    );
    for (const t of threads) {
      insThread.run(
        t.threadId,
        t.projectId,
        t.title,
        t.entryId,
        t.modelId ?? null,
        t.acpSessionId ?? null,
        t.status ?? "idle",
        t.archived ? 1 : 0,
        t.lastActivityAt,
        t.createdAt,
        t.updatedAt,
        t.originKind ?? "user",
      );
    }

    const insSched = sql.prepare(
      "INSERT INTO schedules(schedule_id,project_id,name,cron,cron_text,prompt,entry_id,model_id,enabled,auto_archive_on_success,last_run_at,last_outcome,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    for (const s of extras.schedules) {
      insSched.run(
        s.scheduleId,
        s.projectId,
        s.name,
        s.cron,
        s.cronText,
        s.prompt,
        s.entryId,
        s.modelId ?? null,
        s.enabled ? 1 : 0,
        s.autoArchiveOnSuccess ? 1 : 0,
        s.lastRunAt ?? null,
        s.lastOutcome ?? null,
        s.createdAt,
        s.updatedAt,
      );
    }

    const insTool = sql.prepare(
      "INSERT INTO toolbox_items(tool_id,name,purpose,kind,command,cwd,project_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    );
    for (const tool of extras.tools) {
      insTool.run(
        tool.toolId,
        tool.name,
        tool.purpose,
        tool.kind,
        tool.command,
        tool.cwd,
        tool.projectId ?? null,
        tool.status,
        tool.createdAt,
        tool.updatedAt,
      );
    }

    const insBot = sql.prepare(
      "INSERT INTO bots(bot_id,name,mode,recipe_file,entry_id,model_id,allowed_commands_json,native_compact_count,max_native_compacts,compact_trigger_ratio,post_compact_rollover_ratio,fallback_rollover_ratio,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    for (const b of extras.bots) {
      insBot.run(
        b.botId,
        b.name,
        b.mode,
        b.recipeFile,
        b.entryId,
        b.modelId ?? null,
        JSON.stringify(b.allowedCommands),
        0,
        2,
        0.8,
        0.5,
        0.9,
        "idle",
        b.createdAt,
        b.updatedAt,
      );
    }

    const insNotif = sql.prepare(
      "INSERT INTO notifications(notification_id,title,message,level,dedup_key,project_id,thread_id,resolved,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    );
    for (const n of extras.notifications) {
      insNotif.run(
        n.notificationId,
        n.title,
        n.message,
        n.level,
        n.dedupKey ?? null,
        n.projectId ?? null,
        n.threadId ?? null,
        n.resolved ? 1 : 0,
        n.createdAt,
        n.updatedAt,
      );
    }
  } finally {
    sql.close();
  }
}

function writeThreadTranscript(threadsDir, thread, turns, routeAttr) {
  const lines = [];
  const baseMs = Date.parse(thread.createdAt);
  for (let i = 0; i < turns; i++) {
    const tUser = new Date(baseMs + i * 2000).toISOString();
    const tTool = new Date(baseMs + i * 2000 + 400).toISOString();
    const tAsst = new Date(baseMs + i * 2000 + 1200).toISOString();
    lines.push(
      JSON.stringify({
        type: "user",
        itemId: `${thread.threadId}-u-${i}`,
        threadId: thread.threadId,
        createdAt: tUser,
        text: `Shadow turn #${i + 1}: verify real-scale virtualized transcript & route lock invariants.`,
      }),
    );
    if (turns >= 50 || i % 2 === 0) {
      lines.push(
        JSON.stringify({
          type: "tool_call",
          itemId: `${thread.threadId}-tc-${i}`,
          threadId: thread.threadId,
          createdAt: tTool,
          toolCallId: `call-${thread.threadId}-${i}`,
          title: `read_shadow_file #${i + 1}`,
          status: "completed",
          rawInput: { path: `src/module-${i % 12}.ts` },
          rawOutput: { ok: true, bytes: 1024 + i },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: "assistant",
        itemId: `${thread.threadId}-a-${i}`,
        threadId: thread.threadId,
        createdAt: tAsst,
        status: "completed",
        durationMs: 420 + (i % 150),
        text: `Response #${i + 1} for ${thread.title.slice(0, 48)}: deterministic shadow output completed cleanly.`,
        ...(routeAttr ? { routeAttribution: routeAttr } : {}),
        turnUsage: {
          provider: routeAttr?.source ?? thread.entryId,
          entryId: thread.entryId,
          account: routeAttr?.account ?? null,
          accountAlias: routeAttr?.alias ?? null,
          model: thread.modelId ?? "claude-opus-4-6",
          inputTokens: 1200 + i * 3,
          cachedInputTokens: 600,
          outputTokens: 320 + (i % 80),
          totalTokens: 1520 + i * 3 + (i % 80),
          estimatedUsd: 0.0042,
          usageStatus: "estimated",
          recordedAt: tAsst,
        },
      }),
    );
  }
  fs.writeFileSync(path.join(threadsDir, `${thread.threadId}.jsonl`), lines.join("\n") + "\n", { mode: 0o600 });
}

function writeMockPlugins(configHome) {
  const oauthUrls = {
    factory: "https://app.factory.ai/oauth/authorize",
    warp: "https://app.warp.dev/oauth/authorize",
    devin: "https://app.devin.ai/oauth/authorize",
    cursor: "https://cursor.com/loginDeepControl",
  };
  const makePluginCode = (vendor, defaultEmail, defaultPlan, rotating = false) => `
export default async function mockPlugin({ client }) {
  return {
    auth: {
      rotating: ${rotating ? "true" : "false"},
      methods: [
        {
          type: "oauth",
          label: "${vendor} OAuth",
          async authorize() {
            const state = "${vendor}-smoke-" + Math.random().toString(36).slice(2, 8);
            return {
              url: "${oauthUrls[vendor]}?state=" + state,
              instructions: "请在浏览器中完成 ${vendor} 授权",
              userCode: "SYN-" + state.slice(-4).toUpperCase(),
              async callback() {
                await new Promise((r) => setTimeout(r, 1500));
                return {
                  type: "success",
                  access: "tok-${vendor}-access-" + state,
                  refresh: "tok-${vendor}-refresh-" + state,
                  expires: Date.now() + 3600_000,
                  accountId: "${defaultEmail}",
                  plan: "${defaultPlan}",
                };
              },
            };
          },
        },
      ],
      async refresh(auth) {
        if (
          String(auth?.accountId ?? "").startsWith("fa-shadow") ||
          String(auth?.refresh ?? "").includes("shadow-warp-fa-ref")
        ) {
          const err = new Error("HTTP 401: sign-in expired (invalid_grant)");
          err.statusCode = 401;
          throw err;
        }
        const next = {
          ...auth,
          access: "tok-${vendor}-refreshed-" + Date.now(),
          refresh: "tok-${vendor}-rot-" + Date.now(),
          expires: Date.now() + 3600_000,
        };
        if (client?.auth?.set) {
          await client.auth.set({ path: { id: "${vendor}" }, body: next });
          await client.auth.set({ path: { id: "${vendor}" }, body: { ...next, orgId: "org-shadow-${vendor}" } });
        }
        return next;
      },
      async usage(auth) {
        if (
          String(auth?.accountId ?? "").startsWith("fa-shadow") ||
          String(auth?.access ?? "").includes("shadow-warp-fa-expired")
        ) {
          return { signIn: "expired", statusCode: 401, plan: "${defaultPlan}", error: "HTTP 401: sign-in expired" };
        }
        return {
          plan: "${defaultPlan}",
          windows: [{ name: "Monthly", remainingPct: 86, resetsAt: "${addDaysIso(20)}" }],
        };
      },
    },
  };
}
`;
  const pluginDirs = [
    ["opencode-factory-pools", "factory", "fy-new@example.test", "Factory Pro", true],
    ["opencode-warp-oz", "warp", "wa-new@example.test", "Warp Pro", false],
    ["opencode-devin-guard", "devin", "de-new@example.test", "Devin Teams", false],
    ["node_modules/@magpie-community/opencode-cursor-auth", "cursor", "cu-new@example.test", "Cursor Pro", false],
  ];
  for (const [rel, vendor, email, plan, rotating] of pluginDirs) {
    const dir = path.join(configHome, "plugins", rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.mjs"), makePluginCode(vendor, email, plan, rotating), "utf8");
  }
}

export async function generateShadowFixture(rootDir, opts = {}) {
  const absRoot = path.resolve(rootDir);
  if (opts.clean !== false) {
    fs.rmSync(absRoot, { recursive: true, force: true });
  }
  const homeDir = path.join(absRoot, "home");
  const xdgConfigHome = path.join(homeDir, ".config");
  const dataDir = path.join(absRoot, "data");
  const stateDir = path.join(dataDir, "account-gateway");
  const threadsDir = path.join(dataDir, "threads");
  const kbDir = path.join(absRoot, "kb");
  const configHome = path.join(absRoot, "config");
  const lennyHome = path.join(absRoot, "lenny");
  const radarDir = path.join(absRoot, "radar");
  const binDir = path.join(absRoot, "bin");
  const projectsRoot = path.join(absRoot, "projects");

  for (const d of [
    homeDir,
    xdgConfigHome,
    dataDir,
    stateDir,
    threadsDir,
    kbDir,
    configHome,
    lennyHome,
    radarDir,
    binDir,
    projectsRoot,
    path.join(dataDir, "modules", "usage"),
    path.join(dataDir, "modules", "account-gateway"),
    path.join(configHome, "official-agy"),
    path.join(configHome, "official-codex", "homes"),
    path.join(lennyHome, "scripts"),
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const nowIso = new Date().toISOString();
  const machineId = "shadow-local-wsl";
  writeJson(path.join(dataDir, "machine.json"), {
    machineId,
    hostname: "shadow-wsl",
    osKind: "wsl",
    displayName: "台式机 · WSL",
  });

  // Dummy ACP entry script + fake CLI shims for isolated operation
  const dummyAcp = path.join(binDir, "dummy-acp.mjs");
  fs.writeFileSync(dummyAcp, "process.stdin.resume();\n", "utf8");
  writeJson(path.join(dataDir, "entries.json"), {
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: process.execPath,
        args: [dummyAcp],
        installed: true,
        models: [
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", vendor: "anthropic", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", vendor: "google" },
        ],
        defaultModelId: "claude-opus-4-6",
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      },
      {
        id: "codex",
        label: "Codex",
        command: process.execPath,
        args: [dummyAcp],
        installed: true,
        models: [{ modelId: "gpt-5.4", name: "GPT-5.4", vendor: "openai" }],
        defaultModelId: "gpt-5.4",
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
      },
      {
        id: "devin",
        label: "Devin（官方 CLI）",
        command: process.execPath,
        args: [dummyAcp],
        installed: true,
        models: [{ modelId: "devin-swe", name: "Devin SWE", vendor: "devin" }],
        defaultModelId: "devin-swe",
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      },
      {
        id: "claude",
        label: "Claude Team",
        command: "claude",
        installed: false,
        transport: "claude-cli",
        isolated: true,
        supportsTerminalFallback: true,
        automationAllowed: true,
        models: [{ modelId: "opus", name: "Claude Opus", efforts: ["low", "medium", "high"], defaultEffort: "medium" }],
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      },
    ],
  });

  // Settings: own gateway mode + claudeOfficialStopped + local KB
  writeJson(path.join(dataDir, "settings.json"), {
    gatewayBackend: "own",
    kbDir,
    radarDir,
    claudeOfficialStopped: true,
  });

  // Legacy Lenny script (#1 pending state for diagnostic testing)
  fs.copyFileSync(
    path.join(REPO_ROOT, "tests/fixtures/v025/account_strategy_7a58.py"),
    path.join(lennyHome, "scripts", "account_strategy.py"),
  );

  // ── 13 Desensitized Accounts across Vault & Legacy Magpie ──
  const agyHealedSid = "49ab4baf-cae7-4f18-b832-cd78389780d9";
  const agyIdleLockedSid = "55ab4baf-cae7-4f18-b832-cd7838978002";
  const agyThreadId = "f42faf3f-883a-44ef-a1f8-2e4e0b1b1d32";
  const agyIdleThreadId = "thread-agy-idle-locked";

  const vaultAccounts = [
    {
      provider: "antigravity",
      accountId: "da-shadow@example.test",
      alias: "da***@example.test",
      preferred: false,
      on: true,
      plan: "Google AI Pro",
      auth: { access: "shadow-agy-da-acc", refresh: "shadow-agy-da-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "antigravity",
      accountId: "jo-shadow@example.test",
      alias: "jo***@example.test",
      preferred: true,
      on: true,
      plan: "Google AI Ultra",
      auth: { access: "shadow-agy-jo-acc", refresh: "shadow-agy-jo-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "antigravity",
      accountId: "va-shadow@example.test",
      alias: "va***@example.test",
      preferred: false,
      on: true,
      plan: "Google AI Pro",
      auth: { access: "shadow-agy-va-acc", refresh: "shadow-agy-va-ref", expires: Date.now() + 3600_000 },
    },
    {
      // New AGY account without initial cached plan (verifies "档位待同步" rather than "unknown")
      provider: "antigravity",
      accountId: "al-shadow@example.test",
      alias: "al***@example.test",
      preferred: false,
      on: true,
      auth: { access: "shadow-agy-al-acc", refresh: "shadow-agy-al-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "codex",
      accountId: "ro-shadow@example.test",
      alias: "ro***@example.test",
      preferred: true,
      on: true,
      plan: "Free",
      auth: { access: createFakeJwt("ro-shadow@example.test"), refresh: "shadow-codex-ro-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "codex",
      accountId: "be-shadow@example.test",
      alias: "be***@example.test",
      preferred: false,
      on: true,
      plan: "Plus",
      auth: { access: createFakeJwt("be-shadow@example.test"), refresh: "shadow-codex-be-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "devin",
      accountId: "de-shadow@example.test",
      alias: "de***@example.test",
      preferred: true,
      on: true,
      plan: "Devin Teams",
      auth: { type: "oauth", access: "shadow-devin-de-acc", refresh: "shadow-devin-de-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "cursor",
      accountId: "cu-shadow@example.test",
      alias: "cu***@example.test",
      preferred: true,
      on: true,
      plan: "Cursor Pro",
      auth: { type: "oauth", access: "shadow-cursor-cu-acc", refresh: "shadow-cursor-cu-ref", expires: Date.now() + 3600_000 },
    },
    {
      provider: "factory",
      accountId: "fy-shadow@example.test",
      alias: "fy***@example.test",
      preferred: true,
      on: true,
      plan: "Factory Pro",
      auth: { type: "oauth", rotating: true, access: "shadow-factory-fy-acc", refresh: "shadow-factory-fy-ref", expires: Date.now() + 3600_000 },
    },
    {
      // Plugin HTTP 401 expired (fa*** / Warp)
      provider: "warp",
      accountId: "fa-shadow@example.test",
      alias: "fa***@example.test",
      preferred: false,
      on: true,
      plan: "Warp Pro",
      auth: { type: "oauth", access: "shadow-warp-fa-expired", refresh: "shadow-warp-fa-ref", expires: Date.now() - 3600_000 },
    },
    {
      provider: "warp",
      accountId: "wa-shadow@example.test",
      alias: "wa***@example.test",
      preferred: true,
      on: true,
      plan: "Warp Pro",
      auth: { type: "oauth", access: "shadow-warp-wa-acc", refresh: "shadow-warp-wa-ref", expires: Date.now() + 3600_000 },
    },
  ];

  // Legacy Magpie accounts (NOT in vault: sh*** AGY + 29*** Devin)
  const magpieAccounts = {
    agy: { accountId: "sh-shadow@example.test", alias: "sh***@example.test" },
    devin: { accountId: "29-shadow@example.test", alias: "29***@example.test", plan: "Devin Pro" },
  };

  // Renewal ownership policy: syn-gateway owns the 11 vault accounts; magpie owns sh*** & 29***
  writeJson(path.join(dataDir, "modules", "account-gateway", "renewal-ownership.json"), {
    version: 1,
    defaultOwner: "magpie",
    updatedAt: nowIso,
    accounts: vaultAccounts.map((a) => ({
      provider: a.provider,
      accountId: a.accountId,
      owner: "syn-gateway",
      updatedAt: nowIso,
    })),
  });

  // Import vault accounts via real compiled account-gateway CLI
  const gwCli = path.join(REPO_ROOT, "dist", "main", "account-gateway.cjs");
  if (!fs.existsSync(gwCli)) {
    throw new Error(`Compiled dist/main/account-gateway.cjs not found at ${gwCli}; run pnpm run build first.`);
  }
  const importEnv = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    SYN_V2_DATA_DIR: dataDir,
    MAGPIE_CONFIG_DIR: configHome,
    LENNY_HOME: lennyHome,
    SYN_SECRET_STORE: "file",
  };
  for (const acc of vaultAccounts) {
    execFileSync(
      process.execPath,
      [gwCli, "--import-account-stdin", "--state-dir", stateDir, "--config-home", configHome, "--lenny-home", lennyHome],
      { input: JSON.stringify(acc), env: importEnv, stdio: ["pipe", "pipe", "pipe"] },
    );
  }

  // Legacy Magpie config files (read-only source for sh*** AGY and 29*** Devin + alias map)
  writeJson(path.join(configHome, "official-agy", "accounts.json"), {
    active: magpieAccounts.agy.accountId,
    accounts: {
      [magpieAccounts.agy.accountId]: { accessToken: "magpie-sh-tok", refreshToken: "magpie-sh-ref" },
    },
  });
  writeJson(path.join(configHome, "providers.json"), {
    providers: [
      {
        id: "antigravity",
        accountOrder: ["jo-shadow@example.test", "va-shadow@example.test", "da-shadow@example.test", "al-shadow@example.test", magpieAccounts.agy.accountId],
        accountNames: {
          "da-shadow@example.test": "da***@example.test",
          "jo-shadow@example.test": "jo***@example.test",
          "va-shadow@example.test": "va***@example.test",
          "al-shadow@example.test": "al***@example.test",
          [magpieAccounts.agy.accountId]: magpieAccounts.agy.alias,
        },
        accounts: [
          { accountId: magpieAccounts.agy.accountId, alias: magpieAccounts.agy.alias, on: true },
        ],
      },
      {
        id: "codex",
        accountOrder: ["ro-shadow@example.test", "be-shadow@example.test"],
        accountNames: {
          "ro-shadow@example.test": "ro***@example.test",
          "be-shadow@example.test": "be***@example.test",
        },
      },
      {
        id: "devin",
        accounts: [
          { accountId: magpieAccounts.devin.accountId, alias: magpieAccounts.devin.alias, on: true, plan: magpieAccounts.devin.plan },
        ],
      },
    ],
  });
  writeJson(path.join(configHome, "quotas.json"), {
    [magpieAccounts.devin.accountId]: {
      readAt: nowIso,
      quota: {
        user: magpieAccounts.devin.accountId,
        plan: magpieAccounts.devin.plan,
        windows: [{ name: "Monthly ACUs", remainingPct: 68, resetsAt: addDaysIso(15) }],
      },
    },
  });

  // Quotas cache covering all multi-state conditions
  const quotasCache = {
    version: 1,
    revision: 1,
    updatedAt: nowIso,
    entries: [
      {
        provider: "antigravity",
        accountId: "da-shadow@example.test",
        readAt: nowIso,
        plan: "Google AI Pro",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "5 hours", pool: "Gemini", family: "Gemini", remainingPct: 92, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Gemini", family: "Gemini", remainingPct: 49, resetsAt: addDaysIso(5) },
          { name: "5 hours", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 0, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 0, resetsAt: addDaysIso(3) },
        ],
        models: ["claude-opus-4-6", "gemini-2.5-pro"],
      },
      {
        provider: "antigravity",
        accountId: "jo-shadow@example.test",
        readAt: nowIso,
        plan: "Google AI Ultra",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "5 hours", pool: "Gemini", family: "Gemini", remainingPct: 98, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Gemini", family: "Gemini", remainingPct: 88, resetsAt: addDaysIso(5) },
          { name: "5 hours", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 95, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 85, resetsAt: addDaysIso(5) },
        ],
        models: ["claude-opus-4-6", "gemini-2.5-pro"],
      },
      {
        provider: "antigravity",
        accountId: "va-shadow@example.test",
        readAt: nowIso,
        plan: "Google AI Pro",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "5 hours", pool: "Gemini", family: "Gemini", remainingPct: 84, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Gemini", family: "Gemini", remainingPct: 66, resetsAt: addDaysIso(5) },
          { name: "5 hours", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 80, resetsAt: addDaysIso(0.2) },
          { name: "7 days", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 61, resetsAt: addDaysIso(5) },
        ],
        models: ["claude-opus-4-6", "gemini-2.5-pro"],
      },
      {
        // New account al*** intentionally has NO `plan` field
        provider: "antigravity",
        accountId: "al-shadow@example.test",
        readAt: nowIso,
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "7 days", pool: "Gemini", family: "Gemini", remainingPct: 70, resetsAt: addDaysIso(6) },
          { name: "7 days", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 70, resetsAt: addDaysIso(6) },
        ],
        models: ["gemini-2.5-pro"],
      },
      {
        provider: "antigravity",
        accountId: magpieAccounts.agy.accountId,
        readAt: nowIso,
        plan: "Google AI Pro",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "7 days", pool: "Gemini", family: "Gemini", remainingPct: 74, resetsAt: addDaysIso(5) },
          { name: "7 days", pool: "Claude & GPT", family: "Claude & GPT", remainingPct: 58, resetsAt: addDaysIso(5) },
        ],
        models: ["claude-opus-4-6", "gemini-2.5-pro"],
      },
      {
        // Codex 2592000s (30d) 82% remaining for ro***
        provider: "codex",
        accountId: "ro-shadow@example.test",
        readAt: nowIso,
        plan: "Free",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "30 days", remainingPct: 82, resetsAt: addDaysIso(24) },
        ],
        models: ["gpt-5.4"],
      },
      {
        provider: "codex",
        accountId: "be-shadow@example.test",
        readAt: nowIso,
        plan: "Plus",
        authState: "ok",
        needsReauth: false,
        windows: [
          { name: "5 hours", remainingPct: 90, resetsAt: addDaysIso(0.2) },
          { name: "7 days", remainingPct: 75, resetsAt: addDaysIso(5) },
        ],
        models: ["gpt-5.4"],
      },
      {
        provider: "devin",
        accountId: "de-shadow@example.test",
        readAt: nowIso,
        plan: "Devin Teams",
        authState: "ok",
        needsReauth: false,
        windows: [{ name: "Monthly", remainingPct: 64, resetsAt: addDaysIso(18) }],
      },
      {
        provider: "cursor",
        accountId: "cu-shadow@example.test",
        readAt: nowIso,
        plan: "Cursor Pro",
        authState: "ok",
        needsReauth: false,
        windows: [{ name: "Monthly", remainingPct: 77, resetsAt: addDaysIso(16) }],
      },
      {
        provider: "factory",
        accountId: "fy-shadow@example.test",
        readAt: nowIso,
        plan: "Factory Pro",
        authState: "ok",
        needsReauth: false,
        windows: [{ name: "Monthly", remainingPct: 88, resetsAt: addDaysIso(21) }],
      },
      {
        // Plugin HTTP 401 expired (fa*** / Warp)
        provider: "warp",
        accountId: "fa-shadow@example.test",
        readAt: nowIso,
        plan: "Warp Pro",
        authState: "expired",
        lastErrorCode: "auth_expired",
        needsReauth: true,
        windows: [{ name: "Monthly", remainingPct: 99, resetsAt: addDaysIso(20) }],
      },
      {
        provider: "warp",
        accountId: "wa-shadow@example.test",
        readAt: nowIso,
        plan: "Warp Pro",
        authState: "ok",
        needsReauth: false,
        windows: [{ name: "Monthly", remainingPct: 91, resetsAt: addDaysIso(20) }],
      },
    ],
  };
  writeJson(path.join(stateDir, "quotas-cache.json"), quotasCache);

  // Mock local plugins for offline OAuth & usage collection tests
  writeMockPlugins(configHome);

  // ── >=5.1MB router_state.json (25,600+ realistic session entries) ──
  const sessionAccounts = {
    [agyHealedSid]: "da-shadow@example.test",
    [agyIdleLockedSid]: "da-shadow@example.test",
  };
  const sessionModels = {
    [agyHealedSid]: "claude-opus-4-6",
    [agyIdleLockedSid]: "claude-opus-4-6",
  };
  const sessionThinking = {
    [agyHealedSid]: "high",
    [agyIdleLockedSid]: "medium",
  };
  const sessionRuntimes = {
    [agyHealedSid]: { pid: 10001, updatedAt: nowIso },
    [agyIdleLockedSid]: { pid: 10002, updatedAt: nowIso },
  };
  const poolEmails = ["da-shadow@example.test", "jo-shadow@example.test", "va-shadow@example.test"];
  const modelsList = ["claude-opus-4-6", "gemini-2.5-pro", "claude-sonnet-4-6"];
  let i = 0;
  while (i < 25_600) {
    const sid = `54a9d000-0000-4000-a000-${i.toString(16).padStart(12, "0")}`;
    sessionAccounts[sid] = poolEmails[i % poolEmails.length];
    sessionModels[sid] = modelsList[i % modelsList.length];
    sessionThinking[sid] = i % 2 === 0 ? "high" : "medium";
    sessionRuntimes[sid] = {
      pid: 20000 + (i % 5000),
      updatedAt: nowIso,
    };
    i++;
  }
  const routerStatePath = path.join(configHome, "official-agy", "router_state.json");
  let routerStateObj = {
    pool_current: { gemini: "jo-shadow@example.test", claude: "va-shadow@example.test" },
    last_selected_email: "jo-shadow@example.test",
    session_accounts: sessionAccounts,
    session_models: sessionModels,
    session_thinking_levels: sessionThinking,
    session_runtimes: sessionRuntimes,
  };
  let routerStateStr = JSON.stringify(routerStateObj);
  // Ensure strict >= 5.1MB (5,347,738 bytes) with realistic entries only
  while (Buffer.byteLength(routerStateStr, "utf8") < 5.2 * 1024 * 1024) {
    const sid = `54a9d000-0000-4000-a000-${i.toString(16).padStart(12, "0")}`;
    sessionAccounts[sid] = poolEmails[i % poolEmails.length];
    sessionModels[sid] = modelsList[i % modelsList.length];
    sessionThinking[sid] = i % 2 === 0 ? "high" : "medium";
    sessionRuntimes[sid] = { pid: 30000 + (i % 5000), updatedAt: nowIso };
    i++;
    if (i % 500 === 0) routerStateStr = JSON.stringify(routerStateObj);
  }
  routerStateStr = JSON.stringify(routerStateObj);
  fs.writeFileSync(routerStatePath, routerStateStr, { mode: 0o600 });

  // ── >=12MB router_events.jsonl (with interleaved session_id-less pick events reproducing f42faf3f race) ──
  const routerEventsPath = path.join(configHome, "official-agy", "router_events.jsonl");
  const evSids = Array.from({ length: 2000 }, (_, k) => deterministicUuid(`ev-sid-${k}`));
  const evNote = "shadow-router-event-payload-".repeat(4);
  const baseEventLine = (idx) =>
    JSON.stringify({
      ts: new Date(Date.now() - (50000 - (idx % 50000)) * 1000).toISOString(),
      event: idx % 5 === 0 ? "pick" : "turn_complete",
      pool: idx % 2 === 0 ? "gemini" : "claude",
      email: poolEmails[idx % poolEmails.length],
      model: modelsList[idx % modelsList.length],
      ...(idx % 5 === 0 ? {} : { session_id: evSids[idx % 2000] }),
      note: evNote + idx,
    });
  const fd = fs.openSync(routerEventsPath, "w", 0o600);
  let eventsBytes = 0;
  let evIdx = 0;
  try {
    const chunkLines = [];
    while (eventsBytes < 12.2 * 1024 * 1024) {
      const line = baseEventLine(evIdx++) + "\n";
      chunkLines.push(line);
      eventsBytes += Buffer.byteLength(line, "utf8");
      if (chunkLines.length >= 2000) {
        fs.writeSync(fd, chunkLines.join(""));
        chunkLines.length = 0;
      }
    }
    // Append explicit f42faf3f race sequence in tail 512KB!
    const tRace0 = new Date(Date.now() - 120_000).toISOString();
    const tRace1 = new Date(Date.now() - 105_000).toISOString();
    const tRace2 = new Date(Date.now() - 104_000).toISOString();
    const tailRaceLines = [
      JSON.stringify({ ts: tRace0, event: "pick", pool: "claude", email: "da-shadow@example.test", session_id: agyHealedSid, model: "claude-opus-4-6" }),
      // Interleaved session_id-less pick event for jo*** right before turn settlement!
      JSON.stringify({ ts: tRace1, event: "pick", pool: "gemini", email: "jo-shadow@example.test", model: "gemini-2.5-pro", reason: "probeModels" }),
      JSON.stringify({ ts: tRace2, event: "turn_complete", pool: "claude", email: "da-shadow@example.test", session_id: agyHealedSid, model: "claude-opus-4-6" }),
    ];
    const tailStr = tailRaceLines.join("\n") + "\n";
    fs.writeSync(fd, chunkLines.join("") + tailStr);
    eventsBytes += Buffer.byteLength(tailStr, "utf8");
  } finally {
    fs.closeSync(fd);
  }

  // Deliberately misbound thread-routes.json for f42faf3f (jo*** instead of da*** -> auto-heals to da***!)
  writeJson(path.join(dataDir, "modules", "usage", "thread-routes.json"), {
    [agyThreadId]: {
      source: "antigravity",
      account: "jo-shadow@example.test",
      alias: "jo***@example.test",
      why: "历史错绑记录（应自愈为 da***）",
      accessMode: "gateway",
    },
    [agyIdleThreadId]: {
      source: "antigravity",
      account: "da-shadow@example.test",
      alias: "da***@example.test",
      why: "会话绑定账号",
      accessMode: "gateway",
    },
  });

  // ── 6 Projects + 150 Threads (including 1x 250-turn thread + f42faf3f + AGY/Codex/Devin/Claude) ──
  const projectDefs = [
    { id: "proj-shadow-alpha", name: "超长项目名称_用于验证侧边栏与统计卡片截断悬停提示_CrossProjectWorkspaceAlpha" },
    { id: "proj-shadow-beta", name: "Shadow Gateway Core" },
    { id: "proj-shadow-gamma", name: "Shadow Kernel Domains" },
    { id: "proj-shadow-delta", name: "Shadow Renderer UI" },
    { id: "proj-shadow-epsilon", name: "Shadow Ops & Backup" },
    { id: "proj-shadow-zeta", name: "Shadow Knowledge Vault" },
  ];
  const projects = projectDefs.map((p, idx) => {
    const cwd = path.join(projectsRoot, p.id);
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "README.md"), `# ${p.name}\nShadow workspace ${idx + 1}.\n`);
    return {
      projectId: p.id,
      machineId,
      name: p.name,
      cwd,
      createdAt: new Date(Date.now() - (20 - idx) * 86_400_000).toISOString(),
      updatedAt: nowIso,
      isSystem: false,
    };
  });

  const threads = [];
  const entryDefs = [
    { entryId: "agy", modelId: "claude-opus-4-6" },
    { entryId: "codex", modelId: "gpt-5.4" },
    { entryId: "devin", modelId: "devin-swe" },
    { entryId: "claude", modelId: "opus" },
  ];

  // Thread 0: 250-turn heavy streaming + tool-call thread
  const longThread = {
    threadId: "thread-250-turns",
    projectId: projects[0].projectId,
    title: "250 轮超长流式与工具调用压测对话（Shadow 250-Turn Long Thread）",
    entryId: "agy",
    modelId: "claude-opus-4-6",
    acpSessionId: deterministicUuid("sid-250-turns"),
    status: "idle",
    archived: false,
    lastActivityAt: new Date(Date.now() - 30_000).toISOString(),
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    updatedAt: new Date(Date.now() - 30_000).toISOString(),
  };
  threads.push(longThread);
  writeThreadTranscript(threadsDir, longThread, 250, {
    source: "antigravity",
    account: "va-shadow@example.test",
    alias: "va***@example.test",
    why: "会话绑定账号",
    accessMode: "gateway",
  });

  // Thread 1: f42faf3f-isomorphic AGY thread (misbound in thread-routes.json to jo***, auto-heals to da***)
  const f42Thread = {
    threadId: agyThreadId,
    projectId: projects[0].projectId,
    title: "f42faf3f 同构 AGY 锁号自愈验证对话",
    entryId: "antigravity",
    modelId: "claude-opus-4-6",
    acpSessionId: agyHealedSid,
    status: "idle",
    archived: false,
    lastActivityAt: new Date(Date.now() - 20_000).toISOString(),
    createdAt: new Date(Date.now() - 900_000).toISOString(),
    updatedAt: new Date(Date.now() - 20_000).toISOString(),
  };
  threads.push(f42Thread);
  writeThreadTranscript(threadsDir, f42Thread, 4, {
    source: "antigravity",
    account: "da-shadow@example.test",
    alias: "da***@example.test",
    why: "会话绑定账号",
    accessMode: "gateway",
  });

  // Thread 2: Already-replied idle AGY thread locked to da***
  const idleLockedThread = {
    threadId: agyIdleThreadId,
    projectId: projects[1].projectId,
    title: "已回复空闲 AGY 会话终身锁号不变量验证",
    entryId: "antigravity",
    modelId: "claude-opus-4-6",
    acpSessionId: agyIdleLockedSid,
    status: "idle",
    archived: false,
    lastActivityAt: new Date(Date.now() - 40_000).toISOString(),
    createdAt: new Date(Date.now() - 800_000).toISOString(),
    updatedAt: new Date(Date.now() - 40_000).toISOString(),
  };
  threads.push(idleLockedThread);
  writeThreadTranscript(threadsDir, idleLockedThread, 3, {
    source: "antigravity",
    account: "da-shadow@example.test",
    alias: "da***@example.test",
    why: "会话绑定账号",
    accessMode: "gateway",
  });

  // Threads 3..149 (total 150 threads)
  for (let idx = 3; idx < 150; idx++) {
    const proj = projects[idx % projects.length];
    const ed = entryDefs[idx % entryDefs.length];
    const tid = deterministicUuid(`shadow-thread-${idx}`);
    const createdAt = new Date(Date.now() - (idx + 1) * 300_000).toISOString();
    const lastActivityAt = new Date(Date.now() - (idx + 1) * 60_000).toISOString();
    const t = {
      threadId: tid,
      projectId: proj.projectId,
      title:
        idx % 15 === 0
          ? `超长会话标题_${idx}_用于验证侧边栏与命令面板截断悬停提示完整显示_CrossProjectTask`
          : `Shadow ${ed.entryId.toUpperCase()} Thread #${idx}`,
      entryId: ed.entryId,
      modelId: ed.modelId,
      acpSessionId: ed.entryId === "agy" ? deterministicUuid(`sid-agy-${idx}`) : null,
      status: "idle",
      archived: idx >= 140,
      lastActivityAt,
      createdAt,
      updatedAt: lastActivityAt,
    };
    threads.push(t);
    if (idx < 30) {
      writeThreadTranscript(threadsDir, t, 2, {
        source: ed.entryId === "agy" ? "antigravity" : ed.entryId,
        account:
          ed.entryId === "agy"
            ? "va-shadow@example.test"
            : ed.entryId === "codex"
              ? "ro-shadow@example.test"
              : ed.entryId === "devin"
                ? "de-shadow@example.test"
                : "Claude Team",
        alias:
          ed.entryId === "agy"
            ? "va***@example.test"
            : ed.entryId === "codex"
              ? "ro***@example.test"
              : ed.entryId === "devin"
                ? "de***@example.test"
                : "官方直连",
        why: "Shadow 样本",
        accessMode: ed.entryId === "claude" ? "official-cli" : "gateway",
      });
    }
  }

  const extras = {
    schedules: [
      {
        scheduleId: "sched-shadow-1",
        projectId: projects[0].projectId,
        name: "Shadow 每日巡检",
        cron: "0 9 * * *",
        cronText: "每天 09:00",
        prompt: "检查影子环境状态",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        enabled: true,
        autoArchiveOnSuccess: true,
        lastRunAt: nowIso,
        lastOutcome: "ok",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    tools: [
      {
        toolId: "tool-shadow-echo",
        name: "Shadow 诊断回显",
        purpose: "验证工具箱执行与防狂点幂等",
        kind: "oneshot",
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>console.log('shadow-tool-ok'),180)"`,
        cwd: projects[0].cwd,
        projectId: projects[0].projectId,
        status: "stopped",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    bots: [
      {
        botId: "bot-shadow-assistant",
        name: "Shadow 总控助理",
        mode: "persistent",
        recipeFile: "我是谁.md",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        allowedCommands: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    notifications: [
      {
        notificationId: "notif-shadow-1",
        title: "续费台账包含 1 行待修正记录",
        message: "第 8 行列数不足 9 列，已自动隔离不影响用量统计",
        level: "warn",
        dedupKey: "renewals-anomaly-shadow",
        projectId: projects[0].projectId,
        threadId: f42Thread.threadId,
        resolved: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  };

  initKernelSqlite(dataDir, projects, threads, extras);

  // ── Shadow Knowledge Base + Dirty 续费与成本台账.md ──
  fs.writeFileSync(path.join(kbDir, "我是谁.md"), "# 我是谁\n\n- Shadow 验证工作区。\n");
  fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n- 影子体量验收基线。\n");
  fs.writeFileSync(path.join(kbDir, "我的想法.md"), "# 我的想法\n\n- 严格隔离测试数据。\n");
  const workflowDir = path.join(kbDir, "工作流");
  fs.mkdirSync(workflowDir, { recursive: true });
  fs.writeFileSync(
    path.join(workflowDir, "shadow-验收.md"),
    "# Shadow 验收 <!-- syn-wf:shadow-verify -->\n\n1. 全量跑通 8 道防线。\n",
  );
  fs.writeFileSync(
    path.join(kbDir, "续费与成本台账.md"),
    [
      "# 续费与成本台账",
      "",
      "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      `| AI订阅额度 | Google AI Ultra (jo***) | AGY 主力池 | 月付 | USD 249.99 | ${futureDateStr(25)} | 自动扣款 | P0 | [gw:antigravity/jo-shadow@example.test] |`,
      `| AI订阅额度 | Claude 官方订阅 | 官方终端 | 月付 | USD 20 | 已停订 | 手动续费 | P2 | 已停订不探活 |`,
      `| 搜索工具 | Exa 免费档 | 研发检索 | 月度 | USD 0 | 长期 | 免费额度 | P2 | 兼容性月度周期 |`,
      `| 域名证书 | malformed-missing-col | 故意缺列脏行 | 月付 | USD 5 | ${futureDateStr(60)} | 自动扣款 | P1 |`,
      `| 服务器VPS | Oracle Shadow | 影子主机 | 月付 | USD 12 | ${futureDateStr(40)} | 自动扣款 | P0 | 正常运行 |`,
      "",
    ].join("\n"),
    "utf8",
  );

  // Ops scan fixtures for clean Ops & Alerts responses
  const yyyymmdd = localDay().replaceAll("-", "");
  const scanDir = path.join(dataDir, "modules", "ops", "scans", yyyymmdd);
  fs.mkdirSync(scanDir, { recursive: true });
  fs.writeFileSync(
    path.join(scanDir, "win-wsl.txt"),
    `# machine: win-wsl\n# host: shadow-wsl\n# transport: local\n# scannedAt: ${nowIso}\n# portCollector: ss\n# cronStatus: ok\n### 系统服务\nsyn-kernel.service loaded active running Syn Kernel\n### cron\n15 4 * * * /usr/local/bin/syn-backup.sh\n`,
  );

  // Stats & verification summary
  const stats = {
    rootDir: absRoot,
    homeDir,
    xdgConfigHome,
    dataDir,
    stateDir,
    kbDir,
    configHome,
    lennyHome,
    radarDir,
    binDir,
    projectsCount: projects.length,
    threadsCount: threads.length,
    longThreadId: longThread.threadId,
    longThreadTurns: 250,
    agyHealedThreadId: f42Thread.threadId,
    agyHealedSid,
    agyExpectedAccount: "da-shadow@example.test",
    agyMisboundAccount: "jo-shadow@example.test",
    agyIdleLockedThreadId: idleLockedThread.threadId,
    routerStateBytes: fs.statSync(routerStatePath).size,
    routerStateEntries: Object.keys(sessionAccounts).length,
    routerEventsBytes: fs.statSync(routerEventsPath).size,
    vaultAccountsCount: vaultAccounts.length,
    magpieAccountsCount: 2,
    totalGatewayAccounts: vaultAccounts.length + 2,
    magpieLegacyAccounts: magpieAccounts,
  };

  writeJson(path.join(absRoot, "shadow-manifest.json"), stats, 0o600);
  return stats;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let outDir = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) {
      outDir = args[++i];
    } else if (args[i].startsWith("--out=")) {
      outDir = args[i].slice("--out=".length);
    } else if (!args[i].startsWith("-") && !outDir) {
      outDir = args[i];
    }
  }
  if (!outDir) {
    outDir = path.join("/tmp", `syn-shadow-${Date.now()}`);
  }
  const result = await generateShadowFixture(outDir);
  console.log(JSON.stringify(result, null, 2));
}
