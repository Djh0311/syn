import fs from "node:fs";
import path from "node:path";
import type { MorningMissingSource } from "../../shared/contracts/morningCompanion";
import { morningFailureKind } from "../../shared/morningMissingSource";
import type { MachineNodeConfig } from "../../shared/protocol";

interface BriefObservation {
  nodeId: string;
  projectId: string;
  projectName: string;
  machineLabel: string;
  generatedAt: string;
}

interface BriefLookupResult {
  byNode: Map<string, BriefObservation>;
  byNodeProject: Map<string, BriefObservation>;
}

function pickNewer(prev: BriefObservation | undefined, next: BriefObservation): BriefObservation {
  if (!prev) return next;
  return Date.parse(next.generatedAt) >= Date.parse(prev.generatedAt) ? next : prev;
}

/** Read only the newest needed successful morning briefs from local disk in reverse date order with early stop. */
function readLatestNeededBriefs(
  dataDir: string,
  nowMs: number,
  neededNodeIds: Set<string>,
  neededProjectKeys: Set<string>,
  neededLabelNodeIds: Set<string>,
): BriefLookupResult {
  const byNode = new Map<string, BriefObservation>();
  const byNodeProject = new Map<string, BriefObservation>();
  if (neededNodeIds.size === 0 && neededProjectKeys.size === 0 && neededLabelNodeIds.size === 0) {
    return { byNode, byNodeProject };
  }
  const root = path.join(dataDir, "modules", "morning", "briefs");
  if (!fs.existsSync(root)) return { byNode, byNodeProject };
  let days: string[];
  try {
    days = fs.readdirSync(root).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort((a, b) => b.localeCompare(a));
  } catch (err) {
    console.warn("[morningMissingSources] read briefs root failed:", err);
    return { byNode, byNodeProject };
  }
  const remainingNodes = new Set(neededNodeIds);
  const remainingProjects = new Set(neededProjectKeys);
  const remainingLabels = new Set(neededLabelNodeIds);
  const relevantNodeIds = new Set<string>([...neededNodeIds, ...neededLabelNodeIds]);
  for (const key of neededProjectKeys) relevantNodeIds.add(key.slice(0, key.indexOf("\0")));

  for (const day of days) {
    if (remainingNodes.size === 0 && remainingProjects.size === 0 && remainingLabels.size === 0) break;
    const dayDir = path.join(root, day);
    let files: string[];
    try {
      files = fs.readdirSync(dayDir).filter((file) => file.endsWith(".json") && !file.includes(".tmp."));
    } catch (err) {
      console.warn("[morningMissingSources] read briefs day dir failed:", dayDir, err);
      continue;
    }
    const satisfiedNodesToday = new Set<string>();
    const satisfiedProjectsToday = new Set<string>();
    const satisfiedLabelsToday = new Set<string>();
    for (const file of files) {
      const fullPath = path.join(dayDir, file);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const b = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        if (
          (b.status !== "ok" && b.status !== "no_change") ||
          typeof b.nodeId !== "string" ||
          !relevantNodeIds.has(b.nodeId) ||
          typeof b.generatedAt !== "string"
        ) {
          continue;
        }
        const ts = Date.parse(b.generatedAt);
        if (!Number.isFinite(ts) || ts > nowMs) continue;
        const obs: BriefObservation = {
          nodeId: b.nodeId,
          projectId: typeof b.projectId === "string" ? b.projectId : "",
          projectName: typeof b.projectName === "string" ? b.projectName : "",
          machineLabel: typeof b.machineLabel === "string" ? b.machineLabel : "",
          generatedAt: b.generatedAt,
        };
        if (remainingNodes.has(obs.nodeId) || satisfiedNodesToday.has(obs.nodeId)) {
          byNode.set(obs.nodeId, pickNewer(byNode.get(obs.nodeId), obs));
          satisfiedNodesToday.add(obs.nodeId);
        }
        if (obs.machineLabel && (remainingLabels.has(obs.nodeId) || satisfiedLabelsToday.has(obs.nodeId))) {
          byNode.set(obs.nodeId, pickNewer(byNode.get(obs.nodeId), obs));
          satisfiedLabelsToday.add(obs.nodeId);
        }
        if (obs.projectId) {
          const pKey = `${obs.nodeId}\0${obs.projectId}`;
          if (remainingProjects.has(pKey) || satisfiedProjectsToday.has(pKey)) {
            byNodeProject.set(pKey, pickNewer(byNodeProject.get(pKey), obs));
            satisfiedProjectsToday.add(pKey);
          }
        }
      } catch (err) {
        console.warn("[morningMissingSources] skip unreadable brief checkpoint:", fullPath, err);
      }
    }
    for (const nid of satisfiedNodesToday) remainingNodes.delete(nid);
    for (const pKey of satisfiedProjectsToday) remainingProjects.delete(pKey);
    for (const nid of satisfiedLabelsToday) remainingLabels.delete(nid);
  }
  return { byNode, byNodeProject };
}

export function enrichMorningMissingSources(
  sources: MorningMissingSource[],
  dataDir: string,
  configs: readonly MachineNodeConfig[],
  nowMs: number,
): void {
  if (!sources.length) return;
  const targets = sources.filter((s) => s.sourceKind === "remote_node" || s.sourceKind === "project_assistant");
  if (!targets.length) return;

  const configLabels = new Map(configs.map((n) => [n.nodeId, n.label]));
  const neededNodeIds = new Set<string>();
  const neededProjectKeys = new Set<string>();
  const neededLabelNodeIds = new Set<string>();

  for (const source of targets) {
    const nodeId = source.nodeId;
    if (!nodeId) continue;
    const needsLastSuccess = source.lastSuccessAt === undefined || source.lastSuccessAt === null;
    const needsLabel = !source.machineLabel && !configLabels.get(nodeId);
    if (needsLastSuccess) {
      if (source.projectId) neededProjectKeys.add(`${nodeId}\0${source.projectId}`);
      else neededNodeIds.add(nodeId);
    }
    if (needsLabel) neededLabelNodeIds.add(nodeId);
  }

  const { byNode, byNodeProject } = readLatestNeededBriefs(
    dataDir,
    nowMs,
    neededNodeIds,
    neededProjectKeys,
    neededLabelNodeIds,
  );

  for (const source of targets) {
    const exactObs = source.nodeId && source.projectId ? byNodeProject.get(`${source.nodeId}\0${source.projectId}`) : undefined;
    const nodeObs = source.nodeId ? byNode.get(source.nodeId) : undefined;
    const primaryObs = source.projectId ? exactObs : nodeObs;
    source.machineLabel ??=
      (source.nodeId ? configLabels.get(source.nodeId) : undefined) ??
      primaryObs?.machineLabel ??
      nodeObs?.machineLabel ??
      source.nodeId ??
      "未知机器";
    if (!source.failureKind && source.sourceKind !== "remote_node") {
      source.failureKind = morningFailureKind(source.reason, true);
    }
    if (source.lastSuccessAt === undefined) {
      source.lastSuccessAt = primaryObs?.generatedAt ?? null;
    } else if (source.lastSuccessAt === null && primaryObs?.generatedAt) {
      source.lastSuccessAt = primaryObs.generatedAt;
    }
    if (!source.unreadSummary?.length) {
      source.unreadSummary = [
        source.projectId
          ? `${source.label}的昨夜对话、交付与待办（未读全）`
          : "昨夜具体事项未知",
      ];
    }
  }
}
