import { AiIdeaGateDecisionSchema, CascadeCorrectionInputSchema } from "../contracts/evolution";
import { KbRecallStatusViewSchema, type KbArtifactCitationEvent, type KbProactiveRecallEvent } from "../contracts/kbRecall";
import { RecordProjectFactInputSchema, RecordProjectFactResultSchema, type RecordProjectFactInput } from "../contracts/projectFact";
import { z } from "zod";
import {
  EvolutionAlertDiscussRequestSchema,
  EvolutionAlertDiscussResponseSchema,
  EvolutionAlertInputSchema,
  EvolutionAlertRecordSchema,
  EvolutionAlertsResponseSchema,
  EvolutionBriefSchema,
  EvolutionBriefsResponseSchema,
  EvolutionDiscussRequestSchema,
  EvolutionDiscussResponseSchema,
  type EvolutionAlertDiscussRequest,
  type EvolutionAlertInput,
  type EvolutionDiscussRequest,
} from "../evolutionProtocol";
import * as M3 from "../protocol";
import { CreateNotificationRequest, NotificationRecord } from "../protocol";
import { resolveKbRequestOptions } from "../remoteClientHelpers";
import { RemoteKernelSessionClient } from "./sessions";

const memoryJobReceipt = z.object({ jobId: z.uuid(), status: z.literal("accepted"), summary: z.string() });
const pendingMemoryJob = M3.PendingMemoryJob.extend({ receipt: memoryJobReceipt.optional() });
const memoryJobResult = { jobId: z.uuid().optional() };

export class RemoteKernelKnowledgeClient extends RemoteKernelSessionClient {
  listNotifications(signal?: AbortSignal) {
    return this.request("/api/notifications", z.array(NotificationRecord), {
      signal,
    });
  }

  createNotification(body: CreateNotificationRequest, signal?: AbortSignal) {
    return this.request("/api/notifications", NotificationRecord, {
      method: "POST", body: JSON.stringify(CreateNotificationRequest.parse(body)), signal,
    });
  }

  resolveNotification(notificationId: string, signal?: AbortSignal) {
    return this.request(`/api/notifications/${encodeURIComponent(notificationId)}/resolve`, NotificationRecord, {
      method: "POST", signal,
    });
  }

  getAlerts(signal?: AbortSignal) {
    return this.request("/api/alerts", M3.UnifiedAlertsResponse, { signal });
  }

  getInbox(signal?: AbortSignal) {
    return this.request("/api/inbox", M3.InboxResponse, { signal });
  }

  ackAlert(alertId: string, signal?: AbortSignal) {
    return this.request(`/api/alerts/${encodeURIComponent(alertId)}/ack`, M3.UnifiedAlertMutationResponse, {
      method: "POST",
      body: JSON.stringify({}),
      signal,
    });
  }

