import fs from "node:fs";
import path, { join } from "node:path";
import type { z } from "zod";
import { FileProjectionCache, readFileTail } from "../../infra/fileProjectionCache";
import { publicField } from "../../infra/gateway/publicField";
import { isRow, lines, rowsOf, type Row } from "../../infra/gateway/storage";
import { isDeprecatedLennySource } from "../../shared/gatewayVaultProtocol";
import { RoutedAccount, type GatewayLiveEvent } from "../../shared/protocol";
import { sanitizeTraceId } from "../../shared/contracts/trace";
import { resolveMagpiePaths } from "./paths";
import { metadata, resolveExactSessionAccount } from "./routerStateProjection";
import { hasTombstone, readTombstones, resolveSelectorOverridesPath } from "./tombstones";

export { publicField };

const LOG_TAIL_MAX_BYTES = 512 * 1024;

interface TailCacheEntry {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly rows: readonly Row[];
  readonly corruptLines: number;
}

const logTailCache = new Map<string, TailCacheEntry>();
const codexAuthEmailCache = new FileProjectionCache<string | null>({
  maxEntries: 64,
  freeze: false,
  rejectSymlink: true,
});
const codexHomesMapCache = new Map<
  string,
  { readonly dirMtimeMs: number; readonly map: ReadonlyMap<string, string> }
>();
interface LiveFeedSnapshotCacheEntry {
  readonly fingerprint: string;
  readonly events: z.infer<typeof GatewayLiveEvent>[];
  readonly corruptLines: number;
}
const liveFeedSnapshotCache = new Map<string, LiveFeedSnapshotCacheEntry>();

function lstatTag(filePath: string): string {
  const st = fs.lstatSync(path.resolve(filePath), { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "0";
}

function mapTag(map?: ReadonlyMap<string, string>): string {
  if (!map || map.size === 0) return "";
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

export function clearLiveFeedCaches(): void {
  logTailCache.clear();
  codexAuthEmailCache.clear();
  codexHomesMapCache.clear();
  liveFeedSnapshotCache.clear();
}

// Read only a bounded tail of each known metadata file, even if log rotation is delayed,
// and cache the parsed tail rows by `(ino, size, mtimeMs)` to avoid re-parsing 12MB+ logs.
function tail(file: string): { readonly rows: readonly Row[]; readonly corruptLines: number } {
  const abs = path.resolve(file);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    logTailCache.delete(abs);
    return { rows: [], corruptLines: 0 };
  }
  const cached = logTailCache.get(abs);
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    if (logTailCache.size > 1) {
      logTailCache.delete(abs);
      logTailCache.set(abs, cached);
    }
    return { rows: cached.rows, corruptLines: cached.corruptLines };
  }
  const text = readFileTail(abs, LOG_TAIL_MAX_BYTES, {
    skipFirstPartialLine: st.size > LOG_TAIL_MAX_BYTES,
    rejectSymlink: true,
  });
  if (text === undefined) return { rows: [], corruptLines: 0 };
  const rows: Row[] = [];
  let corruptLines = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (isRow(row)) rows.push(Object.freeze(row));
      else corruptLines++;
    } catch {
      corruptLines++;
    }
  }
  const frozenRows = Object.freeze(rows);
  const afterSt = fs.lstatSync(abs, { throwIfNoEntry: false });
  const fp = afterSt && afterSt.isFile() ? afterSt : st;
  logTailCache.delete(abs);
  logTailCache.set(abs, {
    ino: fp.ino,
    size: fp.size,
    mtimeMs: fp.mtimeMs,
    rows: frozenRows,
    corruptLines,
  });
  while (logTailCache.size > 32) {
    const oldest = logTailCache.keys().next();
    if (oldest.done) break;
    logTailCache.delete(oldest.value);
  }
  return { rows: frozenRows, corruptLines };
}

