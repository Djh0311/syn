import { z } from "zod";
import { BotRecord, ThreadRecord } from "../../shared/protocol";
import { getNodeApiClient } from "./apiClient";

export const ExpertProposalViewSchema = z.object({
  proposalId: z.string(),
  parentBotId: z.string(),
  parentBotName: z.string(),
  projectId: z.string().nullable(),
  name: z.string(),
  role: z.string(),
  responsibilities: z.string(),
  rationale: z.string(),
  entryId: z.string(),
  modelId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  status: z.enum(["pending", "approved", "rejected"]),
  createdBotId: z.string().nullable().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable().optional(),
});
export type ExpertProposalView = z.infer<typeof ExpertProposalViewSchema>;

const ExpertOverviewResponseSchema = z.object({
  parentBot: BotRecord,
  experts: z.array(BotRecord),
  proposals: z.array(ExpertProposalViewSchema),
});
export type ExpertOverviewResponse = z.infer<typeof ExpertOverviewResponseSchema>;

const ApproveProposalResponseSchema = z.object({
  proposal: ExpertProposalViewSchema,
  bot: BotRecord,
});

const DelegateExpertResponseSchema = z.object({
  expert: BotRecord,
  thread: ThreadRecord,
  runId: z.string(),
  delegationId: z.string(),
  queued: z.boolean(),
});

export async function getBotExpertsOverview(
  nodeId: string,
  parentBotId: string,
  signal?: AbortSignal,
): Promise<ExpertOverviewResponse> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(parentBotId)}/experts`,
    ExpertOverviewResponseSchema,
    { signal },
  );
}

export async function approveExpertProposal(
  nodeId: string,
  parentBotId: string,
  proposalId: string,
): Promise<z.infer<typeof ApproveProposalResponseSchema>> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(parentBotId)}/experts/proposals/${encodeURIComponent(proposalId)}/approve`,
    ApproveProposalResponseSchema,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function rejectExpertProposal(
  nodeId: string,
  parentBotId: string,
  proposalId: string,
): Promise<ExpertProposalView> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(parentBotId)}/experts/proposals/${encodeURIComponent(proposalId)}/reject`,
    ExpertProposalViewSchema,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function delegateTaskToExpert(
  nodeId: string,
  parentBotId: string,
  expertBotId: string,
  task: string,
) {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(parentBotId)}/experts/delegate`,
    DelegateExpertResponseSchema,
    { method: "POST", body: JSON.stringify({ expertBotId, task }) },
  );
}
