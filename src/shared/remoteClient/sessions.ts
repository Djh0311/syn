import { z } from "zod";
import {
  HarnessTaskPacketDetailSchema,
  HarnessTaskPacketSummarySchema,
  ProjectHarnessPlanResolutionSchema,
  PromoteProjectIdeaRequestSchema,
  PromoteProjectIdeaResponseSchema,
  type PromoteProjectIdeaRequest,
} from "../contracts/projectHarnessPlan";
import {
  ApplyHarnessTemplateRequestSchema,
  ApplyHarnessTemplateResponseSchema,
  BindHarnessTemplateRequestSchema,
  BindHarnessTemplateResponseSchema,
  CloneHarnessTemplateRequestSchema,
  HarnessTemplateDiffPreviewSchema,
  HarnessTemplateSchema,
  InspectHarnessDirRequestSchema,
  InspectHarnessDirResponseSchema,
  PreviewHarnessTemplateDiffRequestSchema,
  ProjectHarnessTemplateAlignmentSchema,
  ProjectHarnessVerifyStateSchema,
  ProjectVerifyCommandSchema,
  ProjectVerifyLogResponseSchema,
  RunProjectVerifyRequestSchema,
  RunProjectVerifyResponseSchema,
  UpsertProjectVerifyCommandRequestSchema,
  type ApplyHarnessTemplateRequest,
  type BindHarnessTemplateRequest,
  type CloneHarnessTemplateRequest,
  type InspectHarnessDirRequest,
  type PreviewHarnessTemplateDiffRequest,
  type RunProjectVerifyRequest,
  type UpsertProjectVerifyCommandInput,
} from "../contracts/projectHarnessVerify";
import {
  ProjectFileMutateRequest,
  ProjectFileMutateResponse,
  ProjectFileSearchResponse,
  ProjectGitStatusResponse,
} from "../contracts/projectFiles";
import { AnswerQuestionRequestSchema, AnswerQuestionResponseSchema, type AnswerQuestionRequest } from "../contracts/questionCard";
import { SwitchThreadAccountRequest, SwitchThreadAccountResponse } from "../contracts/threadAccountSwitch";
import { FileDiffResponseSchema } from "../fileDiff";
import { ExtendedFilePreviewResponse, ResolveFilesRequest, ResolveFilesResponse, type FileAccessScope } from "../fileLinkProtocol";
import * as M3 from "../protocol";
import {
  BotRecipeResponse,
  BotRecord,
  CreateBotRequest,
  type CreateProjectRequest,
  CreateScheduleRequest,
  CreateTerminalRequest,
  type CreateThreadRequest,
  CreateToolRequest,
  DiscoveredToolCandidate,
  InvokeCommandRequest,
  ModuleCommandDescriptor,
  OpenFilePreviewRequest,
  ProjectFilesResponse,
  ProjectRecord,
  QueueMessageRequest,
  RunToolRequest,
  type ResolveApprovalRequest,
  type RetryLoadRequest,
  ScheduleRecord,
  SendBotMessageRequest,
  SendBotMessageResponse,
  type SendMessageRequest,
  SendMessageResponse,
  TerminalDescriptor,
  TerminalInputRequest,
  TerminalOutputResponse,
  TerminalResizeRequest,
  ThreadDetail,
  ThreadRecord,
  ToolLogsResponse,
  ToolRecord,
  UpdateBotRequest,
  UpdateScheduleRequest,
  type UpdateThreadRequest,
  UpdateToolRequest,
  UploadAttachmentRequest,
  UploadAttachmentResponse,
  WaitThreadRequest,
  WaitThreadResponse,
} from "../protocol";
import { RemoteKernelGatewayOpsClient } from "./gatewayOps";
import { commandResponse, okResponse } from "./transport";

const queuedMessageResponse = SendMessageResponse.extend({ queued: z.boolean() });
const sharedToolFactSyncReceiptWithPending = M3.SharedToolFactSyncReceipt.extend({
  status: z.string().optional(),
  pendingRemoval: z.boolean().optional(),
  localOnly: z.boolean().optional(),
  reconciledCount: z.number().int().nonnegative().optional(),
});
const toolRecordWithPendingSync = ToolRecord.extend({
  sharedFactSync: sharedToolFactSyncReceiptWithPending.optional(),
});