export function readLegacyRoutingEvents(agy: boolean, config: string): Row[] {
  const paths = resolveMagpiePaths({ magpieConfigDir: config });
  return agy
    ? lines(paths.routerEventsFile)
    : ["routes-log.1.jsonl", "routes-log.jsonl"].flatMap((f) => lines(join(paths.codexDir, f)));
}

export function routingAlias(config: string, provider: string, account: string | null) {
  if (!account) return null;
  try {
    const data = metadata(config, "providers.json", { providers: { id: true, accountNames: { "*": true } } });
    const names = data?.providers?.find(
      (p: Row) => p.id === provider.replace(/^agy$/, "antigravity"),
    )?.accountNames;
    return publicField(
      Object.entries(names ?? {}).find(([k]) => k.toLowerCase() === account.toLowerCase())?.[1],
    );
  } catch {
    return null;
  }
}

const isOpaqueCodexRoutingId = (value: string) => /^[a-f0-9]{16}$/i.test(value);

function emailFromCodexJwt(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!isRow(payload)) return null;
    const profile = isRow(payload["https://api.openai.com/profile"])
      ? payload["https://api.openai.com/profile"]
      : undefined;
    return publicField(payload.email ?? profile?.email ?? payload.preferred_username);
  } catch {
    return null;
  }
}

function readCodexHomesEmails(homesDir: string): ReadonlyMap<string, string> {
  const dirStat = fs.lstatSync(homesDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    codexHomesMapCache.delete(homesDir);
    return new Map();
  }
  const map = new Map<string, string>();
  const entries = fs.readdirSync(homesDir);
  for (const name of entries) {
    if (!isOpaqueCodexRoutingId(name)) continue;
    const authFile = join(homesDir, name, "auth.json");
    const st = fs.lstatSync(authFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) {
      codexAuthEmailCache.invalidate(authFile);
      continue;
    }
    try {
      const email = codexAuthEmailCache.getOrProject(authFile, (bytes) => {
        const parsed = JSON.parse(bytes.toString("utf8"));
        const tokens = isRow(parsed) && isRow(parsed.tokens) ? parsed.tokens : isRow(parsed) ? parsed : undefined;
        return (
          emailFromCodexJwt(tokens?.id_token) ??
          emailFromCodexJwt(tokens?.access_token) ??
          publicField(parsed?.email ?? parsed?.user)
        );
      });
      if (email) map.set(name, email);
    } catch {
      /* unreadable home auth.json */
    }
  }
  return map;
}

function codexAccountMap(config: string, extra?: ReadonlyMap<string, string>): Map<string, string> {
  const accounts = new Map<string, string>(extra ? [...extra.entries()] : []);
  const fields = { id: true, agent: true, provider: true, user: true, email: true } as const;
  try {
    const data = metadata(config, "logins.json", { ...fields, accounts: fields, logins: fields, "*": fields });
    const add = (row: Row, agent?: string) => {
      if (String(row.agent ?? row.provider ?? agent ?? "codex").toLowerCase() !== "codex") return;
      const email = publicField(row.user ?? row.email);
      if (typeof row.id === "string" && row.id && email && !accounts.has(row.id)) accounts.set(row.id, email);
    };
    if (Array.isArray(data)) {
      for (const row of rowsOf(data)) add(row);
    } else if (isRow(data)) {
      for (const [key, bucket] of Object.entries(data)) {
        if (Array.isArray(bucket)) {
          const agent = key === "accounts" || key === "logins" ? undefined : key;
          for (const row of rowsOf(bucket)) add(row, agent);
        } else if (isRow(bucket)) add(bucket);
      }
    }
  } catch {
    // The log can still identify the account even if its metadata is unavailable.
  }
  try {
    const { codexHomesDir } = resolveMagpiePaths({ magpieConfigDir: config });
    for (const [name, email] of readCodexHomesEmails(codexHomesDir)) {
      if (!accounts.has(name)) accounts.set(name, email);
    }
  } catch {
    /* official-codex/homes may not exist */
  }
  return accounts;
}

