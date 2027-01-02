import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
} from "../../infra/config/unifiedConfigStore";
import type { SharedFactRecord } from "../../shared/contracts/unifiedConfig";
import { resolveContainedProjectPath } from "./projectHarnessTools";

/**
 * Lightweight reverse-sync for shared infrastructure / facts (`src/kernel/harness/sharedFactSync.ts`).
 *
 * Strictly follows Batch 2 §六 anti-over-engineering iron rule:
 * - Zero new SQLite tables, zero cross-turn thread injection engines, zero separate sync ledgers
 * - Reads canonical `sharedFacts` from unified config (`runtime-and-automation.json`)
 * - Locates active projects declaring dependencies in their Harness docs (`docs/harness/plan.md` / `docs/harness/TOOLS.md`)
 * - Clears stale text inside the dedicated `<!-- SYN:SHARED-FACTS:BEGIN/END -->` block and writes 1 dated reminder line
 * - Never overwrites `<!-- SYN:TOOLS:START/END -->` or human-authored prose outside the managed block
 * - Provides a read-only audit helper for the morning briefing to flag unsynced active dependent projects
 */

export const SHARED_FACTS_BEGIN_MARKER = "<!-- SYN:SHARED-FACTS:BEGIN -->";
export const SHARED_FACTS_END_MARKER = "<!-- SYN:SHARED-FACTS:END -->";

const HARNESS_FACT_DOC_CANDIDATES = ["docs/harness/plan.md", "docs/harness/TOOLS.md"] as const;
const DEPS_COMMENT_RE = /<!--\s*syn-deps\s*:\s*([^>]+?)-->/gi;
const DEPS_LINE_RE = /^\s*(?:[-*+]\s*)?(?:依赖设施|依赖公共设施|shared-deps)\s*[:：]\s*(.+)$/gim;

export interface SharedFactProjectInput {
  projectId: string;
  name: string;
  cwd: string;
  archived?: boolean;
  isSystem?: boolean;
}

export interface SharedFactSyncProjectItem {
  projectId: string;
  projectName: string;
  docRelPath: string;
  matchedFactIds: string[];
  changed: boolean;
  updated: boolean;
  residualStaleTerms: Array<{ factId: string; factName: string; terms: string[] }>;
}

export interface SharedFactSyncResult {
  dryRun: boolean;
  totalFacts: number;
  scannedProjects: number;
  affectedProjects: number;
  updatedProjects: number;
  items: SharedFactSyncProjectItem[];
}

export interface SharedFactAuditFinding {
  projectId: string;
  projectName: string;
  docRelPath: string;
  factId: string;
  factName: string;
  updatedAt: string;
  missingReminder: boolean;
  staleTermsFound: string[];
  summaryLine: string;
}

function splitDepIds(raw: string): string[] {
  return raw
    .split(/[,，、\s]+/)
    .map((s) => s.replace(/^`|`$/g, "").trim().toLowerCase())
    .filter((s) => s.length > 0 && /^[a-z0-9._:-]+$/i.test(s));
}

/** Extract declared shared-fact dependency IDs from a Harness markdown document. */
export function parseHarnessSharedFactDeps(markdown: string): string[] {
  const ids = new Set<string>();
  for (const m of markdown.matchAll(DEPS_COMMENT_RE)) {
    for (const id of splitDepIds(m[1] ?? "")) ids.add(id);
  }
  for (const m of markdown.matchAll(DEPS_LINE_RE)) {
    for (const id of splitDepIds(m[1] ?? "")) ids.add(id);
  }
  return [...ids];
}

function stripManagedSharedFactsBlock(content: string): string {
  const startIdx = content.indexOf(SHARED_FACTS_BEGIN_MARKER);
  const endIdx = startIdx >= 0 ? content.indexOf(SHARED_FACTS_END_MARKER, startIdx) : -1;
  if (startIdx < 0 || endIdx < startIdx) return content;
  return content.slice(0, startIdx) + content.slice(endIdx + SHARED_FACTS_END_MARKER.length);
}

