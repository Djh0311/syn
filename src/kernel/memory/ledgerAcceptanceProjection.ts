import { isLocalNodeRef, type LocalNodeIdentity } from "../../shared/nodeIdentity";
import { LedgerItem, type MorningAcceptanceBinding, type MorningCompanion, type MorningDecisionReceipt } from "../../shared/protocol";
import { artifactIdentityConflicts } from "./artifactDecisionReceipts";
import { isOverviewAcceptanceLedgerItem } from "./overviewDecisions";
import { compareArtifactVersions } from "./decisionHelpers";

export type AcceptanceLinkedLedgerItem = LedgerItem & { morningAcceptance?: MorningAcceptanceBinding };

function sameNodeIdentity(a?: string | null, b?: string | null, local?: LocalNodeIdentity): boolean {
  if (!a || !b) return true;
  if (a === b) return true;
  if (local && isLocalNodeRef(a, local) && isLocalNodeRef(b, local)) return true;
  return false;
}

/** Project a new finalized artifact version back onto its explicitly linked, previously signed parent. */
export function withFinalizedAcceptanceTodos(
  overview: LedgerItem[],
  companion: MorningCompanion | null,
  receipts: Record<string, MorningDecisionReceipt>,
  localIdentity?: LocalNodeIdentity,
): AcceptanceLinkedLedgerItem[] {
  if (!companion || !Number.isFinite(Date.parse(companion.finalizedAt))) return overview;
  const history = Object.values(receipts);
  const projected: AcceptanceLinkedLedgerItem[] = [...overview];
  for (const card of companion.featuredDecisions) {
    const parentId = card.overviewDecisionId?.trim();
    const decisionId = card.decisionId;
    const version = card.locator.artifactVersion?.trim();
    const artifactPath = card.locator.artifactRelPath?.trim();
    if (card.category !== "accept_artifact" || !parentId || !version || !artifactPath ||
        !decisionId.trim() || !card.title.trim() || !card.locator.projectName.trim()) continue;
    // A sub-question signature cannot create a whole-parent Todo or replace its remaining clauses.
    if (card.subQuestionId || card.subQuestionClause ||
        companion.featuredDecisions.filter((d) => d.overviewDecisionId?.trim() === parentId).length !== 1 ||
        companion.featuredDecisions.filter((d) => d.decisionId === decisionId).length !== 1 ||
        overview.filter((item) => item.itemId === parentId).length > 1) continue;
    const prior = history.find((receipt) => {
      if ((receipt.status !== "artifact_accepted" && receipt.status !== "artifact_rejected") ||
          (receipt.overviewDecisionId !== parentId && receipt.decisionId !== parentId) ||
          receipt.subQuestionId || receipt.subQuestionClause ||
          receipt.projectName?.trim() !== card.locator.projectName.trim() ||
          receipt.artifactRelPath?.trim() !== artifactPath || !receipt.artifactVersion?.trim()) return false;
      // Content hashes may change between versions; project, node (same local identity), path and scope must still agree.
      const normalizedReceipt = sameNodeIdentity(card.locator.nodeId, receipt.sourceNodeId, localIdentity)
        ? { ...receipt, sourceNodeId: card.locator.nodeId, artifactSha256: undefined }
        : { ...receipt, artifactSha256: undefined };
      if (artifactIdentityConflicts(card, normalizedReceipt)) return false;
      const order = compareArtifactVersions(version, receipt.artifactVersion);
      return order === 1 || (order === null && version !== receipt.artifactVersion.trim());
    });
    const companionPath = `晨报/${companion.date}.companion.json`;
    const index = projected.findIndex(item => item.itemId === parentId);
    const existing = projected[index];
    if (!prior && (!existing || !isOverviewAcceptanceLedgerItem(existing))) continue;
    if (existing && existing.projectName !== card.locator.projectName) continue;
    if (existing?.projectId && card.locator.projectId && existing.projectId !== card.locator.projectId) continue;
    if (!sameNodeIdentity(existing?.nodeId, card.locator.nodeId, localIdentity)) continue;
    const knownArtifactPaths = existing?.deliveryEvidence.artifacts.map((path) => path.trim()).filter(Boolean) ?? [];
    if (knownArtifactPaths.length && !knownArtifactPaths.includes(artifactPath)) continue;
    const morningAcceptance = { decisionId, reportDate: companion.date, artifactVersion: version };
    if (existing && !prior) {
      projected[index] = { ...existing, morningAcceptance };
      continue;
    }
    const delivery: AcceptanceLinkedLedgerItem = {
      ...LedgerItem.parse({
        itemId: parentId,
        number: existing?.number ?? projected.length + 1,
        title: card.title,
        detail: card.summary,
        projectName: card.locator.projectName,
        category: "awaiting_user",
        decisionStatus: "discussing",
        deliveryStatus: "ai_claimed_done",
        overviewStatus: "awaiting_acceptance",
        originAuthor: "ai",
        authorEvidence: { verified: false, note: `${companionPath} · ${decisionId}` },
        sources: [...(existing?.sources ?? []), {
          threadId: companionPath,
          messageItemId: decisionId,
          role: "assistant",
          author: "ai",
          createdAt: companion.finalizedAt,
          quote: card.title,
          coverageStatus: "full",
        }],
        deliveryEvidence: { artifacts: [artifactPath], claimedSummary: card.summary, rejectionNotes: [] },
        createdAt: existing?.createdAt ?? companion.finalizedAt,
        updatedAt: companion.finalizedAt,
      }),
      morningAcceptance,
    };
    if (existing) projected[index] = delivery;
    else projected.push(delivery);
  }
  return projected;
}
