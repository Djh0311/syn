import {
  classifyKbDocumentTier, isKbShell, loadKnowledgeRecallConfig, rankAndFilterKbHits,
  hanText, isOpeningBackground, kbFtsExpression, kbQueryTerms, kbSearchExcerpt, scoreOpeningKbMatch, topicPrefix,
  scoreKbMatch, wrapUntrustedReferenceBlock, sanitizeUntrustedReferenceSnippet, type KbSearchOptions,
} from "./kbRecallPolicy";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mergeManagedGlobalRulesContent, stripRetiredGlobalRuleBlocks } from "../../infra/config/globalRulesDistribute";
import type { KbMirrorCoordinator } from "./kbMirror";
import {
  DEPRECATED_LEDGER_DOC,
  KB_PROFILE_DOC,
  KB_VERIFICATION_HINT,
  business,
  diff,
  hashContent,
  normalized,
  shelfOf,
  type ReadOnlyShelf,
} from "./markdownStorePaths";
import {
  DistillMaterialItem,
  MemoryChange,
  MemoryChangeDetail,
  type KbSearchHit,
  type StartupAgentsMdPayload,
  type StartupContextPayload,
} from "../../shared/protocol";

export const KB_AGENTS_MD_DOC = "AGENTS.md";
const MAX_AGENTS_MD_CHARS = 8000;

export interface KbQueryDoc {
  relPath: string;
  title: string;
  content: string;
  updatedAt: string;
}

export interface KbCommittedOverlayEntry {
  content: string | null;
  baseDiskHash: string | null;
  commitSha: string | null;
  atMs: number;
}

export interface KbQueryHost {
  kbDir: string;
  snapshotDataDir: string;
  mounts: readonly ReadOnlyShelf[];
  committedOverlay: ReadonlyMap<string, KbCommittedOverlayEntry>;
  kbMirror?: KbMirrorCoordinator;
  location: (rel: string) => { root: string; key: string; mount?: ReadOnlyShelf };
  walkDocs: (
    visit: (relPath: string, stat: fs.Stats) => void,
    include: (path: string) => boolean,
    skipUnreadable?: boolean,
  ) => void;
  readDoc: (rel: string) => KbQueryDoc;
  readOptional: (rel: string) => string | null;
}

export interface DistillDocEntry {
  fileName: string;
  relPath: string;
  updatedAt: string;
  content: string;
}

export type DistillDocCache = Map<
  string,
  { mtimeMs: number; size: number; doc: DistillDocEntry }
>;

export type GitHistoryCache = Map<string, { stamp: string; items: MemoryChange[] }>;

export type KbDocumentSearchOptions = KbSearchOptions & { skipIfIndexCold?: boolean };

