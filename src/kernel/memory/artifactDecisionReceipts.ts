import type * as P from "../../shared/protocol";
type ArtifactTarget = Pick<P.MorningCompanionDecision, "locator" | "subQuestionId">;
export type ArtifactBinding = Partial<Pick<P.MorningDecisionReceipt,
  "subQuestionId" | "projectName" | "sourceProjectId" | "sourceNodeId" | "artifactRelPath" | "artifactSha256" | "projectCardPath"
>> & { coveredSubQuestionIds?: readonly string[] };

function conflicts(a?: string | null, b?: string | null) {
  return Boolean(a?.trim() && b?.trim() && a.trim() !== b.trim());
}

// A new report can change the question ID and message without changing the delivered file.
export function artifactIdentityConflicts({ locator: loc, subQuestionId }: ArtifactTarget, receipt: ArtifactBinding): boolean {
  if (subQuestionId !== receipt.subQuestionId &&
      !(subQuestionId && receipt.coveredSubQuestionIds?.includes(subQuestionId))) return true;
  const a = loc.artifactSha256?.trim(), b = receipt.artifactSha256?.trim();
  return conflicts(loc.nodeId, receipt.sourceNodeId) || conflicts(loc.projectName, receipt.projectName) ||
    conflicts(loc.projectId, receipt.sourceProjectId) || conflicts(loc.projectCardPath, receipt.projectCardPath) ||
    conflicts(loc.artifactRelPath, receipt.artifactRelPath) ||
    Boolean(a && b && /^[a-f0-9]{64}$/i.test(a) && /^[a-f0-9]{64}$/i.test(b) && a.toLowerCase() !== b.toLowerCase());
}

export function sameArtifactDecisionIdentity(
  decision: P.MorningCompanionDecision,
  receipt: P.MorningDecisionReceipt,
): boolean {
  const loc = decision.locator;
  return decision.category === "accept_artifact" && !artifactIdentityConflicts(decision, receipt) &&
    !!loc.projectName.trim() && loc.projectName.trim() === receipt.projectName?.trim() &&
    !!loc.nodeId?.trim() && loc.nodeId.trim() === receipt.sourceNodeId?.trim() &&
    !!loc.artifactRelPath?.trim() && loc.artifactRelPath === receipt.artifactRelPath &&
    !!loc.artifactVersion?.trim() && loc.artifactVersion === receipt.artifactVersion;
}

function associatedWithArtifactDecision(decision: P.MorningCompanionDecision, receipt: P.MorningDecisionReceipt): boolean {
  return receipt.decisionId === decision.decisionId ||
    Boolean(decision.overviewDecisionId && (receipt.overviewDecisionId === decision.overviewDecisionId || receipt.decisionId === decision.overviewDecisionId)) ||
    Boolean(decision.locator.itemId && receipt.sourceItemId === decision.locator.itemId) ||
    Boolean(decision.subQuestionId && (
      receipt.subQuestionId === decision.subQuestionId || receipt.coveredSubQuestionIds?.includes(decision.subQuestionId)
    ));
}

export function hasConflictingArtifactDecisionReceipt(
  decision: P.MorningCompanionDecision,
  receipts?: Record<string, P.MorningDecisionReceipt>,
): boolean {
  const version = decision.locator.artifactVersion?.trim();
  if (decision.category !== "accept_artifact" || !version || !receipts) return false;
  return Object.values(receipts).some((receipt) =>
    (receipt.status === "artifact_accepted" || receipt.status === "artifact_rejected") &&
    receipt.artifactVersion?.trim() === version && associatedWithArtifactDecision(decision, receipt) &&
    artifactIdentityConflicts(decision, receipt),
  );
}

export function findArtifactDecisionReceipt(
  decision: P.MorningCompanionDecision,
  receipts: Record<string, P.MorningDecisionReceipt>,
): P.MorningDecisionReceipt | undefined {
  let latest: P.MorningDecisionReceipt | undefined;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const receipt of Object.values(receipts)) {
    if ((receipt.status !== "artifact_accepted" && receipt.status !== "artifact_rejected") || !sameArtifactDecisionIdentity(decision, receipt)) continue;
    const at = Date.parse(receipt.amendedAt ?? receipt.decidedAt);
    if (!latest || (Number.isFinite(at) && (!Number.isFinite(latestAt) || at >= latestAt))) { latest = receipt; latestAt = at; }
  }
  return latest;
}