function findResidualStaleTerms(
  contentOutsideManagedBlock: string,
  facts: readonly SharedFactRecord[],
): Array<{ factId: string; factName: string; terms: string[] }> {
  const lower = contentOutsideManagedBlock.toLowerCase();
  const hits: Array<{ factId: string; factName: string; terms: string[] }> = [];
  for (const fact of facts) {
    const terms = (fact.staleTerms ?? [])
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && lower.includes(t.toLowerCase()));
    if (terms.length > 0) {
      hits.push({ factId: fact.id, factName: fact.name, terms: [...new Set(terms)] });
    }
  }
  return hits;
}

/** Render the dedicated managed reminder block (strictly separate from `SYN:TOOLS` block). */
export function renderManagedSharedFactsBlock(facts: readonly SharedFactRecord[]): string {
  const lines = [
    SHARED_FACTS_BEGIN_MARKER,
    "## 公共设施最新提醒（Syn 自动同步）",
    ...facts.map(
      (f) =>
        `- **${f.name}**（\`${f.id}\`，更新：${f.updatedAt}，来源：${f.source}）：${f.currentFact.replace(/[\r\n]+/g, " ").trim()}`,
    ),
    SHARED_FACTS_END_MARKER,
  ];
  return lines.join("\n");
}

/**
 * Replaces ONLY the `<!-- SYN:SHARED-FACTS:BEGIN/END -->` block in a Harness document.
 * Clears stale reminders inside the block and writes the latest 1-line reminders without touching
 * `<!-- SYN:TOOLS:START/END -->` or any human-authored content outside the block.
 */
export function mergeManagedSharedFactsBlock(
  existingContent: string,
  facts: readonly SharedFactRecord[],
): { nextContent: string; changed: boolean } {
  const startIdx = existingContent.indexOf(SHARED_FACTS_BEGIN_MARKER);
  const endIdx = startIdx >= 0 ? existingContent.indexOf(SHARED_FACTS_END_MARKER, startIdx) : -1;

  if (facts.length === 0) {
    if (startIdx < 0 || endIdx < startIdx) {
      return { nextContent: existingContent, changed: false };
    }
    const before = existingContent.slice(0, startIdx).replace(/\s+$/, "");
    const after = existingContent.slice(endIdx + SHARED_FACTS_END_MARKER.length).replace(/^\s+/, "");
    const joined = before && after ? `${before}\n\n${after}\n` : before ? `${before}\n` : after ? `${after}\n` : "";
    return { nextContent: joined, changed: joined !== existingContent };
  }

  const block = renderManagedSharedFactsBlock(facts);
  if (startIdx >= 0 && endIdx >= startIdx) {
    const nextContent =
      existingContent.slice(0, startIdx) + block + existingContent.slice(endIdx + SHARED_FACTS_END_MARKER.length);
    return { nextContent, changed: nextContent !== existingContent };
  }

  const trimmedEnd = existingContent.replace(/\s+$/, "");
  const nextContent = trimmedEnd ? `${trimmedEnd}\n\n${block}\n` : `${block}\n`;
  return { nextContent, changed: nextContent !== existingContent };
}