  snoozeAlert(alertId: string, body: M3.SnoozeAlertRequest, signal?: AbortSignal) {
    return this.request(`/api/alerts/${encodeURIComponent(alertId)}/snooze`, M3.UnifiedAlertMutationResponse, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }

  listEvolutionBriefs(signal?: AbortSignal) {
    return this.request("/api/evolution/briefs", EvolutionBriefsResponseSchema, { signal });
  }

  discussEvolutionBrief(briefId: string, body: EvolutionDiscussRequest = {}, signal?: AbortSignal) {
    return this.request(
      `/api/evolution/briefs/${encodeURIComponent(briefId)}/discuss`,
      EvolutionDiscussResponseSchema,
      {
        method: "POST",
        body: JSON.stringify(EvolutionDiscussRequestSchema.parse(body)),
        signal,
      },
    );
  }

  archiveEvolutionBrief(briefId: string, signal?: AbortSignal) {
    return this.request(
      `/api/evolution/briefs/${encodeURIComponent(briefId)}/archive`,
      EvolutionBriefSchema,
      { method: "POST", body: "{}", signal },
    );
  }

  discussEvolutionAlert(body: EvolutionAlertDiscussRequest, signal?: AbortSignal) {
    return this.request(
      "/api/evolution/alerts/discuss",
      EvolutionAlertDiscussResponseSchema,
      {
        method: "POST",
        body: JSON.stringify(EvolutionAlertDiscussRequestSchema.parse(body)),
        signal,
      },
    );
  }

  listEvolutionAlerts(signal?: AbortSignal) {
    return this.request("/api/evolution/alerts", EvolutionAlertsResponseSchema, { signal });
  }

  evaluateEvolutionAlert(
    body: Partial<EvolutionAlertInput> & Pick<EvolutionAlertInput, "category" | "entityId" | "title" | "summary">,
    signal?: AbortSignal,
  ) {
    return this.request(
      "/api/evolution/alerts/evaluate",
      z.object({
        emitted: z.boolean(),
        suppressed: z.boolean(),
        reason: z.enum(["emitted", "suppressed_same_day_duplicate", "suppressed_same_day_cost_redline"]),
        record: EvolutionAlertRecordSchema,
        feishuDispatched: z.boolean(),
        feishuSummary: z.string().optional(),
      }),
      {
        method: "POST",
        body: JSON.stringify(EvolutionAlertInputSchema.parse(body)),
        signal,
      },
    );
  }

  recordFrictionMark(
    body: {
      view?: string;
      trigger?: "hotkey" | "button";
      note?: string | null;
      testId?: string | null;
      componentPath?: string[];
      ts_iso?: string;
    },
    signal?: AbortSignal,
  ) {
    return this.request(
      "/api/friction/marks",
      z.object({
        ok: z.literal(true),
        ts_iso: z.string(),
        view: z.string(),
        note: z.string().nullable(),
        analyzed: z
          .object({
            emitted: z.boolean(),
            throttled: z.boolean(),
            reason: z.enum(["emitted", "cadence_limit_3d", "insufficient_evidence"]),
            nextAllowedAt: z.string().nullable(),
            suggestion: z
              .object({
                suggestionId: z.string(),
                createdAt: z.string(),
                title: z.string(),
                summary: z.string(),
              })
              .nullable(),
          })
          .optional(),
      }),
      { method: "POST", body: JSON.stringify(body), signal },
    );
  }

  listFrictionSuggestions(signal?: AbortSignal) {
    return this.request(
      "/api/friction/suggestions",
      z.object({
        suggestions: z.array(
          z.object({
            suggestionId: z.string(),
            createdAt: z.string(),
            title: z.string(),
            summary: z.string(),
            evidence: z.object({
              view: z.string(),
              target: z.string(),
              totalEvents: z.number().int(),
              markCount: z.number().int(),
              passiveCount: z.number().int(),
              firstSeenAt: z.string(),
              lastSeenAt: z.string(),
              sampleNotes: z.array(z.string()),
              eventKinds: z.array(z.string()),
            }),
          }),
        ),
        lastSuggestedAt: z.string().nullable(),
        nextAllowedAt: z.string().nullable(),
        cadenceDays: z.number().int(),
        maxPerWindow: z.literal(1),
      }),
      { signal },
    );
  }

  analyzeFriction(signal?: AbortSignal) {
    return this.request(
      "/api/friction/analyze",
      z.object({
        emitted: z.boolean(),
        throttled: z.boolean(),
        reason: z.enum(["emitted", "cadence_limit_3d", "insufficient_evidence"]),
        nextAllowedAt: z.string().nullable(),
        suggestion: z
          .object({
            suggestionId: z.string(),
            createdAt: z.string(),
            title: z.string(),
            summary: z.string(),
            evidence: z.object({
              view: z.string(),
              target: z.string(),
              totalEvents: z.number().int(),
              markCount: z.number().int(),
              passiveCount: z.number().int(),
              firstSeenAt: z.string(),
              lastSeenAt: z.string(),
              sampleNotes: z.array(z.string()),
              eventKinds: z.array(z.string()),
            }),
          })
          .nullable(),
      }),
      { method: "POST", body: "{}", signal },
    );
  }

  getMemoryState(signal?: AbortSignal) {
    return this.request(`/api/memory/state`, M3.MemoryState, { signal });
  }

  getThreadContextState(threadId: string, signal?: AbortSignal) {
    return this.request(`/api/memory/threads/${encodeURIComponent(threadId)}/context`, M3.ThreadContextState, { signal });
  }

  setThreadContextEnabled(
    threadId: string,
    bodyOrEnabled: boolean | z.infer<typeof M3.UpdateThreadContextRequest>,
    signal?: AbortSignal,
  ) {
    const body = typeof bodyOrEnabled === "boolean" ? { enabled: bodyOrEnabled } : bodyOrEnabled;
    return this.request(`/api/memory/threads/${encodeURIComponent(threadId)}/context`, M3.ThreadContextState, {
      signal,
      method: "PATCH",
      body: JSON.stringify(M3.UpdateThreadContextRequest.parse(body)),
    });
  }

  getHistoryDetail(changeId: string, signal?: AbortSignal) {
    return this.request(`/api/memory/history/${encodeURIComponent(changeId)}`, M3.MemoryChangeDetail, { signal });
  }

  revertChange(changeId: string, signal?: AbortSignal) {
    return this.request(`/api/memory/history/${encodeURIComponent(changeId)}/revert`, M3.MemoryChange.extend({ written: z.boolean().optional() }), { signal, method: "POST" });
  }

  distillThread(threadId: string, signal?: AbortSignal) {
    return this.request(`/api/memory/distill/thread/${encodeURIComponent(threadId)}`, z.union([M3.DistillResult.extend({ ...memoryJobResult, deduplicated: z.boolean().optional() }), pendingMemoryJob]), { signal, method: "POST" });
  }

  listShelves(signal?: AbortSignal) {
    return this.request(`/api/kb/shelves`, z.array(M3.KbShelf), { signal });
  }

  searchKb(
    query: string,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; fresh?: boolean },
    options?: { fresh?: boolean },
  ) {
    const { signal, freshSuffix } = resolveKbRequestOptions(signalOrOptions, options);
    return this.request(`/api/kb/search?q=${encodeURIComponent(query)}${freshSuffix}`, z.array(M3.KbSearchHit), { signal });
  }