function resolveCodexAccountId(
  raw: string | null,
  map: ReadonlyMap<string, string>,
  knownCodexAccounts?: ReadonlySet<string>,
): string | null {
  if (!raw) return null;
  const mapped = map.get(raw);
  if (mapped) return mapped;
  if (isOpaqueCodexRoutingId(raw) && !knownCodexAccounts?.has(raw.toLowerCase())) return null;
  return raw;
}

export function resolveSessionAccount(
  config: string,
  _stateDir: string,
  entryId: string,
  sessionId?: string | null,
  _model?: string | null,
  codexIdMap?: ReadonlyMap<string, string>,
): { source: string; account: string | null; alias: string | null; why: string } | null {
  try {
    const paths = resolveMagpiePaths({ magpieConfigDir: config });
    if (entryId === "agy") {
      // RC-09: Strictly resolve bound AGY session account from session_accounts only.
      // NEVER fall back to pool_current or last_selected_email!
      const bound =
        publicField(resolveExactSessionAccount(sessionId, { routerStateFile: paths.routerStateFile })) ??
        publicField(
          resolveExactSessionAccount(sessionId, {
            routerStateFile: resolveMagpiePaths({ magpieConfigDir: config, lennyDir: config, userHome: config }).routerStateFile,
          }),
        );
      if (bound) {
        return {
          source: "antigravity",
          account: bound,
          alias: routingAlias(config, "antigravity", bound),
          why: "会话绑定账号",
        };
      }
    } else if (entryId === "codex") {
      const routes = metadata(config, paths.codexRoutesRel, { threads: { "*": true }, current: true });
      const bound = sessionId ? publicField(routes?.threads?.[sessionId]) : null;
      const id = bound ?? publicField(routes?.current);
      if (id) {
        const account = resolveCodexAccountId(id, codexAccountMap(config, codexIdMap));
        if (account) {
          return {
            source: "codex",
            account,
            alias: routingAlias(config, "codex", account),
            why: bound ? "会话绑定账号" : "当前选定账号",
          };
        }
      }
    }
  } catch {
    // A missing or invalid router state is not a conversation error.
  }
  return null;
}

function matchesModel(entryId: string, row: Row, model: string, display: string | null) {
  if (display === model || row.model === model) return true;
  if (entryId === "agy")
    return (row.model === "gemini" && /gemini/i.test(model)) || (row.model === "claude" && /claude|gpt/i.test(model));
  if (entryId !== "lenny") return false;
  const normalize = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/^(?:lenny\/|group\/lenny-(?:u-)?)/, "")
      .replace(/\[[^\]]*\]$|--.*$|\s+\/\s+.*$/, "")
      .replace(/[-.\s]+/g, "");
  const wanted = normalize(model);
  return (
    !!wanted &&
    [row.model, row.group?.id, row.group?.name].some(
      (value) => typeof value === "string" && normalize(value) === wanted,
    )
  );
}