export class RemoteKernelSessionClient extends RemoteKernelGatewayOpsClient {
  createProject(body: CreateProjectRequest, signal?: AbortSignal) {
    return this.request("/api/projects", ProjectRecord, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }

  updateProject(projectId: string, body: z.infer<typeof M3.UpdateProjectRequest>, signal?: AbortSignal) {
    return this.request("/api/projects/" + encodeURIComponent(projectId), ProjectRecord, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal,
    });
  }
  steerMessage(threadId: string, body: SendMessageRequest, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/steer`, SendMessageResponse, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }
  getProjectGitInfo(projectId: string) {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/git-info`, M3.ProjectGitInfo);
  }
  getPureLaborWorkspaceStatus(threadId: string, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/labor-review`, z.object({ pending: z.boolean() }), { signal });
  }
  reviewPureLaborWorkspace(threadId: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/labor-review`, z.object({ id: z.string(), patch: z.string(), blockedReason: z.string().optional() }).nullable(), { method: "POST" });
  }
  finishPureLaborReview(threadId: string, action: "apply" | "discard", id: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/labor-review/${action}`, okResponse, {
      method: "POST", body: JSON.stringify({ id }),
    });
  }
  getThreadWorktree(threadId: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/worktree`, M3.WorktreeStatus);
  }
  mergeThreadWorktree(threadId: string, removeAfterMerge = true) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/worktree/merge`,
      M3.WorktreeMergeResult,
      { method: "POST", body: JSON.stringify({ removeAfterMerge }) },
    );
  }
  cleanupThreadWorktree(threadId: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/worktree/cleanup`, M3.WorktreeMergeResult, { method: "POST" });
  }
  abortThreadWorktreeMerge(threadId: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/worktree/merge/abort`, okResponse, { method: "POST" });
  }
  discardThreadWorktree(threadId: string, gavelTicketId?: string) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/worktree/discard`,
      okResponse,
      { method: "POST", headers: gavelTicketId ? { "X-Gavel-Ticket": gavelTicketId } : undefined },
    );
  }
  forkThread(threadId: string, signal?: AbortSignal, idempotencyKey?: string, options?: { untilItemId?: string }) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/fork`, M3.ConversationThreadRecord, {
      body: JSON.stringify(options ?? {}),
      headers: idempotencyKey ? { "X-Idempotency-Key": idempotencyKey } : undefined,
      method: "POST",
      signal,
    });
  }
  compactThread(threadId: string, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/compact`, M3.CompactResult, {
      method: "POST",
      signal,
    });
  }
  handoffThread(threadId: string, body: z.infer<typeof M3.HandoffRequest> = {}, signal?: AbortSignal, idempotencyKey?: string) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/handoff`, M3.ConversationThreadRecord, {
      headers: idempotencyKey ? { "X-Idempotency-Key": idempotencyKey } : undefined,
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }
  getHandoffPreview(threadId: string, untilItemId?: string, signal?: AbortSignal) {
    const qs = untilItemId ? `?${new URLSearchParams({ untilItemId }).toString()}` : "";
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/handoff-preview${qs}`,
      M3.HandoffPreviewResponse,
      { signal },
    );
  }
  uploadAttachment(projectId: string, req: UploadAttachmentRequest, threadId?: string) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/attachments`,
      UploadAttachmentResponse,
      { method: "POST", body: JSON.stringify({ ...req, ...(threadId ? { threadId } : {}) }) },
    );
  }
  deleteProject(projectId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}`,
      z.object({ ok: z.boolean() }),
      { method: "DELETE", signal },
    );
  }

  createThread(body: CreateThreadRequest, signal?: AbortSignal) {
    return this.request("/api/threads", M3.ConversationThreadRecord, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }

  setSessionMcp(threadId: string, body: z.infer<typeof M3.SessionMcpRequest>) { return this.request(`/api/threads/${encodeURIComponent(threadId)}/mcp`, M3.ConversationThreadRecord, { method: "PATCH", body: JSON.stringify(M3.SessionMcpRequest.parse(body)) }); }
  setThreadConfigOption(threadId: string, body: M3.SetThreadConfigOptionRequest, signal?: AbortSignal) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/config-options`,
      M3.SetThreadConfigOptionResponse,
      { method: "POST", body: JSON.stringify(M3.SetThreadConfigOptionRequest.parse(body)), signal },
    );
  }
  getQueuedMessages(threadId: string) { return this.request(`/api/threads/${encodeURIComponent(threadId)}/queue`, M3.QueuedMessage.array()); }
  async mutateQueue(threadId: string, mutation: M3.QueueMutation) { return (await this.request(`/api/threads/${encodeURIComponent(threadId)}/queue`, z.object({ queuedMessages: M3.QueuedMessage.array() }), { method: "PATCH", body: JSON.stringify(M3.QueueMutation.parse(mutation)) })).queuedMessages; }
  getThreadDetail(
    threadId: string,
    signal?: AbortSignal,
    page?: {
      tail?: number;
      beforeItemId?: string;
      anchorItemId?: string;
      itemId?: string;
      around?: number;
      userOnly?: boolean;
      maxChars?: number;
    },
  ) {
    const params = new URLSearchParams();
    if (page) {
      if (page.tail !== undefined) params.set("tail", String(page.tail));
      if (page.beforeItemId) params.set("beforeItemId", page.beforeItemId);
      if (page.anchorItemId) params.set("anchorItemId", page.anchorItemId);
      if (page.itemId) params.set("itemId", page.itemId);
      if (page.around !== undefined) params.set("around", String(page.around));
      if (page.userOnly) params.set("userOnly", "1");
      if (page.maxChars !== undefined) params.set("maxChars", String(page.maxChars));
    }
    const qs = params.toString();
    return this.request(`/api/threads/${encodeURIComponent(threadId)}${qs ? "?" + qs : ""}`, ThreadDetail, { signal });
  }

  updateThread(threadId: string, body: UpdateThreadRequest, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}`, M3.ConversationThreadRecord, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal,
    });
  }

  deleteThread(threadId: string, signal?: AbortSignal) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}`,
      z.object({ ok: z.literal(true), promotedChildIds: z.array(z.string()).optional() }),
      { method: "DELETE", signal },
    );
  }

  sendMessage(threadId: string, body: SendMessageRequest, signal?: AbortSignal) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/messages`,
      SendMessageResponse,
      { method: "POST", body: JSON.stringify(body), signal },
    );
  }

  retryLoad(threadId: string, body: RetryLoadRequest, signal?: AbortSignal) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/retry-load`,
      ThreadRecord,
      { method: "POST", body: JSON.stringify(body), signal },
    );
  }

  cancelThread(
    threadId: string,
    signalOrOpts?: AbortSignal | { clearQueue?: boolean; signal?: AbortSignal },
    signal?: AbortSignal,
  ) {
    const isSignal =
      signalOrOpts instanceof AbortSignal ||
      (typeof signalOrOpts === "object" && signalOrOpts !== null && "aborted" in signalOrOpts);
    const resolvedSignal = isSignal ? (signalOrOpts as AbortSignal) : (signal ?? signalOrOpts?.signal);
    const clearQueue = isSignal ? undefined : signalOrOpts?.clearQueue;
    const body =
      clearQueue !== undefined
        ? JSON.stringify(M3.CancelThreadRequest.parse({ clearQueue }))
        : undefined;
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/cancel`,
      ThreadRecord,
      {
        method: "POST",
        ...(body !== undefined ? { body } : {}),
        signal: resolvedSignal,
      },
    );
  }

  resolveApproval(
    threadId: string,
    approvalId: string,
    body: ResolveApprovalRequest,
    signal?: AbortSignal,
    opts?: { desktopUiAuthorized?: boolean },
  ) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/approvals/${encodeURIComponent(approvalId)}`,
      z.object({ ok: z.boolean(), thread: ThreadRecord }),
      {
        method: "POST",
        body: JSON.stringify(body),
        ...(opts?.desktopUiAuthorized ? { headers: { "x-syn-desktop-ui": "1" } } : {}),
        signal,
      },
    );
  }

  answerQuestion(threadId: string, body: AnswerQuestionRequest, signal?: AbortSignal) {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/answer-question`,
      AnswerQuestionResponseSchema,
      { method: "POST", body: JSON.stringify(AnswerQuestionRequestSchema.parse(body)), signal },
    );
  }

  listProjectFiles(projectId: string, dir = "", signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({ ...(dir ? { dir } : {}), ...(threadId ? { threadId } : {}) }).toString();
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/files/list${qs ? "?" + qs : ""}`,
      ProjectFilesResponse,
      { signal },
    );
  }

  searchProjectFiles(projectId: string, query: string, limit?: number, signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({
      q: query,
      ...(limit !== undefined ? { limit: String(limit) } : {}),
      ...(threadId ? { threadId } : {}),
    }).toString();
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/files/search?${qs}`, ProjectFileSearchResponse, { signal });
  }

  getProjectGitStatus(projectId: string, signal?: AbortSignal, threadId?: string) {
    const qs = threadId ? `?${new URLSearchParams({ threadId }).toString()}` : "";
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/git-status${qs}`, ProjectGitStatusResponse, { signal });
  }

  switchThreadAccount(threadId: string, body: SwitchThreadAccountRequest, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/switch-account`, SwitchThreadAccountResponse, {
      method: "POST",
      body: JSON.stringify(SwitchThreadAccountRequest.parse(body)),
      signal,
    });
  }

  getFilePreview(projectId: string, relPath: string, signal?: AbortSignal, threadId?: string) {
    return this.getFilePreviewWithMedia(projectId, relPath, signal, threadId);
  }

  getFileDiff(projectId: string, relPath: string, signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({ path: relPath, ...(threadId ? { threadId } : {}) }).toString();
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/files/diff?${qs}`,
      FileDiffResponseSchema,
      { signal },
    );
  }

  async getFileChunk(projectId: string, relPath: string, version: string, offset: number, signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({ path: relPath, offset: String(offset), version, ...(threadId ? { threadId } : {}) });
    let sha256 = "", transferCap = "";
    const { data } = await this.requestBinary(
      `/api/projects/${encodeURIComponent(projectId)}/files/raw?${qs}`,
      signal, (headers) => { sha256 = headers.get("x-syn-sha256") ?? ""; transferCap = headers.get("x-syn-transfer-cap") ?? ""; },
    );
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("来源机器未提供文件校验值，请重新打开");
    return { data, sha256, transferCap };
  }

  getFileRaw(projectId: string, relPath: string, signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({ path: relPath, ...(threadId ? { threadId } : {}) }).toString();
    return this.requestBinary(
      `/api/projects/${encodeURIComponent(projectId)}/files/raw?${qs}`,
      signal,
    );
  }

  activeThreadsForProject(projectId: string, signal?: AbortSignal) {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/active-threads`, z.array(ThreadRecord), {
      signal,
    });
  }

  getProjectActiveThreads(projectId: string, signal?: AbortSignal) {
    return this.activeThreadsForProject(projectId, signal);
  }

  getProjectHarnessPlan(projectId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-plan`,
      ProjectHarnessPlanResolutionSchema,
      { signal },
    );
  }

  listProjectHarnessPackets(projectId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-plan?listPackets=1`,
      z.array(HarnessTaskPacketSummarySchema),
      { signal },
    );
  }

  readProjectHarnessPacket(projectId: string, relPath: string, signal?: AbortSignal) {
    const qs = new URLSearchParams({ packet: relPath }).toString();
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-plan?${qs}`,
      HarnessTaskPacketDetailSchema,
      { signal },
    );
  }

  promoteProjectIdea(projectId: string, body: PromoteProjectIdeaRequest, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-plan/promote-idea`,
      PromoteProjectIdeaResponseSchema,
      { method: "POST", body: JSON.stringify(PromoteProjectIdeaRequestSchema.parse(body)), signal },
    );
  }

  alignProjectHarnessDocs(projectId: string, body: { threadId: string }, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-align-docs`,
      SendMessageResponse,
      {
        method: "POST",
        body: JSON.stringify(z.object({ threadId: z.string().trim().min(1) }).parse(body)),
        signal,
      },
    );
  }

  getProjectHarnessVerify(projectId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify`,
      ProjectHarnessVerifyStateSchema,
      { signal },
    );
  }

  createProjectVerifyCommand(projectId: string, body: UpsertProjectVerifyCommandInput, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify/commands`,
      z.object({ command: ProjectVerifyCommandSchema, state: ProjectHarnessVerifyStateSchema }),
      { method: "POST", body: JSON.stringify(UpsertProjectVerifyCommandRequestSchema.parse(body)), signal },
    );
  }

  updateProjectVerifyCommand(
    projectId: string,
    commandId: string,
    body: UpsertProjectVerifyCommandInput,
    signal?: AbortSignal,
  ) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify/commands/${encodeURIComponent(commandId)}`,
      z.object({ command: ProjectVerifyCommandSchema, state: ProjectHarnessVerifyStateSchema }),
      { method: "PATCH", body: JSON.stringify(UpsertProjectVerifyCommandRequestSchema.parse(body)), signal },
    );
  }

  deleteProjectVerifyCommand(projectId: string, commandId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify/commands/${encodeURIComponent(commandId)}`,
      z.object({ ok: z.literal(true), state: ProjectHarnessVerifyStateSchema }),
      { method: "DELETE", signal },
    );
  }

  runProjectVerifyCommand(
    projectId: string,
    body: RunProjectVerifyRequest,
    signal?: AbortSignal,
    gavelTicketId?: string,
  ) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify/run`,
      RunProjectVerifyResponseSchema,
      {
        method: "POST",
        body: JSON.stringify(RunProjectVerifyRequestSchema.parse(body)),
        headers: gavelTicketId ? { "X-Gavel-Ticket": gavelTicketId } : undefined,
        signal,
      },
    );
  }

  getProjectVerifyLog(projectId: string, runId: string, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-verify/logs/${encodeURIComponent(runId)}`,
      ProjectVerifyLogResponseSchema,
      { signal },
    );
  }

  listHarnessTemplates(signal?: AbortSignal) {
    return this.request("/api/harness/templates", z.array(HarnessTemplateSchema), { signal });
  }

  cloneHarnessTemplate(body: CloneHarnessTemplateRequest, signal?: AbortSignal) {
    return this.request("/api/harness/templates/clone", HarnessTemplateSchema, {
      method: "POST",
      body: JSON.stringify(CloneHarnessTemplateRequestSchema.parse(body)),
      signal,
    });
  }

  listHarnessProjectAlignments(signal?: AbortSignal) {
    return this.request("/api/harness/projects", z.array(ProjectHarnessTemplateAlignmentSchema), { signal });
  }

  previewProjectHarnessTemplate(projectId: string, body: PreviewHarnessTemplateDiffRequest, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-template/preview`,
      HarnessTemplateDiffPreviewSchema,
      {
        method: "POST",
        body: JSON.stringify(PreviewHarnessTemplateDiffRequestSchema.parse({ ...body, projectId })),
        signal,
      },
    );
  }

  applyProjectHarnessTemplate(projectId: string, body: ApplyHarnessTemplateRequest, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-template/apply`,
      ApplyHarnessTemplateResponseSchema,
      { method: "POST", body: JSON.stringify(ApplyHarnessTemplateRequestSchema.parse(body)), signal },
    );
  }

  inspectHarnessDir(body: InspectHarnessDirRequest, signal?: AbortSignal) {
    return this.request("/api/harness/inspect-dir", InspectHarnessDirResponseSchema, {
      method: "POST",
      body: JSON.stringify(InspectHarnessDirRequestSchema.parse(body)),
      signal,
    });
  }

  bindProjectHarnessTemplate(projectId: string, body: BindHarnessTemplateRequest, signal?: AbortSignal) {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/harness-template/bind`,
      BindHarnessTemplateResponseSchema,
      {
        method: "POST",
        body: JSON.stringify(BindHarnessTemplateRequestSchema.parse(body)),
        signal,
      },
    );
  }

  queueMessage(threadId: string, body: QueueMessageRequest, signal?: AbortSignal) {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/queue`, queuedMessageResponse, {
      method: "POST", body: JSON.stringify(QueueMessageRequest.parse(body)), signal,
    });
  }

  waitThreads(body: WaitThreadRequest, signal?: AbortSignal) {
    return this.request("/api/threads/wait", WaitThreadResponse, {
      method: "POST", body: JSON.stringify(WaitThreadRequest.parse(body)), signal,
    });
  }

  listTerminals(signal?: AbortSignal) {
    return this.request("/api/terminals", z.array(TerminalDescriptor), {
      signal,
    });
  }

  createTerminal(body: CreateTerminalRequest, signal?: AbortSignal) {
    return this.request("/api/terminals", TerminalDescriptor, {
      method: "POST", body: JSON.stringify(CreateTerminalRequest.parse(body)), signal,
    });
  }

  deleteTerminal(terminalId: string, signal?: AbortSignal) {
    return this.request(`/api/terminals/${encodeURIComponent(terminalId)}`, okResponse, {
      method: "DELETE", signal,
    });
  }

  readTerminalOutput(terminalId: string, maxChars?: number, stripAnsi?: boolean, signal?: AbortSignal, afterByte?: number) {
    const query = new URLSearchParams();
    if (afterByte !== undefined) query.set("afterByte", String(z.int().nonnegative().parse(afterByte)));
    if (maxChars !== undefined) query.set("maxChars", String(z.int().nonnegative().parse(maxChars)));
    if (stripAnsi !== undefined) query.set("stripAnsi", String(z.boolean().parse(stripAnsi)));
    const path = `/api/terminals/${encodeURIComponent(terminalId)}/output`;
    return this.request(query.size ? `${path}?${query}` : path, TerminalOutputResponse, { signal });
  }

  sendTerminalInput(terminalId: string, body: TerminalInputRequest, signal?: AbortSignal) {
    return this.request(`/api/terminals/${encodeURIComponent(terminalId)}/input`, okResponse, {
      method: "POST", body: JSON.stringify(TerminalInputRequest.parse(body)), signal,
    });
  }

  resizeTerminal(terminalId: string, body: TerminalResizeRequest, signal?: AbortSignal) {
    return this.request(`/api/terminals/${encodeURIComponent(terminalId)}/resize`, TerminalDescriptor, {
      method: "POST", body: JSON.stringify(TerminalResizeRequest.parse(body)), signal,
    });
  }

  listSchedules(signal?: AbortSignal) {
    return this.request("/api/schedules", z.array(ScheduleRecord), {
      signal,
    });
  }

  createSchedule(body: CreateScheduleRequest, signal?: AbortSignal) {
    return this.request("/api/schedules", ScheduleRecord, {
      method: "POST", body: JSON.stringify(CreateScheduleRequest.parse(body)), signal,
    });
  }

  updateSchedule(scheduleId: string, body: UpdateScheduleRequest, signal?: AbortSignal) {
    return this.request(`/api/schedules/${encodeURIComponent(scheduleId)}`, ScheduleRecord, {
      method: "PATCH", body: JSON.stringify(UpdateScheduleRequest.parse(body)), signal,
    });
  }

  deleteSchedule(scheduleId: string, signal?: AbortSignal) {
    return this.request(`/api/schedules/${encodeURIComponent(scheduleId)}`, okResponse, {
      method: "DELETE", signal,
    });
  }

  runSchedule(scheduleId: string, signal?: AbortSignal) {
    return this.request(`/api/schedules/${encodeURIComponent(scheduleId)}/run`, ThreadRecord, {
      method: "POST", signal,
    });
  }

  discoverTools(signal?: AbortSignal) {
    return this.request("/api/tools/discover", z.array(DiscoveredToolCandidate), { signal });
  }

  listTools(signal?: AbortSignal) {
    return this.request("/api/tools", z.array(ToolRecord), {
      signal,
    });
  }

  createTool(body: CreateToolRequest, signal?: AbortSignal) {
    return this.request("/api/tools", toolRecordWithPendingSync, {
      method: "POST", body: JSON.stringify(CreateToolRequest.parse(body)), signal,
    });
  }

  updateTool(toolId: string, body: UpdateToolRequest, signal?: AbortSignal) {
    return this.request(`/api/tools/${encodeURIComponent(toolId)}`, toolRecordWithPendingSync, {
      method: "PATCH", body: JSON.stringify(UpdateToolRequest.parse(body)), signal,
    });
  }

  deleteTool(toolId: string, signal?: AbortSignal) {
    return this.request(
      `/api/tools/${encodeURIComponent(toolId)}`,
      okResponse.extend({ sharedFactSync: sharedToolFactSyncReceiptWithPending.optional() }),
      {
        method: "DELETE", signal,
      },
    );
  }

  async startTool(toolId: string, bodyOrSignal?: RunToolRequest | AbortSignal, signal?: AbortSignal) {
    const isSignal = bodyOrSignal instanceof AbortSignal;
    const body = !isSignal && bodyOrSignal && Object.keys(bodyOrSignal).length > 0 ? RunToolRequest.parse(bodyOrSignal) : undefined;
    const effectiveSignal = isSignal ? bodyOrSignal : signal;
    await this.assertToolActionArgsSupported("start_tool", body, effectiveSignal);
    try {
      return await this.request(`/api/tools/${encodeURIComponent(toolId)}/start`, ToolRecord, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: effectiveSignal,
      });
    } catch (error) {
      if (this.shouldInvalidateCapabilityCacheOnError(error)) {
        this.invalidateCapabilityCache();
      }
      throw error;
    }
  }

  stopTool(toolId: string, signal?: AbortSignal) {
    return this.request(`/api/tools/${encodeURIComponent(toolId)}/stop`, ToolRecord, {
      method: "POST", signal,
    });
  }

  async runTool(toolId: string, bodyOrSignal?: RunToolRequest | AbortSignal, signal?: AbortSignal) {
    const isSignal = bodyOrSignal instanceof AbortSignal;
    const body = !isSignal && bodyOrSignal && Object.keys(bodyOrSignal).length > 0 ? RunToolRequest.parse(bodyOrSignal) : undefined;
    const effectiveSignal = isSignal ? bodyOrSignal : signal;
    await this.assertToolActionArgsSupported("run_tool", body, effectiveSignal);
    try {
      return await this.request(`/api/tools/${encodeURIComponent(toolId)}/run`, ToolRecord, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: effectiveSignal,
      });
    } catch (error) {
      if (this.shouldInvalidateCapabilityCacheOnError(error)) {
        this.invalidateCapabilityCache();
      }
      throw error;
    }
  }

  readToolLogs(toolId: string, signal?: AbortSignal) {
    return this.request(`/api/tools/${encodeURIComponent(toolId)}/logs`, ToolLogsResponse, {
      signal,
    });
  }

  listBots(signal?: AbortSignal) {
    return this.request("/api/bots", z.array(BotRecord), {
      signal,
    });
  }

  createBot(body: CreateBotRequest, signal?: AbortSignal) {
    return this.request("/api/bots", BotRecord, {
      method: "POST", body: JSON.stringify(CreateBotRequest.parse(body)), signal,
    });
  }

  async updateBot(botId: string, body: UpdateBotRequest, signal?: AbortSignal) {
    const bot = await this.request(`/api/bots/${encodeURIComponent(botId)}`, BotRecord, {
      method: "PATCH", body: JSON.stringify(UpdateBotRequest.parse(body)), signal,
    });
    if (body.enabled !== undefined && bot.enabled !== body.enabled) throw Error("目标机器未确认助手启停状态，请升级后重试");
    return bot;
  }

  deleteBot(botId: string, signal?: AbortSignal) {
    return this.request(`/api/bots/${encodeURIComponent(botId)}`, okResponse, { method: "DELETE", signal });
  }

  getBotRecipe(botId: string, signal?: AbortSignal) {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/recipe`, BotRecipeResponse, {
      signal,
    });
  }

  saveBotRecipe(botId: string, content: string, signal?: AbortSignal) {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/recipe`, BotRecipeResponse, {
      method: "PUT", body: JSON.stringify({ content: z.string().parse(content) }), signal,
    });
  }

  sendBotMessage(botId: string, body: SendBotMessageRequest, signal?: AbortSignal) {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/messages`, SendBotMessageResponse, {
      method: "POST", body: JSON.stringify(SendBotMessageRequest.parse(body)), signal,
    });
  }

  resetBot(botId: string, opts?: { clearPrevious?: boolean }, signal?: AbortSignal) {
    const clearPrevious = opts?.clearPrevious !== false;
    return this.request(`/api/bots/${encodeURIComponent(botId)}/reset`, BotRecord, {
      method: "POST",
      body: JSON.stringify({ clearPrevious }),
      signal,
    });
  }

  updateBotMemory(
    botId: string,
    body: { content: string; expectedUpdatedAt?: string | null },
    signal?: AbortSignal,
  ) {
    return this.request(
      `/api/bots/${encodeURIComponent(botId)}/memory`,
      z.object({
        botId: z.string().min(1),
        content: z.string(),
        bytes: z.number().int().nonnegative(),
        maxBytes: z.number().int().positive(),
        updatedAt: z.string().nullable(),
      }),
      {
        method: "PUT",
        body: JSON.stringify(body),
        signal,
      },
    );
  }

  listCommands(signal?: AbortSignal) {
    return this.request("/api/commands", z.array(ModuleCommandDescriptor), {
      signal,
    });
  }

  async invokeCommand(body: InvokeCommandRequest, signal?: AbortSignal) {
    const parsed = InvokeCommandRequest.parse(body);
    const nested = this.unwrapNestedToolActionCall(
      parsed.commandId,
      (parsed.input && typeof parsed.input === "object" && !Array.isArray(parsed.input) ? parsed.input : {}) as Record<string, unknown>,
    );
    if (nested) {
      await this.assertToolActionArgsSupported(nested.capabilityId, nested.body, signal);
    }
    try {
      return await this.request("/api/commands/invoke", commandResponse, {
        method: "POST", body: JSON.stringify(parsed), signal,
      });
    } catch (error) {
      if (this.shouldInvalidateCapabilityCacheOnError(error)) {
        this.invalidateCapabilityCache();
      }
      throw error;
    }
  }

  openFilePreview(body: OpenFilePreviewRequest, signal?: AbortSignal) {
    return this.request("/api/ui/open-file-preview", okResponse, {
      method: "POST", body: JSON.stringify(OpenFilePreviewRequest.parse(body)), signal,
    });
  }

  resolveProjectFiles(projectId: string, body: ResolveFilesRequest, signal?: AbortSignal) {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/files/resolve`, ResolveFilesResponse, {
      method: "POST", body: JSON.stringify(ResolveFilesRequest.parse(body)), signal,
    });
  }

  resolveNodeFiles(body: ResolveFilesRequest, signal?: AbortSignal) {
    return this.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST", body: JSON.stringify(ResolveFilesRequest.parse(body)), signal,
    });
  }

  getNodeFilePreview(scope: Extract<FileAccessScope, "kb" | "user_root">, nodePath: string, signal?: AbortSignal) {
    const qs = new URLSearchParams({ scope, path: nodePath });
    return this.request("/api/fs/files/preview?" + qs, ExtendedFilePreviewResponse, { signal });
  }

  getNodeFileRaw(scope: Extract<FileAccessScope, "kb" | "user_root">, nodePath: string, signal?: AbortSignal) {
    return this.requestBinary("/api/fs/files/raw?" + new URLSearchParams({ scope, path: nodePath }), signal);
  }

  async getNodeFileChunk(scope: Extract<FileAccessScope, "kb" | "user_root">, nodePath: string, version: string, offset: number, signal?: AbortSignal) {
    const qs = new URLSearchParams({ scope, path: nodePath, offset: String(offset), version });
    let sha256 = "", transferCap = "";
    const { data } = await this.requestBinary("/api/fs/files/raw?" + qs, signal, (headers) => {
      sha256 = headers.get("x-syn-sha256") ?? "";
      transferCap = headers.get("x-syn-transfer-cap") ?? "";
    });
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("来源机器未提供文件校验值，请重新打开");
    return { data, sha256, transferCap };
  }

  getFilePreviewWithMedia(projectId: string, relPath: string, signal?: AbortSignal, threadId?: string) {
    const qs = new URLSearchParams({ path: relPath, ...(threadId && { threadId }) });
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/files/preview?${qs}`, ExtendedFilePreviewResponse, { signal });
  }

  mutateProjectFile(projectId: string, body: ProjectFileMutateRequest, signal?: AbortSignal) {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/files/mutate`, ProjectFileMutateResponse, {
      method: "POST", body: JSON.stringify(ProjectFileMutateRequest.parse(body)), signal,
    });
  }
}