function writeFileAtomic(
  targetAbs: string,
  content: string,
  onConcurrentChange?: (latestOnDisk: string) => { nextContent: string; changed: boolean },
  expectedInitial?: string,
): boolean {
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  let base = expectedInitial;
  let nextContent = content;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (onConcurrentChange && base !== undefined) {
      try {
        const latest = fs.readFileSync(targetAbs, "utf8");
        if (latest !== base) {
          const remerged = onConcurrentChange(latest);
          if (!remerged.changed) return false;
          base = latest;
          nextContent = remerged.nextContent;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    const tmp = `${targetAbs}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, nextContent, "utf8");
      if (onConcurrentChange && base !== undefined) {
        try {
          const latestBeforeRename = fs.readFileSync(targetAbs, "utf8");
          if (latestBeforeRename !== base) {
            const remerged = onConcurrentChange(latestBeforeRename);
            if (!remerged.changed) return false;
            base = latestBeforeRename;
            nextContent = remerged.nextContent;
            continue;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      fs.renameSync(tmp, targetAbs);
      return true;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return false;
}

function inspectProjectHarnessDocs(projectCwd: string): Array<{
  docRelPath: string;
  absPath: string;
  content: string;
  depIds: string[];
  hasManagedBlock: boolean;
}> {
  const docs: Array<{
    docRelPath: string;
    absPath: string;
    content: string;
    depIds: string[];
    hasManagedBlock: boolean;
  }> = [];
  for (const relPath of HARNESS_FACT_DOC_CANDIDATES) {
    const checked = resolveContainedProjectPath(projectCwd, relPath, { mustBeFile: true, rejectSymlinks: true });
    if (!checked) continue;
    try {
      const content = fs.readFileSync(checked.absPath, "utf8");
      const depIds = parseHarnessSharedFactDeps(stripManagedSharedFactsBlock(content));
      const hasManagedBlock =
        content.includes(SHARED_FACTS_BEGIN_MARKER) && content.includes(SHARED_FACTS_END_MARKER);
      docs.push({ docRelPath: relPath, absPath: checked.absPath, content, depIds, hasManagedBlock });
    } catch (err) {
      console.warn("[sharedFactSync] read Harness doc failed:", checked.absPath, err);
    }
  }
  return docs;
}

function dependencyIndex(projects: readonly SharedFactProjectInput[], facts: readonly SharedFactRecord[]) {
  const entries = projects.filter(p => !p.archived && !p.isSystem && p.cwd).map(project => ({
    project, docs: inspectProjectHarnessDocs(project.cwd).map(doc => ({
      ...doc, outside: stripManagedSharedFactsBlock(doc.content).toLowerCase(),
    })),
  }));
  for (const fact of facts) {
    const id = fact.id.toLowerCase();
    const explicit = new Set((fact as SharedFactRecord & { projectIds?: string[] }).projectIds);
    const terms = [id, fact.name, ...(fact.staleTerms ?? [])].map(t => t.trim().toLowerCase()).filter(Boolean);
    const mentions = new Set<string>(explicit);
    const inferred = [];
    for (const { project, docs } of entries) {
      const declared = docs.find(d => d.depIds.includes(id));
      const match = declared ?? docs.find(d => terms.some(term => {
        let pos = d.outside.indexOf(term);
        while (pos >= 0) {
          const left = d.outside[pos - 1] ?? "";
          const right = d.outside[pos + term.length] ?? "";
          if (!(/[a-z0-9_]/.test(left) && /^[a-z0-9_]/.test(term)) &&
              !(/[a-z0-9_]/.test(right) && /[a-z0-9_]$/.test(term))) return true;
          pos = d.outside.indexOf(term, pos + 1);
        }
        return false;
      })) ?? (explicit.has(project.projectId) ? docs[0] : undefined);
      if (!match) continue;
      mentions.add(project.projectId);
      if (!declared) inferred.push(match);
    }
    // Explicit legacy declarations still work for a single project.
    if (mentions.size >= 2) for (const doc of inferred) doc.depIds.push(id);
  }
  return entries;
}

export function readSharedFactsFromUnifiedConfig(dataDir: string): SharedFactRecord[] {
  if (!dataDir || !isUnifiedConfigInitialized(dataDir)) return [];
  try {
    return readCommittedUnifiedConfig(dataDir).domains["runtime-and-automation"].sharedFacts ?? [];
  } catch (err) {
    console.warn("[sharedFactSync] read unified sharedFacts failed:", dataDir, err);
    return [];
  }
}

/**
 * Syncs canonical shared facts to all active dependent projects' Harness reminder blocks.
 * Also clears stale managed blocks when facts are deleted, project deps are removed,
 * or deps moved between `docs/harness/plan.md` and `docs/harness/TOOLS.md`.
 * Supports `dryRun: true` for preview without modifying any files on disk.
 */
export function syncSharedFactsToProjects(params: {
  dataDir: string;
  projects: readonly SharedFactProjectInput[];
  factIds?: readonly string[];
  dryRun?: boolean;
}): SharedFactSyncResult {
  const dryRun = Boolean(params.dryRun);
  // A failed read must never be interpreted as a request to delete every reminder.
  const allFacts = readCommittedUnifiedConfig(params.dataDir).domains["runtime-and-automation"].sharedFacts;
  const filterSet = params.factIds?.length
    ? new Set(params.factIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
    : null;
  const factsById = new Map<string, SharedFactRecord>();
  for (const f of allFacts) {
    factsById.set(f.id.trim().toLowerCase(), f);
  }


  const items: SharedFactSyncProjectItem[] = [];
  let updatedProjects = 0;

  const activeProjects = dependencyIndex(params.projects, allFacts);
  for (const { project, docs } of activeProjects) {
    if (docs.length === 0) continue;

    const allOutside = docs.map((d) => stripManagedSharedFactsBlock(d.content)).join("\n");
    const depSet = new Set<string>();
    let primaryDoc: (typeof docs)[number] | null = null;
    for (const d of docs) {
      if (d.depIds.length > 0) {
        for (const id of d.depIds) depSet.add(id);
        if (!primaryDoc) primaryDoc = d;
      }
    }

    const matchedAllFacts = [...depSet]
      .map((id) => factsById.get(id))
      .filter((f): f is SharedFactRecord => Boolean(f));

    // When a fact filter is specified, only skip if neither matched facts nor any stale managed block needs cleanup.
    if (filterSet && matchedAllFacts.length > 0 && !matchedAllFacts.some((f) => filterSet.has(f.id.trim().toLowerCase()))) {
      continue;
    }

    let projectUpdated = false;
    for (const doc of docs) {
      const isPrimaryTarget = primaryDoc === doc && matchedAllFacts.length > 0;
      const targetFacts = isPrimaryTarget ? matchedAllFacts : [];
      if (!isPrimaryTarget && !doc.hasManagedBlock) continue;

      const merged = mergeManagedSharedFactsBlock(doc.content, targetFacts);
      let updated = false;
      if (merged.changed && !dryRun) {
        updated = writeFileAtomic(
          doc.absPath,
          merged.nextContent,
          (latestOnDisk) => mergeManagedSharedFactsBlock(latestOnDisk, targetFacts),
          doc.content,
        );
        if (updated) projectUpdated = true;
      }
      const residualStaleTerms = isPrimaryTarget ? findResidualStaleTerms(allOutside, matchedAllFacts) : [];
      if (isPrimaryTarget || merged.changed) {
        items.push({
          projectId: project.projectId,
          projectName: project.name,
          docRelPath: doc.docRelPath,
          matchedFactIds: targetFacts.map((f) => f.id),
          changed: merged.changed,
          updated,
          residualStaleTerms,
        });
      }
    }
    if (projectUpdated) updatedProjects++;
  }

  return {
    dryRun,
    totalFacts: allFacts.length,
    scannedProjects: activeProjects.length,
    affectedProjects: items.length,
    updatedProjects,
    items,
  };
}

/**
 * Read-only audit for the morning briefing: checks every active project declaring shared-fact
 * dependencies (or carrying leftover managed blocks) against the latest canonical facts.
 */
export function auditSharedFactSyncForProjects(params: {
  dataDir: string;
  projects: readonly SharedFactProjectInput[];
}): SharedFactAuditFinding[] {
  const allFacts = readSharedFactsFromUnifiedConfig(params.dataDir);
  const factsById = new Map(allFacts.map((f) => [f.id.trim().toLowerCase(), f]));
  const findings: SharedFactAuditFinding[] = [];

  for (const { project, docs } of dependencyIndex(params.projects, allFacts)) {
    if (docs.length === 0) continue;

    const allOutsideLower = docs.map((d) => stripManagedSharedFactsBlock(d.content)).join("\n").toLowerCase();
    const primaryDoc = docs.find((d) => d.depIds.length > 0);
    const depIds = [...new Set(docs.flatMap((d) => d.depIds))];

    // Flag leftover managed blocks in projects whose deps or facts were removed
    const matchedDeps = depIds.filter((id) => factsById.has(id));
    if (matchedDeps.length === 0) {
      for (const doc of docs) {
        if (!doc.hasManagedBlock) continue;
        findings.push({
          projectId: project.projectId,
          projectName: project.name,
          docRelPath: doc.docRelPath,
          factId: "stale-block",
          factName: "已撤销公共设施提醒",
          updatedAt: "",
          missingReminder: false,
          staleTermsFound: [],
          summaryLine: `项目「${project.name}」（${doc.docRelPath}）仍残留旧公共设施受控提醒区块，需同步清理更新。`,
        });
      }
      continue;
    }

    if (!primaryDoc) continue;
    const startIdx = primaryDoc.content.indexOf(SHARED_FACTS_BEGIN_MARKER);
    const endIdx = startIdx >= 0 ? primaryDoc.content.indexOf(SHARED_FACTS_END_MARKER, startIdx) : -1;
    const managedBlock = startIdx >= 0 && endIdx >= startIdx ? primaryDoc.content.slice(startIdx, endIdx) : "";
    const matchedFacts = matchedDeps.map((id) => factsById.get(id)!);
    let flaggedPrimaryBlockDrift = false;

    for (const fact of matchedFacts) {
      const cleanFact = fact.currentFact.replace(/[\r\n]+/g, " ").trim();
      const hasLatestReminder =
        managedBlock.includes(cleanFact) && (!fact.updatedAt || managedBlock.includes(fact.updatedAt));
      const staleTermsFound = [
        ...new Set(
          (fact.staleTerms ?? [])
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && allOutsideLower.includes(t.toLowerCase())),
        ),
      ];
      if (!hasLatestReminder || staleTermsFound.length > 0) {
        if (!hasLatestReminder) flaggedPrimaryBlockDrift = true;
        const reasons: string[] = [];
        if (!hasLatestReminder) reasons.push(`尚未同步 ${fact.updatedAt} 最新事实`);
        if (staleTermsFound.length > 0) reasons.push(`残留旧写法（${staleTermsFound.join("、")}）`);
        findings.push({
          projectId: project.projectId,
          projectName: project.name,
          docRelPath: primaryDoc.docRelPath,
          factId: fact.id,
          factName: fact.name,
          updatedAt: fact.updatedAt,
          missingReminder: !hasLatestReminder,
          staleTermsFound,
          summaryLine: `项目「${project.name}」（${primaryDoc.docRelPath}）依赖公共设施「${fact.name}」，${reasons.join("且")}，需同步更新（最新：${cleanFact}）。`,
        });
      }
    }

    if (!flaggedPrimaryBlockDrift && managedBlock && mergeManagedSharedFactsBlock(primaryDoc.content, matchedFacts).changed) {
      findings.push({
        projectId: project.projectId,
        projectName: project.name,
        docRelPath: primaryDoc.docRelPath,
        factId: "stale-block",
        factName: "已撤销公共设施提醒",
        updatedAt: "",
        missingReminder: false,
        staleTermsFound: [],
        summaryLine: `项目「${project.name}」（${primaryDoc.docRelPath}）公共设施受控提醒区块仍残留已撤销条目，需同步更新。`,
      });
    }
    for (const doc of docs) {
      if (doc === primaryDoc || !doc.hasManagedBlock) continue;
      findings.push({
        projectId: project.projectId,
        projectName: project.name,
        docRelPath: doc.docRelPath,
        factId: "stale-block",
        factName: "已迁移公共设施提醒",
        updatedAt: "",
        missingReminder: false,
        staleTermsFound: [],
        summaryLine: `项目「${project.name}」（${doc.docRelPath}）仍残留重复的旧公共设施受控提醒区块，需同步清理更新。`,
      });
    }
  }
  return findings;
}