  getKbRecallStatus(signal?: AbortSignal) {
    return this.request("/api/kb/recall/status", KbRecallStatusViewSchema, { signal });
  }

  recordKbProactiveRecall(body: Omit<KbProactiveRecallEvent, "at">, signal?: AbortSignal) {
    return this.request("/api/kb/recall/proactive", KbRecallStatusViewSchema, {
      method: "POST", body: JSON.stringify(body), signal,
    });
  }

  recordKbArtifactCitation(body: Omit<KbArtifactCitationEvent, "at">, signal?: AbortSignal) {
    return this.request("/api/kb/recall/cite", KbRecallStatusViewSchema, {
      method: "POST", body: JSON.stringify(body), signal,
    });
  }

  evolutionOwnerCorrection(body: Record<string, unknown>, signal?: AbortSignal) {
    return this.request("/api/evolution/recheck", z.object({
      affectedEvolutionIds: z.array(z.string()), affectedFactIds: z.array(z.string()),
      sourceRef: z.string(), reason: z.string(), restoredNotificationIds: z.array(z.string()),
      notificationIdsToRestore: z.array(z.string()), recheckLines: z.array(z.string()),
    }), { method: "POST", body: JSON.stringify(CascadeCorrectionInputSchema.parse(body)), signal });
  }
  proposeAiIdea(body: Record<string, unknown>, signal?: AbortSignal) {
    return this.request("/api/evolution/ideas/propose", AiIdeaGateDecisionSchema.extend({ written: z.boolean() }), {
      method: "POST", body: JSON.stringify(body), signal,
    });
  }