export function liveFeed(
  config: string,
  stateDir: string,
  now = Date.now(),
  match?: {
    entryId: string;
    threadId: string;
    turnId?: string;
    sessionId?: string;
    start: number;
    model?: string | null;
    concurrent?: boolean;
    changedAccount?: string;
    sinceSwitch?: number;
  },
  codexIdMap?: ReadonlyMap<string, string>,
  knownCodexAccounts?: ReadonlySet<string>,
) {
  const magpiePaths = resolveMagpiePaths({ magpieConfigDir: config });
  const paths: Array<[string, string, ("legacy" | "account-gateway")?]> = [
    ["agy", magpiePaths.routerEventsFile],
  ];
  const codex = magpiePaths.codexDir;
  try {
    for (const file of fs.readdirSync(codex).filter((f) => /^routes-log[^/]*\.jsonl$/.test(f)))
      paths.push(["codex", join(codex, file)]);
  } catch {
    /* Other sources can still provide metadata. */
  }
  for (const root of new Set([stateDir, config])) {
    const dir = join(root, "routing");
    const files = new Set(
      [now, now - 86400000].map((t) => new Date(t).toISOString().slice(0, 10) + ".jsonl"),
    );
    if (match?.entryId === "lenny") {
      try {
        for (const name of fs.readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) files.add(name);
      } catch {
        /* A node may have only one routing directory. */
      }
    }
    for (const name of files) paths.push(["lenny", join(dir, name), root === stateDir ? "account-gateway" : "legacy"]);
  }
  const tombstones = (() => {
    try {
      return readTombstones({ stateDir });
    } catch {
      return {};
    }
  })();
  let snapshotCacheKey: string | undefined;
  let snapshotFingerprint: string | undefined;
  if (!match) {
    const dayBucket = Math.floor(now / 86_400_000);
    const homesStat = fs.lstatSync(magpiePaths.codexHomesDir, { throwIfNoEntry: false });
    const homesTag = homesStat && !homesStat.isSymbolicLink() && homesStat.isDirectory()
      ? `${homesStat.ino}:${homesStat.mtimeMs}`
      : "0";
    snapshotCacheKey = `${config}\0${stateDir}`;
    snapshotFingerprint = [
      String(dayBucket),
      lstatTag(magpiePaths.loginsFile),
      lstatTag(resolveSelectorOverridesPath({ stateDir })),
      homesTag,
      mapTag(codexIdMap),
      knownCodexAccounts ? [...knownCodexAccounts].sort().join(",") : "",
      ...paths.map(([entryId, filePath, scope]) => `${entryId}:${scope ?? ""}:${filePath}:${lstatTag(filePath)}`),
    ].join("|");
    const cached = liveFeedSnapshotCache.get(snapshotCacheKey);
    if (cached && cached.fingerprint === snapshotFingerprint) {
      return { events: cached.events, corruptLines: cached.corruptLines };
    }
  }
  const events: z.infer<typeof GatewayLiveEvent>[] = [];
  const bindings: typeof events = [];
  let codexAccounts: Map<string, string> | undefined;
  let corruptLines = 0;
  for (const [entryId, filePath, routingScope] of paths) {
    if (match && entryId !== match.entryId) continue;
    const tailed = tail(filePath);
    corruptLines += tailed.corruptLines;
    for (const row of tailed.rows) {
      const ts = row.time ?? row.at ?? row.t ?? row.ts;
      const time = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
      if (
        !Number.isFinite(new Date(time).getTime()) ||
        (match?.sinceSwitch !== undefined && time < match.sinceSwitch)
      )
        continue;
      const served = Array.isArray(row.tries)
        ? (row.tries.find((t) => t?.status === 200) ?? row.tries.at(-1))
        : undefined;
      const selected =
        served?.id != null && Array.isArray(row.order)
          ? row.order.find((o) => o?.id === served.id)
          : undefined;
      let account = publicField(selected?.who ?? row.to_email ?? row.account);
      if (entryId === "codex" && account) {
        account = resolveCodexAccountId(
          account,
          (codexAccounts ??= codexAccountMap(config, codexIdMap)),
          knownCodexAccounts,
        );
      }
      const model = publicField(row.group?.name ?? row.model);
      const duration = row.ms ?? row.durationMs ?? served?.ms;
      const keys = [row.session_id, row.sessionId, row.session, row.threadId, row.thread].filter(
        (k) => typeof k === "string" && k.length,
      );
      if (match && time < match.start && entryId !== "lenny") {
        const action = String(row.event ?? row.action ?? "").toLowerCase();
        if (action && !/^(pick|start|resume|select|bind|bound|switch|route|chosen)(?:$|[_-])/.test(action))
          continue;
      }
      const bound = match && keys.some((k) => k === match.threadId || k === match.sessionId);
      if (
        match?.changedAccount &&
        time < match.start &&
        account?.toLowerCase() === match.changedAccount.toLowerCase()
      )
        continue;
      if (match?.entryId === "lenny" && routingScope === "account-gateway" && row.requestObserved !== true) continue;
      if (
        match &&
        (!account ||
          time > now ||
          (!bound &&
            (match.concurrent ||
              keys.length ||
              time < match.start ||
              !match.model ||
              !matchesModel(entryId, row, match.model, model))))
      )
        continue;
      const rawProvider = publicField(
        selected?.provider ??
          row.provider ??
          row.source ??
          (entryId === "agy" ? "antigravity" : entryId === "codex" ? "codex" : undefined),
      );
      if (rawProvider && isDeprecatedLennySource(rawProvider)) continue;
      if (account && rawProvider && hasTombstone(tombstones, rawProvider, account)) continue;
      const parsedDecision = isRow(row.decision) ? RoutedAccount.safeParse(row.decision) : undefined;
      const failoverFrom = publicField(row.failoverFrom);
      const receiptMatchesTurn = !match || (match.turnId && row.turnId === match.turnId) ||
        (bound && time >= match.start && (!row.turnId || row.turnId === match.turnId));
      const receiptId = (raw: unknown) => {
        const id = sanitizeTraceId(raw);
        return id && publicField(id) === id ? id : undefined;
      };
      (bound ? bindings : events).push({
        at: new Date(time).toISOString(),
        entryId,
        provider: rawProvider,
        account,
        model,
        status: publicField(String(row.status ?? row.action ?? row.event ?? "")),
        durationMs: Number.isSafeInteger(duration) && duration >= 0 ? duration : null,
        why: publicField(row.why ?? row.reason),
        ...(failoverFrom ? { failoverFrom } : {}),
        ...(parsedDecision?.success ? { decision: parsedDecision.data } : {}),
        ...(receiptMatchesTurn ? {
          callId: receiptId(row.callId), synCallId: receiptId(row.synCallId ?? row.callId),
          requestId: receiptId(row.requestId), turnId: receiptId(row.turnId),
          upstreamReceiptId: receiptId(row.upstreamReceiptId),
        } : {}),
      });
    }
  }
  if (bindings.length) {
    const callIds = [...new Set(bindings.flatMap(r => [r.synCallId, r.callId].filter((id): id is string => !!id)))];
    const requestIds = [...new Set(bindings.flatMap(r => r.requestId ?? []))];
    return {
      events: bindings
        .reverse()
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 1)
        .map(event => ({ ...event, ...(callIds.length ? { callIds } : {}), ...(requestIds.length ? { requestIds } : {}) })),
      corruptLines,
    };
  }
  if (match && new Set(events.map((e) => JSON.stringify([e.provider, e.account]))).size !== 1) {
    const resolved = resolveSessionAccount(config, stateDir, match.entryId, match.sessionId, match.model, codexIdMap);
    const visible = resolved?.account && !hasTombstone(tombstones, resolved.source, resolved.account) ? resolved : undefined;
    return {
      events: visible?.account
        ? [
            {
              at: new Date(now).toISOString(),
              entryId: match.entryId,
              provider: visible.source,
              account: visible.account,
              model: match.model ?? null,
              status: "bound",
              durationMs: null,
              why: visible.why,
            },
          ]
        : [],
      corruptLines,
    };
  }
  const sortedEvents = events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
  if (snapshotCacheKey && snapshotFingerprint !== undefined) {
    liveFeedSnapshotCache.delete(snapshotCacheKey);
    liveFeedSnapshotCache.set(snapshotCacheKey, { fingerprint: snapshotFingerprint, events: sortedEvents, corruptLines });
    while (liveFeedSnapshotCache.size > 16) {
      const oldest = liveFeedSnapshotCache.keys().next();
      if (oldest.done) break;
      liveFeedSnapshotCache.delete(oldest.value);
    }
  }
  return { events: sortedEvents, corruptLines };
}