// Apply the same private-directory and file checks to both the reader and the writer.
function searchIndexFile(host: KbQueryHost, readOnly: boolean) {
  const dir = path.join(host.snapshotDataDir, "modules", "kb-search");
  const base = fs.realpathSync(host.snapshotDataDir);
  let parent = base;
  for (const segment of ["modules", "kb-search"]) {
    parent = path.join(parent, segment);
    if (!readOnly) {
      try {
        fs.mkdirSync(parent, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o022) {
      throw Error("Private index directory unavailable");
    }
  }
  const file = path.join(dir, hashContent(JSON.stringify([host.kbDir, host.mounts])) + "-v3.sqlite");
  const fd = fs.openSync(
    file,
    (readOnly ? fs.constants.O_RDONLY : fs.constants.O_CREAT | fs.constants.O_RDWR) | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    ) {
      throw Error("Private index unavailable");
    }
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

function readHotIndex(host: KbQueryHost, read: (index: DatabaseSync) => void): boolean {
  const index = new DatabaseSync(searchIndexFile(host, true), { readOnly: true });
  try {
    if (!index.prepare("SELECT 1 FROM stamps LIMIT 1").get()) return false;
    read(index);
    return true;
  } finally {
    index.close();
  }
}

function removeIndexFiles(file: string) {
  for (const suffix of ["-wal", "-shm", ""]) {
    try { fs.unlinkSync(file + suffix); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
}

function syncSearchIndex(host: KbQueryHost, cfg: ReturnType<typeof loadKnowledgeRecallConfig>,
  read?: (index: DatabaseSync) => void, rebuild = false) {
  const file = searchIndexFile(host, false);
  const build = (target: string, reset: boolean) => {
    if (reset || !fs.statSync(target).size) {
      for (const version of [1, 2]) {
        try { removeIndexFiles(target.replace(/-v3\.sqlite$/, "-v" + version + ".sqlite")); }
        catch (err) { console.warn("[kb-search] failed to clean legacy index:", err); }
      }
    }
    return updateSearchIndex(host, target, cfg, read, reset);
  };
  try {
    return build(file, rebuild);
  } catch (err) {
    if (!(err instanceof Error) || !/malformed|corrupt|not a database/i.test(err.message)) throw err;
    console.warn("[kb-search] rebuilding corrupt index:", file, err.message);
    removeIndexFiles(file);
    return build(searchIndexFile(host, false), true);
  }
}

function updateSearchIndex(host: KbQueryHost, file: string, cfg: ReturnType<typeof loadKnowledgeRecallConfig>,
  read: ((index: DatabaseSync) => void) | undefined, rebuild: boolean) {
  let indexedCount = 0, topicClipCount = 0, filteredShellCount = 0;
  const index = new DatabaseSync(file);
  try {
    index.exec(
      "CREATE TABLE IF NOT EXISTS stamps (key TEXT PRIMARY KEY, stamp TEXT); CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(key UNINDEXED,title,content,han,tokenize='trigram'); BEGIN IMMEDIATE",
    );
    if (rebuild) index.exec("DELETE FROM docs; DELETE FROM stamps");
    const stamps = new Map(index.prepare("SELECT key,stamp FROM stamps").all()
      .map(row => [String(row.key), String(row.stamp)]));
    const remove = index.prepare("DELETE FROM docs WHERE key=?");
    const record = index.prepare("INSERT OR REPLACE INTO stamps VALUES (?,?)");
    const insert = index.prepare("INSERT INTO docs VALUES (?,?,?,?)");
    host.walkDocs(
      (key, stat) => {
        if (key.toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase()) return;
        const stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.size].join("/");
        const previous = stamps.get(key);
        if (previous === stamp) { stamps.delete(key); return; }
        let doc: KbQueryDoc;
        try {
          if (key.includes("\\")) throw Error("Invalid KB path");
          doc = host.readDoc(key);
        } catch (err) {
          console.warn("[kb-search] skip unreadable/invalid doc:", key, err instanceof Error ? err.message : String(err));
          return;
        }
        stamps.delete(key);
        if (previous) remove.run(key);
        if (rebuild) {
          indexedCount++;
          if (topicPrefix.test(key)) {
            topicClipCount++;
            if (isKbShell(classifyKbDocumentTier(key, doc.content), cfg)) filteredShellCount++;
          }
        }
        insert.run(key, doc.title, doc.content, hanText(doc.title + "\n" + doc.content));
        record.run(key, stamp);
      },
      () => true,
    );
    const forget = index.prepare("DELETE FROM stamps WHERE key=?");
    for (const key of stamps.keys()) {
      remove.run(key);
      forget.run(key);
    }
    read?.(index);
    index.exec("COMMIT");
    return { indexedCount, topicClipCount, filteredShellCount, indexFile: file };
  } finally {
    index.close();
  }
}

export function rebuildKbSearchIndex(host: KbQueryHost) {
  return syncSearchIndex(host, loadKnowledgeRecallConfig(host.snapshotDataDir), undefined, true);
}

export function warmKbSearchIndex(host: KbQueryHost) {
  syncSearchIndex(host, loadKnowledgeRecallConfig(host.snapshotDataDir));
}

/** Search KB documents via SQLite FTS5 trigram index with safe full-walk fallback and committed-overlay merge. */
export function searchKbDocuments(host: KbQueryHost, query: string, limit?: number, opts?: KbDocumentSearchOptions): KbSearchHit[] {
  const cfg = loadKnowledgeRecallConfig(host.snapshotDataDir);
  const phrase = query.trim().toLowerCase();
  const candidates = kbQueryTerms(phrase, !!opts?.opening);
  if (!candidates.length) return [];
  let terms = candidates, totalDocs = 0;
  const docFreq = new Map<string, number>();
  const project = opts?.opening?.projectName?.toLowerCase();
  const hits: KbSearchHit[] = [];
  const match = (relPath: string, title: string, content: string) => {
    const heading = title.toLowerCase();
    const body = content.toLowerCase();
    const found = terms.filter((term) => heading.includes(term) || body.includes(term));
    if (!found.length) return;
    const shelf = host.location(relPath).mount?.shelf ?? shelfOf(relPath);
    const doc = classifyKbDocumentTier(relPath, content, shelf);
    if (isKbShell(doc, cfg)) return;
    const projectBonus = project && (relPath.toLowerCase().includes(project) || heading.includes(project)
      || body.includes(project)) ? 5 : 0;
    const base = opts?.opening
      ? scoreOpeningKbMatch({ heading, body: doc.body.toLowerCase(), terms: found, phrase, tier: doc.recallTier, totalDocs, docFreq })
      : scoreKbMatch(heading, body, terms, phrase, doc.recallTier);
    const score = base + projectBonus;
    if ((opts?.opening && !base) || score < (opts?.minScore ?? 0)) return;
    const { line, snippet } = kbSearchExcerpt(content, phrase, found, !!opts?.opening);
    const reference = opts?.opening ? title.slice(0, 80) + "\n" + snippet : snippet;
    hits.push({
      relPath, shelf, score, line,
      title: doc.untrustedReference ? sanitizeUntrustedReferenceSnippet(title).slice(2).replace(/\s+/g, " ") : title,
      recallTier: doc.recallTier, untrustedReference: doc.untrustedReference, hasOwnerAnnotation: doc.hasOwnerAnnotation,
      snippet: doc.untrustedReference ? wrapUntrustedReferenceBlock(relPath, reference) : snippet,
    });
  };
  try {
    const read = (index: DatabaseSync) => {
      hits.length = 0;
      const queries = candidates.map(kbFtsExpression);
      if (opts?.opening) {
        totalDocs = Number(index.prepare("SELECT COUNT(*) AS n FROM stamps").get()?.n);
        const count = index.prepare("SELECT COUNT(*) AS n FROM docs WHERE docs MATCH ?");
        for (const [i, sql] of queries.entries()) if (sql) docFreq.set(candidates[i], Number(count.get(sql)?.n));
        terms = candidates.filter(term => !isOpeningBackground(totalDocs, docFreq.get(term) ?? 0));
      }
      const searchable = queries.filter((sql, i) => sql && (!opts?.opening || terms.includes(candidates[i])));
      // Never scan the whole index for short tokens or an opening with no specific terms.
      if ((opts?.opening || opts?.skipIfIndexCold) && !searchable.length) return;
      const indexed = opts?.opening || opts?.skipIfIndexCold || searchable.length === queries.length;
      // Bound full-text materialization for broad prompts before applying tier and project scoring.
      const select = "SELECT key,title,content FROM docs WHERE docs MATCH ?";
      const expression = searchable.join(" OR ");
      const rows = opts?.skipIfIndexCold
        ? index.prepare(select + " ORDER BY rank LIMIT ?").iterate(expression, Math.max(64, cfg.maxTotalHits * 4))
        : indexed ? index.prepare(select).iterate(expression)
        : index.prepare("SELECT key,title,content FROM docs").iterate();
      for (const row of rows) {
        if (String(row.key).toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase()) continue;
        match(String(row.key), String(row.title), String(row.content));
      }
    };
    if (opts?.skipIfIndexCold) {
      if (!readHotIndex(host, read)) return [];
    } else {
      syncSearchIndex(host, cfg, read);
    }
  } catch {
    if (opts?.skipIfIndexCold) return [];
    hits.length = 0;
    host.walkDocs(
      (key) => {
        if (key.toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase()) return;
        const doc = host.readDoc(key);
        match(key, doc.title, doc.content);
      },
      () => true,
      true,
    );
  }

  if (host.committedOverlay.size > 0) {
    const overlayByLowerPath = new Map<string, { clean: string; content: string | null }>();
    for (const [relPath, overlay] of host.committedOverlay.entries()) {
      const clean = normalized(relPath);
      overlayByLowerPath.set(clean.toLowerCase(), { clean, content: overlay.content });
    }
    // Evict all stale disk/FTS hits for every path touched by committedOverlay first,
    // whether the overlay deleted the file (`content === null`) or edited/retracted text.
    for (let idx = hits.length - 1; idx >= 0; idx--) {
      if (overlayByLowerPath.has(hits[idx].relPath.toLowerCase())) {
        hits.splice(idx, 1);
      }
    }
    for (const { clean, content } of overlayByLowerPath.values()) {
      if (content === null || clean.toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase()) continue;
      const heading = content.match(/^#\s+(.+)$/m);
      const title = heading ? heading[1].trim() : path.basename(clean, path.extname(clean));
      match(clean, title, content);
    }
  }
  return rankAndFilterKbHits(hits, cfg, limit, opts);
}

const WORKFLOW_DIR_NAVIGATION_HINT = "通用工作流现已拆入 `工作流/` 目录（旧单文件 `工作流.md` 已退场）。";

function effectiveVerificationHint(kbMirror?: KbMirrorCoordinator): string {
  const baseHint = `${KB_VERIFICATION_HINT}${WORKFLOW_DIR_NAVIGATION_HINT}`;
  const ageMs = kbMirror?.getMirrorAgeMs() ?? null;
  if (ageMs !== null && ageMs > 30 * 60 * 1000) {
    const minutes = Math.floor(ageMs / 60_000);
    return `${baseHint}\n\n（注意：当前本机知识库镜像距上次同步已超过 ${minutes} 分钟，信息可能滞后于远端知识主本。）`;
  }
  return baseHint;
}

function buildStartupAgentsMdPayload(host: KbQueryHost): StartupAgentsMdPayload {
  const raw = host.readOptional(KB_AGENTS_MD_DOC);
  if (raw === null || !raw.trim()) {
    return {
      docPath: KB_AGENTS_MD_DOC,
      label: "全局协作约定（AGENTS.md）",
      available: false,
      charCount: 0,
      content: "",
      fullContent: "",
      promptBlock: "",
      updatedAt: null,
    };
  }
  const { content: fullContent, updatedAt } = host.readDoc(KB_AGENTS_MD_DOC);
  // Layer-2/4 dedup: strip any managed global-rules block (already distributed to CLI rule files)
  // and retired Poracode lines so opening AGENTS.md never duplicates global baseline rules.
  const withoutGlobalBlock = mergeManagedGlobalRulesContent(fullContent, "");
  const dedupedRaw = withoutGlobalBlock.ok ? withoutGlobalBlock.nextContent : fullContent;
  const sourceText = stripRetiredGlobalRuleBlocks(dedupedRaw).cleaned.trim();
  const lines: string[] = [];
  let used = 0;
  for (const line of sourceText.split("\n")) {
    if (used + line.length > MAX_AGENTS_MD_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  const content = lines.join("\n").trim();
  const available = content.length > 0;
  return {
    docPath: KB_AGENTS_MD_DOC,
    label: "全局协作约定（AGENTS.md）",
    available,
    charCount: content.length,
    content,
    fullContent,
    promptBlock: available ? `[全局协作约定 · AGENTS.md]\n\n${content}` : "",
    updatedAt,
  };
}

/** Build the compact startup context payload from 我是谁.md, AGENTS.md, and mirror freshness state. */
export function buildStartupContextPayload(host: KbQueryHost): StartupContextPayload {
  const hint = effectiveVerificationHint(host.kbMirror);
  const agentsMd = buildStartupAgentsMdPayload(host);
  if (host.readOptional(KB_PROFILE_DOC) === null) {
    const fallback = "# 我是谁\n\n待用户确认个人画像。";
    return {
      docPath: KB_PROFILE_DOC,
      label: "我是谁（精简版）",
      charCount: 0,
      content: "",
      fullContent: fallback,
      verificationHint: hint,
      promptBlock: hint,
      includesProjectCards: false,
      updatedAt: new Date(0).toISOString(),
      available: false,
      agentsMd,
    };
  }
  const { content: fullContent, updatedAt } = host.readDoc(KB_PROFILE_DOC);
  const sections = fullContent.split(/(?=^## )/m);
  const core = sections.filter((s) =>
    /^## (一句话|怎么跟他说话|怎么干活|必须先停下问他的五件事|核心画像|沟通习惯|干活规矩|更细的去哪看|路由地图|他怎么做决定)/.test(
      s,
    ),
  );
  const sourceText = core.length > 0 ? core.map((s) => s.trim()).join("\n\n") : fullContent.trim();
  const lines: string[] = [];
  let used = 0;
  for (const line of sourceText.split("\n")) {
    if (used + line.length > 4000) break;
    lines.push(line);
    used += line.length + 1;
  }
  const content = lines.join("\n").trim();
  const hasRealWhoamiContent = content.length > 0;
  return {
    docPath: KB_PROFILE_DOC,
    label: "我是谁（精简版）",
    charCount: content.length,
    content,
    fullContent,
    verificationHint: hint,
    promptBlock: hasRealWhoamiContent ? content + "\n\n" + hint : hint,
    includesProjectCards: false,
    updatedAt,
    available: hasRealWhoamiContent,
    agentsMd,
  };
}

/** Locate the enclosing git repository root and relative KB prefix. */
export function gitRepoInfoForKbDir(kbDir: string): { root: string; prefix: string } | null {
  let dir = kbDir;
  for (let depth = 0; depth < 6; depth++) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      const rel = path.relative(dir, kbDir).split(path.sep).filter(Boolean).join("/");
      return { root: dir, prefix: rel ? rel + "/" : "" };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const EXPECTED_EMPTY_KB_GIT_ERROR_RE =
  /not a git repository|does not have any commits yet|bad default revision|unknown revision/i;

function isExpectedEmptyKbGitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { status?: unknown; stderr?: unknown };
  if (err.status !== 128) return false;
  const stderr =
    typeof err.stderr === "string"
      ? err.stderr
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8")
        : "";
  return EXPECTED_EMPTY_KB_GIT_ERROR_RE.test(stderr);
}

function gitReadInKbDir(kbDir: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", "-C", kbDir, ...args], {
    encoding: "utf8",
    timeout: 4000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function toKbRel(repoPath: string, prefix: string): string | null {
  const clean = repoPath.replace(/\\/g, "/");
  if (prefix) {
    if (!clean.startsWith(prefix)) return null;
    return clean.slice(prefix.length);
  }
  return clean;
}

function gitHistoryStamp(repoRoot: string): string {
  const statSig = (targetPath: string) => {
    try {
      const st = fs.statSync(targetPath, { throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  };
  const gitDir = path.join(repoRoot, ".git");
  const headPath = path.join(gitDir, "HEAD");
  let refSig = "";
  try {
    const head = fs.readFileSync(headPath, "utf8").trim();
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    refSig = refMatch ? `${head}:${statSig(path.join(gitDir, refMatch[1]!))}` : head;
  } catch {
    refSig = "nohead";
  }
  return `${refSig}|${statSig(headPath)}|${statSig(path.join(gitDir, "index"))}|${statSig(path.join(gitDir, "packed-refs"))}`;
}

/** Check whether a git change ID has a parent commit. */
export function hasGitParentInKbDir(kbDir: string, changeId: string): boolean {
  if (!/^git-[0-9a-f]{40}$/.test(changeId)) return false;
  return gitReadInKbDir(kbDir, ["show", "-s", "--format=%P", changeId.slice(4)]).trim().length > 0;
}

/** Read and cache git commit history affecting Markdown files under kbDir. */
export function listGitHistoryFromKb(
  kbDir: string,
  cache: GitHistoryCache,
  limit = 30,
  day?: string,
): MemoryChange[] {
  if (!fs.existsSync(kbDir)) return [];
  const repo = gitRepoInfoForKbDir(kbDir);
  if (!repo) return [];
  const cacheKey = `${limit}:${day ?? ""}`;
  const stamp = gitHistoryStamp(repo.root);
  const cached = cache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.items;
  try {
    const out = gitReadInKbDir(kbDir, [
      "log",
      ...(day
        ? ["--since=" + day + " 00:00:00", "--until=" + day + " 23:59:59"]
        : ["-n", String(Math.max(1, Math.min(limit, 50)))]),
      "--format=__COMMIT__%n%H%x1f%aI%x1f%an%x1f%s",
      "--name-only",
      "--",
      "*.md",
    ]);
    const items: MemoryChange[] = [];
    for (const block of out.split("__COMMIT__\n")) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const lines = trimmed.split(/\r?\n/);
      const [sha, isoDate, author, ...subjectParts] = lines[0].split("\x1f");
      if (!sha || !/^[0-9a-f]{7,40}$/.test(sha) || !isoDate) continue;
      const summary = subjectParts.join(" ").trim() || sha.slice(0, 7);
      const paths: string[] = [];
      for (const raw of lines.slice(1)) {
        const p = toKbRel(raw.trim(), repo.prefix);
        if (!p) continue;
        try {
          const safe = business(p);
          if (!paths.includes(safe)) paths.push(safe);
        } catch {
          /* skip non-business/ignored paths */
        }
      }
      if (!paths.length) continue;
      const parsed = MemoryChange.safeParse({
        changeId: `git-${sha}`,
        by: (author || "git").trim() || "git",
        summary,
        createdAt: isoDate,
        paths,
        source: "git",
        revertable: false,
      });
      if (parsed.success) items.push(parsed.data);
    }
    cache.set(cacheKey, { stamp, items });
    return items;
  } catch (error) {
    if (isExpectedEmptyKbGitError(error)) {
      cache.set(cacheKey, { stamp, items: [] });
      return [];
    }
    console.warn("[kb] 知识库 Git 历史读取失败", error);
    return [];
  }
}

/** Read detailed file diffs for a git commit change ID. */
export function getGitHistoryDetailFromKb(
  kbDir: string,
  changeId: string,
  include?: (rel: string) => boolean,
): MemoryChangeDetail {
  const sha = changeId.replace(/^git[-:]/, "");
  const repo = gitRepoInfoForKbDir(kbDir);
  if (!/^[0-9a-f]{7,40}$/.test(sha) || !repo) throw Error("Unknown change");
  const metaOut = gitReadInKbDir(kbDir, ["show", "-s", "--format=%H%x1f%aI%x1f%an%x1f%s", sha]).trim();
  const [fullSha, isoDate, author, ...subjectParts] = metaOut.split("\x1f");
  if (!fullSha || !isoDate) throw Error("Unknown change");
  const namesOut = gitReadInKbDir(kbDir, ["show", "--name-only", "--format=", sha, "--", "*.md"]);
  const safePaths: string[] = [];
  for (const raw of namesOut.split(/\r?\n/)) {
    const p = toKbRel(raw.trim(), repo.prefix);
    if (!p) continue;
    try {
      const safe = business(p);
      if (!safePaths.includes(safe)) safePaths.push(safe);
    } catch {
      /* ignore */
    }
  }
  const readRevision = (rev: string): string | null => {
    try {
      return gitReadInKbDir(kbDir, ["show", rev]);
    } catch {
      return null;
    }
  };
  const files = (include ? safePaths.filter(include) : safePaths.slice(0, 15)).map((relPath) => {
    const gitPath = repo.prefix + relPath;
    const beforeContent = readRevision(`${fullSha}^:${gitPath}`);
    const afterContent = readRevision(`${fullSha}:${gitPath}`) ?? "";
    return { relPath, beforeContent, afterContent, diffLines: diff(beforeContent, afterContent) };
  });
  return MemoryChangeDetail.parse({
    changeId: `git-${fullSha}`,
    by: (author || "git").trim() || "git",
    summary: subjectParts.join(" ").trim() || fullSha.slice(0, 7),
    createdAt: isoDate,
    paths: safePaths,
    source: "git",
    revertable: false,
    files,
  });
}

/** List distill Markdown documents across local and legacy mounts with mtime/size caching. */
export function listDistillDocsFromStore(host: KbQueryHost, cache: DistillDocCache): DistillDocEntry[] {
  const isDistillDoc = (p: string) => /^(?:本机沉淀(?:-本机)?|沉淀)\/[^/]+\.md$/i.test(p);
  const docs: DistillDocEntry[] = [];
  const seen = new Set<string>();
  host.walkDocs(
    (relPath, stat) => {
      seen.add(relPath);
      const cached = cache.get(relPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        docs.push(cached.doc);
        return;
      }
      try {
        const doc = host.readDoc(relPath);
        const entry: DistillDocEntry = {
          fileName: path.posix.basename(doc.relPath),
          relPath: doc.relPath,
          updatedAt: doc.updatedAt,
          content: doc.content,
        };
        cache.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, doc: entry });
        docs.push(entry);
      } catch {
        /* Skip unreadable distill doc */
      }
    },
    isDistillDoc,
    true,
  );
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }
  return docs.sort((a, b) => {
    const aLegacy = a.relPath.startsWith("沉淀/") ? 1 : 0;
    const bLegacy = b.relPath.startsWith("沉淀/") ? 1 : 0;
    if (aLegacy !== bLegacy) return aLegacy - bLegacy;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.relPath.localeCompare(a.relPath);
  });
}

/** Parse structured DistillMaterialItem records from a distill Markdown document receipt block. */
export function extractDistillReceiptItems(content: string): DistillMaterialItem[] {
  const marker = "覆盖清单与程序事实\n\n```json\n";
  const at = content.lastIndexOf(marker);
  if (at < 0) return [];
  const raw = content.slice(at + marker.length).trimEnd().replace(/\n```$/, "");
  try {
    const parsed = JSON.parse(raw) as { schemaVersion?: unknown; items?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) return [];
    const result: DistillMaterialItem[] = [];
    for (const entry of parsed.items) {
      const checked = DistillMaterialItem.safeParse(entry);
      if (checked.success) result.push(checked.data);
    }
    return result;
  } catch (error) {
    console.warn("知识库沉淀回执解析失败", error);
    return [];
  }
}

/** Collect latest pending-confirmation distill items across non-legacy distill docs. */
export function listPendingDistillItemsFromDocs(docs: DistillDocEntry[]): DistillMaterialItem[] {
  const byId = new Map<string, { item: DistillMaterialItem; docUpdatedAt: string; docRelPath: string }>();
  const timeOf = (ts: string | undefined, fallback: string) => {
    const ms = Date.parse(ts || fallback);
    return Number.isFinite(ms) ? ms : 0;
  };
  const isNewer = (
    cand: DistillMaterialItem,
    candDoc: { updatedAt: string; relPath: string },
    prev: { item: DistillMaterialItem; docUpdatedAt: string; docRelPath: string },
  ) => {
    const candTs = timeOf(cand.resolution.updatedAt, candDoc.updatedAt);
    const prevTs = timeOf(prev.item.resolution.updatedAt, prev.docUpdatedAt);
    if (candTs !== prevTs) return candTs > prevTs;
    const cmpIso = cand.resolution.updatedAt.localeCompare(prev.item.resolution.updatedAt);
    if (cmpIso !== 0) return cmpIso > 0;
    const candDocTs = timeOf(candDoc.updatedAt, candDoc.updatedAt);
    const prevDocTs = timeOf(prev.docUpdatedAt, prev.docUpdatedAt);
    if (candDocTs !== prevDocTs) return candDocTs > prevDocTs;
    const cmpRel = candDoc.relPath.localeCompare(prev.docRelPath);
    if (cmpRel !== 0) return cmpRel > 0;
    return prev.item.resolution.status === "pending_confirmation" && cand.resolution.status !== "pending_confirmation";
  };

  for (const doc of docs.filter((d) => !d.relPath.startsWith("沉淀/"))) {
    for (const rawItem of extractDistillReceiptItems(doc.content)) {
      const item: DistillMaterialItem = { ...rawItem, docRelPath: doc.relPath };
      const prev = byId.get(item.itemId);
      if (!prev || isNewer(item, doc, prev)) {
        byId.set(item.itemId, { item, docUpdatedAt: doc.updatedAt, docRelPath: doc.relPath });
      }
    }
  }

  return [...byId.values()]
    .map((entry) => entry.item)
    .filter((item) => item.resolution.status === "pending_confirmation")
    .sort((a, b) => {
      const ta = Date.parse(a.resolution.updatedAt) || 0;
      const tb = Date.parse(b.resolution.updatedAt) || 0;
      return tb - ta || b.resolution.updatedAt.localeCompare(a.resolution.updatedAt) || a.itemId.localeCompare(b.itemId);
    });
}

export interface DistilledCapabilityRecord {
  itemId: string;
  subKind: "tool" | "remote_service";
  name: string;
  machine: string;
  detail: string;
  proposedContent: string;
  command?: string;
  cwd?: string;
  serviceHint?: string;
  docRelPath?: string;
  kbMirrorPath?: string;
  threadId: string;
  projectName: string;
  updatedAt: string;
  status: "auto_applied" | "confirmed";
}

/** Collect deduplicated tool/service capabilities from confirmed or auto-applied distill receipts. */
export function listDistilledCapabilitiesFromDocs(docs: DistillDocEntry[]): DistilledCapabilityRecord[] {
  const deduped = new Map<string, DistilledCapabilityRecord>();
  for (const doc of docs) {
    for (const item of extractDistillReceiptItems(doc.content)) {
      if (item.kind !== "tool_or_service") continue;
      const status = item.resolution.status;
      if (status !== "auto_applied" && status !== "confirmed") continue;
      if (item.resolution.toolId) continue;
      const target =
        item.resolution.appliedTarget?.kind === "tool_or_service"
          ? item.resolution.appliedTarget
          : item.suggestedTarget;
      if (target.kind !== "tool_or_service") continue;
      const updatedAt = item.resolution.updatedAt || doc.updatedAt;
      const candidate: DistilledCapabilityRecord = {
        itemId: item.itemId,
        subKind: target.subKind,
        name: target.name,
        machine: target.machine,
        detail: item.detail,
        proposedContent: item.proposedContent,
        ...(target.command ? { command: target.command } : {}),
        ...(target.cwd ? { cwd: target.cwd } : {}),
        ...(target.serviceHint ? { serviceHint: target.serviceHint } : {}),
        docRelPath: doc.relPath,
        ...(target.kbMirrorPath ? { kbMirrorPath: target.kbMirrorPath } : {}),
        threadId: item.threadId,
        projectName: item.projectName,
        updatedAt,
        status,
      };
      const key = JSON.stringify([target.subKind, target.machine.toLowerCase(), target.name.toLowerCase()]);
      const prev = deduped.get(key);
      const prevMs = prev ? Date.parse(prev.updatedAt) || 0 : -1;
      const nextMs = Date.parse(updatedAt) || 0;
      if (!prev || nextMs > prevMs) {
        deduped.set(key, candidate);
      }
    }
  }
  return [...deduped.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}