  readDoc(
    path: string,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; fresh?: boolean },
    options?: { fresh?: boolean },
  ) {
    const { signal, freshSuffix } = resolveKbRequestOptions(signalOrOptions, options);
    return this.request(`/api/kb/doc?path=${encodeURIComponent(path)}${freshSuffix}`, M3.KbDoc.extend({
      untrustedReference: M3.KbSearchHit.shape.untrustedReference, recallTier: M3.KbSearchHit.shape.recallTier,
    }), { signal });
  }

  getWorkflows(signal?: AbortSignal) {
    return this.request("/api/workflows", M3.WorkflowsPayload, { signal });
  }
  createWorkflow(input: M3.CreateWorkflowRequest) {
    return this.request("/api/workflows", M3.WorkflowsPayload, { method: "POST", body: JSON.stringify(M3.CreateWorkflowRequest.parse(input)) });
  }
  updateWorkflow(id: string, patch: M3.UpdateWorkflowRequest) {
    return this.request(`/api/workflows/${encodeURIComponent(id)}`, M3.WorkflowsPayload, { method: "PATCH", body: JSON.stringify(M3.UpdateWorkflowRequest.parse(patch)) });
  }
  deleteWorkflow(id: string) {
    return this.request(`/api/workflows/${encodeURIComponent(id)}`, M3.WorkflowsPayload, { method: "DELETE" });
  }
  listSkills(signal?: AbortSignal): Promise<M3.SkillsListPayload> {
    return this.request("/api/skills", M3.SkillsListPayload, { signal });
  }
  getSkillDetail(id: string, signal?: AbortSignal): Promise<M3.SkillDetail> {
    return this.request(`/api/skills/${encodeURIComponent(id)}`, M3.SkillDetail, { signal });
  }
  getRenewals(signal?: AbortSignal) {
    return this.request("/api/renewals", M3.RenewalsPayload, { signal });
  }
  seedRenewals() {
    return this.request("/api/renewals/seed", M3.RenewalsPayload, { method: "POST" });
  }
  createRenewal(input: M3.CreateRenewalRequest) {
    return this.request("/api/renewals", M3.RenewalsPayload, { method: "POST", body: JSON.stringify(M3.CreateRenewalRequest.parse(input)) });
  }
  updateRenewal(id: string, patch: M3.UpdateRenewalRequest) {
    return this.request(`/api/renewals/${encodeURIComponent(id)}`, M3.RenewalsPayload, { method: "PATCH", body: JSON.stringify(M3.UpdateRenewalRequest.parse(patch)) });
  }
  deleteRenewal(id: string) {
    return this.request(`/api/renewals/${encodeURIComponent(id)}`, M3.RenewalsPayload, { method: "DELETE" });
  }
  markRenewalRenewed(id: string, input: M3.MarkRenewedRequest = {}) {
    return this.request(`/api/renewals/${encodeURIComponent(id)}/mark-renewed`, M3.RenewalsPayload, { method: "POST", body: JSON.stringify(M3.MarkRenewedRequest.parse(input)) });
  }
  reconcileGatewayRenewals(
    body: M3.ReconcileGatewayRenewalsRequest = {},
    signal?: AbortSignal,
  ): Promise<M3.ReconcileGatewayRenewalsResponse> {
    return this.request("/api/renewals/reconcile-gateway", M3.ReconcileGatewayRenewalsResponse, {
      signal,
      method: "POST",
      body: JSON.stringify(M3.ReconcileGatewayRenewalsRequest.parse(body)),
    });
  }
  recordProjectFact(input: RecordProjectFactInput, signal?: AbortSignal) {
    return this.request("/api/memory/project-facts", RecordProjectFactResultSchema, {
      method: "POST", body: JSON.stringify(RecordProjectFactInputSchema.parse(input)), signal,
    });
  }
  getMorningReport(query: z.infer<typeof M3.MorningQuery> = {}, signal?: AbortSignal) {
    const { date } = M3.MorningQuery.parse(query);
    return this.request("/api/overview/morning-report" + (date ? "?date=" + date : ""), M3.MorningReport, { signal });
  }
  listDistillMaterials(query: z.infer<typeof M3.MaterialQuery> = {}, signal?: AbortSignal) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(M3.MaterialQuery.parse(query))) if (v !== undefined) params.set(k, String(v));
    return this.request("/api/memory/distill/materials?" + params, M3.DistillMaterialSummary.array(), { signal });
  }
  getDistillDigest(
    params?: { date?: string; since?: string },
    signal?: AbortSignal,
  ): Promise<M3.DistillDigestResponse> {
    const qs = new URLSearchParams();
    if (params?.date !== undefined) qs.set("date", params.date);
    if (params?.since !== undefined) qs.set("since", params.since);
    const suffix = qs.toString();
    return this.request(`/api/memory/distill/digest${suffix ? `?${suffix}` : ""}`, M3.DistillDigestResponse, { signal });
  }
  resolveDistillItem(
    itemId: string,
    body: z.input<typeof M3.ResolveDistillItemRequest>,
    signal?: AbortSignal,
  ): Promise<M3.ResolveDistillItemResponse> {
    return this.request(`/api/memory/distill/items/${encodeURIComponent(itemId)}/resolve`, M3.ResolveDistillItemResponse, {
      signal,
      method: "POST",
      body: JSON.stringify(M3.ResolveDistillItemRequest.parse(body)),
    });
  }
  undoMorningChange(input: z.infer<typeof M3.MorningUndoRequest>, signal?: AbortSignal) {
    return this.request("/api/overview/morning-report/undo", M3.MorningUndoResult, { method: "POST", body: JSON.stringify(M3.MorningUndoRequest.parse(input)), signal });
  }
  decideMorningItem(input: z.infer<typeof M3.MorningDecideRequest>, signal?: AbortSignal) {
    return this.request("/api/overview/morning-report/decide", M3.MorningDecideResult, { method: "POST", body: JSON.stringify(M3.MorningDecideRequest.parse(input)), signal });
  }
  getOverview(signal?: AbortSignal) {
    return this.request(`/api/overview`, M3.OverviewPayload, { signal });
  }

  getCrossProjectOverview(
    query: Partial<M3.CrossProjectOverviewQuery> = {},
    signal?: AbortSignal,
  ): Promise<M3.CrossProjectOverviewResponse> {
    const parsed = M3.CrossProjectOverviewQuery.parse(query);
    const params = new URLSearchParams();
    if (parsed.questions?.length) params.set("questions", parsed.questions.join(","));
    params.set("depth", parsed.depth);
    if (parsed.projectId !== undefined) params.set("projectId", parsed.projectId);
    if (parsed.machineId !== undefined) params.set("machineId", parsed.machineId);
    params.set("includeArchived", String(parsed.includeArchived));
    params.set("includeRemoteNodes", String(parsed.includeRemoteNodes));
    const qs = params.toString();
    return this.request(
      `/api/overview/cross-project${qs ? `?${qs}` : ""}`,
      M3.CrossProjectOverviewResponse,
      { signal },
    );
  }

  refreshOverviewAsync(signal?: AbortSignal) {
    return this.request("/api/overview/refresh?async=true", M3.RefreshOverviewStatus, { signal, method: "POST" });
  }
  refreshOverview(signal?: AbortSignal) {
    return this.request(`/api/overview/refresh`, z.union([M3.OverviewPayload.extend(memoryJobResult), pendingMemoryJob]), { signal, method: "POST" });
  }
}
