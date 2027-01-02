import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import type { BotRecord, CreateBotRequest, ProjectRecord, ThreadRecord } from "../../shared/protocol";
import type { CapabilityDefinition, InvocationContext } from "../capabilityRegistry";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { isProjectArchived } from "../projectLifecycle";
import { matchesBindingEpoch } from "./botBindingEpoch";
import { expertDelegationClaimScope, hashDelegationPayload } from "./botSideChatStore";

export const EXPERT_SUBAGENT_RECIPE_MARKER = "[syn-role:expert-subagent]";

export const ExpertProposalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type ExpertProposalStatus = z.infer<typeof ExpertProposalStatusSchema>;

export const ExpertProposalRecordSchema = z.object({
  proposalId: z.string().min(1),
  parentBotId: z.string().min(1),
  parentBotName: z.string().min(1),
  projectId: z.string().nullable(),
  parentBindingEpoch: z.string().nullish().optional(),
  name: z.string().min(1),
  role: z.string().min(1),
  responsibilities: z.string().min(1),
  rationale: z.string().min(1),
  entryId: z.string().min(1),
  modelId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  status: ExpertProposalStatusSchema,
  createdBotId: z.string().nullable().optional(),
  createdAt: z.string().min(1),
  resolvedAt: z.string().nullable().optional(),
});
export type ExpertProposalRecord = z.infer<typeof ExpertProposalRecordSchema>;

export const ProposeExpertSubagentInputSchema = z.object({
  parentBotId: z.string().min(1).optional(),
  name: z.string().min(1).max(60),
  role: z.string().min(1).max(80),
  responsibilities: z.string().min(1).max(1200),
  rationale: z.string().min(1).max(1000),
  entryId: z.string().min(1).optional(),
  modelId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
});
export type ProposeExpertSubagentInput = z.infer<typeof ProposeExpertSubagentInputSchema>;

export const DelegateToExpertInputSchema = z.object({
  expertBotId: z.string().min(1),
  task: z.string().min(1),
  requestId: z.uuid().optional(),
});
export type DelegateToExpertInput = z.infer<typeof DelegateToExpertInputSchema>;

interface ActiveExpertDelegation {
  delegationId: string;
  requestId: string;
  payloadHash?: string;
  projectId?: string | null;
  parentBindingEpoch?: string | null;
  expertBotId: string;
  expertThreadId?: string | null;
  runId?: string | null;
  parentBotId: string;
  parentThreadId?: string;
  createdAt: string;
}

interface ExpertDelegationClaim {
  state: "claimed" | "dispatched";
  payloadHash: string;
  delegationId: string;
  parentBotId: string;
  parentBindingEpoch: string | null;
  expertBotId: string;
  expertThreadId: string | null;
  runId: string | null;
  queued: boolean;
  updatedAt: string;
}

interface ExpertStoreDiskState {
  version: 1;
  proposals: ExpertProposalRecord[];
  delegations: ActiveExpertDelegation[];
}

export function buildExpertProposalMarker(proposalId: string): string {
  return `<!-- syn-expert-proposal:${proposalId} -->`;
}

export function buildExpertSubagentRecipe(opts: {
  proposalId?: string;
  name: string;
  role: string;
  responsibilities: string;
  parentBot: Pick<BotRecord, "botId" | "name">;
  project?: Pick<ProjectRecord, "projectId" | "name" | "cwd">;
}): string {
  return [
    ...(opts.proposalId ? [buildExpertProposalMarker(opts.proposalId)] : []),
    `# 常驻专家固定配方 · ${opts.name}`,
    "",
    `- 角色标识：\`${EXPERT_SUBAGENT_RECIPE_MARKER}\``,
    `- 角色定位：${opts.role}`,
    `- 所属主助手：${opts.parentBot.name}（\`${opts.parentBot.botId}\`）`,
    ...(opts.project ? [`- 绑定项目：${opts.project.name}（\`${opts.project.projectId}\`）`, `- 项目根目录：\`${opts.project.cwd}\``] : []),
    "",
    "## 职责与协作边界",
    `1. **核心职责**：${opts.responsibilities}`,
    "2. **独立记忆与永动换窗**：你拥有独立的 8 KiB 薄记忆本与 `done.md` 完工单，并按真实压缩次数自动换窗交接；更新记忆本须传自身 `botId`。",
    "3. **自主判断与灵活分工**：在所属主助手交办的授权范围内，你具备独立工作判断力，可根据实际任务类型灵活拆解并派给下级子代理执行（无固定比例要求，下级权限不高于当前）。",
    "4. **单向汇报、不开同级群聊**：仅向所属主助手单向汇报交卷结果，不主动越权跨项目开新任务，也不与其他专家建同级群聊。",
  ].join("\n");
}

export interface ExpertSubagentServiceDeps {
  root: string;
  db: IndexDb;
  bus: EventBus;
  listBots: () => BotRecord[];
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  createExpertBot: (req: CreateBotRequest, parentBotId: string, bindingEpoch?: string | null) => BotRecord;
  readBotRecipe?: (botId: string) => string;
  sendBotMessage: (
    botId: string,
    req: {
      text: string;
      requestId: string;
      delivery: "queue";
      creationSource: "bot";
      createdBy: string;
    },
  ) => Promise<{ thread: ThreadRecord; runId: string; queued: boolean; discardedOnFailure?: boolean }>;
}

export class ExpertSubagentService {
  private readonly filePath: string;
  private state: ExpertStoreDiskState;
  private readonly approvalLocks = new Set<string>();
  private readonly inFlightDelegations = new Map<
    string,
    {
      payloadHash: string;
      promise: Promise<{
        expert: BotRecord;
        thread: ThreadRecord;
        runId: string;
        delegationId: string;
        queued: boolean;
        deduplicated?: boolean;
        discardedOnFailure?: boolean;
      }>;
    }
  >();

  constructor(private readonly deps: ExpertSubagentServiceDeps) {
    this.filePath = path.join(deps.root, "expert-subagents.json");
    this.state = this.load();
  }

  private load(): ExpertStoreDiskState {
    try {
      if (!fs.existsSync(this.filePath)) return { version: 1, proposals: [], delegations: [] };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<ExpertStoreDiskState>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.proposals)) {
        return {
          version: 1,
          proposals: parsed.proposals,
          delegations: Array.isArray(parsed.delegations) ? parsed.delegations : [],
        };
      }
    } catch (error) {
      console.warn("[ExpertSubagentService] load failed, starting fresh:", error);
    }
    return { version: 1, proposals: [], delegations: [] };
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  listExperts(parentBotId: string): BotRecord[] {
    const parentBot = this.deps.findBot(parentBotId);
    return this.deps
      .listBots()
      .filter((b) => {
        if (b.archived || b.parentBotId !== parentBotId) return false;
        if (!parentBot) return true;
        if ((b.projectId ?? null) !== (parentBot.projectId ?? null)) return false;
        return matchesBindingEpoch(parentBot.bindingEpoch, b.bindingEpoch);
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listProposals(parentBotId: string): ExpertProposalRecord[] {
    const parentBot = this.deps.findBot(parentBotId);
    return this.state.proposals
      .filter((p) => {
        if (p.parentBotId !== parentBotId) return false;
        if (!parentBot) return true;
        if ((p.projectId ?? null) !== (parentBot.projectId ?? null)) return false;
        return matchesBindingEpoch(parentBot.bindingEpoch, p.parentBindingEpoch);
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getOverview(parentBotId: string): {
    parentBot: BotRecord;
    experts: BotRecord[];
    proposals: ExpertProposalRecord[];
  } {
    const parentBot = this.deps.findBot(parentBotId);
    if (!parentBot) throw httpError(404, "所属主助手不存在");
    if (isExpertSubagentBot(parentBot)) {
      throw httpError(400, "常驻专家不可再挂载下级常驻专家");
    }
    return {
      parentBot,
      experts: this.listExperts(parentBotId),
      proposals: this.listProposals(parentBotId),
    };
  }

  propose(input: ProposeExpertSubagentInput, callerThreadId?: string): ExpertProposalRecord {
    const parsed = ProposeExpertSubagentInputSchema.parse(input);
    let resolvedParentBotId = parsed.parentBotId?.trim();
    const callerThread = callerThreadId ? this.deps.findThread(callerThreadId) : undefined;
    if (callerThread) {
      if (callerThread.archived || callerThread.rolloverRetired) {
        throw httpError(403, "已归档或旧会话不可提议新建常驻专家");
      }
      if (callerThread.originKind === "bot" && callerThread.botId) {
        if (resolvedParentBotId && resolvedParentBotId !== callerThread.botId) {
          throw httpError(403, `当前助手会话（${callerThread.botId}）不可替其他助手提议创建专家`);
        }
        resolvedParentBotId = callerThread.botId;
      }
    }
    if (!resolvedParentBotId) {
      throw httpError(400, "请指定所属主助手编号（parentBotId）或从项目助手会话中发起提议");
    }
    const parentBot = this.deps.findBot(resolvedParentBotId);
    if (!parentBot || parentBot.archived) {
      throw httpError(404, "所属主助手不存在或已归档");
    }
    if (callerThread && !matchesBindingEpoch(parentBot.bindingEpoch, callerThread.bindingEpoch)) {
      throw httpError(403, "来源会话属于旧项目绑定届次，不可提议创建常驻专家");
    }
    if (isExpertSubagentBot(parentBot)) {
      throw httpError(400, "常驻专家不可再提议挂载下级常驻专家");
    }
    if (parentBot.projectId && isProjectArchived(this.deps.db, parentBot.projectId)) {
      throw httpError(409, "所属项目已归档，暂不可提议新建专家");
    }

    const cleanName = parsed.name.trim();
    // Idempotent deduplication for identical pending proposal under the same parent bot & bindingEpoch.
    const existingPending = this.state.proposals.find(
      (p) =>
        p.parentBotId === parentBot.botId &&
        (p.projectId ?? null) === (parentBot.projectId ?? null) &&
        matchesBindingEpoch(parentBot.bindingEpoch, p.parentBindingEpoch) &&
        p.status === "pending" &&
        p.name.trim() === cleanName,
    );
    if (existingPending) return existingPending;

    const proposal: ExpertProposalRecord = {
      proposalId: randomUUID(),
      parentBotId: parentBot.botId,
      parentBotName: parentBot.name,
      projectId: parentBot.projectId ?? null,
      parentBindingEpoch: parentBot.bindingEpoch ?? null,
      name: cleanName,
      role: parsed.role.trim(),
      responsibilities: parsed.responsibilities.trim(),
      rationale: parsed.rationale.trim(),
      entryId: parsed.entryId?.trim() || parentBot.entryId,
      modelId: parsed.modelId !== undefined ? parsed.modelId : (parentBot.modelId ?? null),
      effort: parsed.effort !== undefined ? parsed.effort : (parentBot.effort ?? null),
      status: "pending",
      createdBotId: null,
      createdAt: now(),
      resolvedAt: null,
    };
    this.state.proposals.push(proposal);
    this.save();
    // Touch parentBot.updatedAt so UI proposal badges refresh immediately via snapshot/bus (NB2).
    const touchedParent = this.deps.db.updateBot(parentBot.botId, {});
    this.deps.bus.emit({ type: "bot-updated", bot: { ...parentBot, updatedAt: touchedParent.updatedAt } });
    return proposal;
  }

  approveProposal(parentBotId: string, proposalId: string): { proposal: ExpertProposalRecord; bot: BotRecord } {
    const proposal = this.state.proposals.find(
      (p) => p.proposalId === proposalId && p.parentBotId === parentBotId,
    );
    if (!proposal) throw httpError(404, "未找到该常驻专家提议");
    if (proposal.status === "rejected") {
      throw httpError(409, "该常驻专家提议已被拒绝，无法再次批准");
    }
    // Idempotent replay: already approved -> return the exact created bot without creating duplicates.
    if (proposal.status === "approved" && proposal.createdBotId) {
      const existing = this.deps.findBot(proposal.createdBotId);
      if (existing) return { proposal, bot: existing };
      throw httpError(409, "该提议此前已批准创建，但对应专家记录不存在");
    }
    if (this.approvalLocks.has(proposalId)) {
      throw httpError(409, "该常驻专家提议正在创建中，请勿重复提交");
    }
    this.approvalLocks.add(proposalId);
    try {
      const parentBot = this.deps.findBot(parentBotId);
      if (!parentBot || parentBot.archived) {
        throw httpError(404, "所属主助手不存在或已归档");
      }
      if (parentBot.enabled === false) {
        throw httpError(409, "所属主助手已停用，原提议冻结条件不再满足");
      }
      if ((parentBot.projectId ?? null) !== (proposal.projectId ?? null)) {
        throw httpError(409, "所属主助手已变更绑定项目，原提议冻结项目条件不再匹配，请重新发起提议");
      }
      if (!matchesBindingEpoch(parentBot.bindingEpoch, proposal.parentBindingEpoch)) {
        throw httpError(409, "所属主助手已切换项目绑定届次，原提议已失效，请重新发起提议");
      }
      if (proposal.projectId && isProjectArchived(this.deps.db, proposal.projectId)) {
        throw httpError(409, "所属项目已归档，无法创建专家");
      }
      // Crash-recovery idempotency: if a prior approve created the expert bot in SQLite
      // before persisting `expert-subagents.json`, reuse that exact bot instead of creating a duplicate!
      const marker = buildExpertProposalMarker(proposal.proposalId);
      const alreadyCreated = this.deps.listBots().find((b) => {
        if (b.parentBotId !== parentBot.botId) return false;
        const recipe = this.deps.readBotRecipe?.(b.botId) ?? "";
        return recipe.includes(marker);
      });
      if (alreadyCreated) {
        proposal.status = "approved";
        proposal.createdBotId = alreadyCreated.botId;
        proposal.resolvedAt = proposal.resolvedAt ?? now();
        this.save();
        return { proposal, bot: alreadyCreated };
      }
      const project = proposal.projectId
        ? this.deps.db.projects().find((p) => p.projectId === proposal.projectId)
        : undefined;
      const recipeContent = buildExpertSubagentRecipe({
        proposalId: proposal.proposalId,
        name: proposal.name,
        role: proposal.role,
        responsibilities: proposal.responsibilities,
        parentBot,
        project,
      });
      const created = this.deps.createExpertBot(
        {
          name: proposal.name,
          mode: "persistent",
          entryId: proposal.entryId,
          modelId: proposal.modelId ?? null,
          effort: proposal.effort ?? null,
          projectId: proposal.projectId ?? null,
          enabled: true,
          recipeContent,
        },
        parentBot.botId,
        parentBot.bindingEpoch ?? null,
      );
      proposal.status = "approved";
      proposal.createdBotId = created.botId;
      proposal.resolvedAt = now();
      this.save();
      const touchedParent = this.deps.db.updateBot(parentBot.botId, {});
      this.deps.bus.emit({ type: "bot-updated", bot: { ...parentBot, updatedAt: touchedParent.updatedAt } });
      this.deps.bus.emit({ type: "bot-updated", bot: created });
      return { proposal, bot: created };
    } finally {
      this.approvalLocks.delete(proposalId);
    }
  }

  rejectProposal(parentBotId: string, proposalId: string): ExpertProposalRecord {
    const proposal = this.state.proposals.find(
      (p) => p.proposalId === proposalId && p.parentBotId === parentBotId,
    );
    if (!proposal) throw httpError(404, "未找到该常驻专家提议");
    if (proposal.status === "approved") {
      throw httpError(409, "该提议已批准创建，无法拒绝");
    }
    if (proposal.status === "rejected") return proposal;
    proposal.status = "rejected";
    proposal.resolvedAt = now();
    this.save();
    const parentBot = this.deps.findBot(parentBotId);
    if (parentBot) {
      const touchedParent = this.deps.db.updateBot(parentBot.botId, {});
      this.deps.bus.emit({ type: "bot-updated", bot: { ...parentBot, updatedAt: touchedParent.updatedAt } });
    }
    return proposal;
  }

  private readExpertClaim(scope: string, requestId: string): ExpertDelegationClaim | undefined {
    const row = this.deps.db.sql
      .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
      .get(scope, requestId) as { response_json?: unknown } | undefined;
    if (!row?.response_json) return undefined;
    try {
      return JSON.parse(String(row.response_json)) as ExpertDelegationClaim;
    } catch {
      return undefined;
    }
  }

  private upsertExpertClaim(scope: string, requestId: string, claim: ExpertDelegationClaim): void {
    this.deps.db.sql
      .prepare(
        `INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at)
         VALUES(?,?,?,?,?)
         ON CONFLICT(thread_id, request_id) DO UPDATE SET
           run_id=excluded.run_id,
           response_json=excluded.response_json,
           created_at=excluded.created_at`,
      )
      .run(scope, requestId, claim.runId ?? claim.delegationId, JSON.stringify(claim), claim.updatedAt);
  }

  private clearExpertClaim(scope: string, requestId: string): void {
    this.deps.db.sql
      .prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?")
      .run(scope, requestId);
  }

  async delegateTask(opts: {
    parentBotId: string;
    parentThreadId?: string;
    expertBotId: string;
    task: string;
    requestId?: string;
  }): Promise<{
    expert: BotRecord;
    thread: ThreadRecord;
    runId: string;
    delegationId: string;
    queued: boolean;
    deduplicated?: boolean;
    discardedOnFailure?: boolean;
  }> {
    const parentBot = this.deps.findBot(opts.parentBotId);
    if (!parentBot || parentBot.archived) throw httpError(404, "所属主助手不存在或已归档");
    if (parentBot.enabled === false) throw httpError(409, "所属主助手已停用，无法向常驻专家派活");
    if (isExpertSubagentBot(parentBot)) throw httpError(403, "常驻专家不可跨级委托给同级专家");
    if (parentBot.projectId && isProjectArchived(this.deps.db, parentBot.projectId)) {
      throw httpError(409, "所属项目已归档，无法向常驻专家派活");
    }
    const expert = this.deps.findBot(opts.expertBotId);
    if (!expert || expert.archived) throw httpError(404, "目标常驻专家不存在或已归档");
    if (expert.parentBotId !== parentBot.botId) {
      throw httpError(403, `专家「${expert.name}」不属于当前主助手（${parentBot.botId}），禁止越权派活`);
    }
    if ((expert.projectId ?? null) !== (parentBot.projectId ?? null)) {
      throw httpError(409, `专家「${expert.name}」与所属主助手项目不一致，禁止跨项目委托`);
    }
    if (!matchesBindingEpoch(parentBot.bindingEpoch, expert.bindingEpoch)) {
      throw httpError(409, `专家「${expert.name}」属于旧项目绑定届次，禁止跨届次委托`);
    }
    if (expert.enabled === false) throw httpError(409, `常驻专家「${expert.name}」已停用`);

    const requestId = opts.requestId ?? randomUUID();
    const payloadHash = hashDelegationPayload({
      title: "",
      task: opts.task,
      projectId: parentBot.projectId ?? null,
      expertBotId: expert.botId,
    });
    const scope = expertDelegationClaimScope(parentBot.botId, parentBot.bindingEpoch, expert.botId);
    const inFlightKey = `${scope}\0${requestId}`;

    const inFlight = this.inFlightDelegations.get(inFlightKey);
    if (inFlight) {
      if (inFlight.payloadHash !== payloadHash) {
        throw httpError(409, "同一 requestId 向该专家委托了不同任务内容，已拒绝重复派发", {
          code: "EXPERT_DELEGATION_PAYLOAD_MISMATCH",
        });
      }
      const res = await inFlight.promise;
      return { ...res, deduplicated: true };
    }

    const priorClaim = this.readExpertClaim(scope, requestId);
    if (priorClaim) {
      if (priorClaim.payloadHash !== payloadHash) {
        throw httpError(409, "同一 requestId 向该专家委托了不同任务内容，已拒绝重复派发", {
          code: "EXPERT_DELEGATION_PAYLOAD_MISMATCH",
        });
      }
      if (priorClaim.state === "dispatched") {
        const priorThread =
          (priorClaim.expertThreadId ? this.deps.findThread(priorClaim.expertThreadId) : undefined) ??
          (expert.activeThreadId ? this.deps.findThread(expert.activeThreadId) : undefined);
        if (priorThread) {
          return {
            expert,
            thread: priorThread,
            runId: priorClaim.runId ?? requestId,
            delegationId: priorClaim.delegationId,
            queued: priorClaim.queued,
            deduplicated: true,
          };
        }
      }
    }

    const sameDelegationKey = (d: ActiveExpertDelegation) =>
      d.parentBotId === parentBot.botId &&
      d.expertBotId === expert.botId &&
      d.requestId === requestId &&
      matchesBindingEpoch(parentBot.bindingEpoch, d.parentBindingEpoch);
    const priorMatches = this.state.delegations.filter(sameDelegationKey);
    const priorActive = priorMatches.find((d) => Boolean(d.runId)) ?? priorMatches[0];
    for (const d of priorMatches) {
      const payloadChanged = Boolean(d.payloadHash && d.payloadHash !== payloadHash);
      const projectChanged = d.projectId !== undefined && (d.projectId ?? null) !== (parentBot.projectId ?? null);
      if (payloadChanged || projectChanged) {
        throw httpError(409, "同一 requestId 向该专家委托了不同任务内容，已拒绝重复派发", {
          code: "EXPERT_DELEGATION_PAYLOAD_MISMATCH",
        });
      }
    }
    if (priorActive) {
      const priorThread =
        (priorActive.expertThreadId ? this.deps.findThread(priorActive.expertThreadId) : undefined) ??
        (expert.activeThreadId ? this.deps.findThread(expert.activeThreadId) : undefined);
      if (priorThread && priorActive.runId) {
        return {
          expert,
          thread: priorThread,
          runId: priorActive.runId,
          delegationId: priorActive.delegationId,
          queued: false,
          deduplicated: true,
        };
      }
    }

    const delegationId = priorActive?.delegationId ?? priorClaim?.delegationId ?? randomUUID();
    const prompt = [
      `[主助手委托任务 · ${delegationId.slice(0, 8)}]`,
      opts.task.trim(),
      "",
      `（完成后系统将自动向所属主助手「${parentBot.name}」单向回报结论；可在授权内按任务类型自主拆解派工给下级子代理。）`,
    ].join("\n");

    const record: ActiveExpertDelegation = {
      delegationId,
      requestId,
      payloadHash,
      projectId: parentBot.projectId ?? null,
      parentBindingEpoch: parentBot.bindingEpoch ?? null,
      expertBotId: expert.botId,
      expertThreadId: expert.activeThreadId ?? null,
      runId: null,
      parentBotId: parentBot.botId,
      parentThreadId: opts.parentThreadId ?? parentBot.activeThreadId ?? undefined,
      createdAt: priorActive?.createdAt ?? now(),
    };
    this.upsertExpertClaim(scope, requestId, {
      state: "claimed",
      payloadHash,
      delegationId,
      parentBotId: parentBot.botId,
      parentBindingEpoch: parentBot.bindingEpoch ?? null,
      expertBotId: expert.botId,
      expertThreadId: expert.activeThreadId ?? null,
      runId: null,
      queued: false,
      updatedAt: now(),
    });
    // 先登记后发消息：若重启前已留下相同键的未完占位记录则原地复用/覆盖，绝不新增第 2 份委托记录。
    if (priorMatches.length > 0) {
      this.state.delegations = this.state.delegations.filter((d) => !sameDelegationKey(d));
    }
    this.state.delegations.push(record);
    if (this.state.delegations.length > 200) {
      this.state.delegations.splice(0, this.state.delegations.length - 200);
    }
    this.save();

    const taskPromise = (async () => {
      let sent: { thread: ThreadRecord; runId: string; queued: boolean; discardedOnFailure?: boolean };
      try {
        sent = await this.deps.sendBotMessage(expert.botId, {
          text: prompt,
          requestId,
          delivery: "queue",
          creationSource: "bot",
          createdBy: `expert_delegate:${parentBot.botId}`,
        });
      } catch (error) {
        this.state.delegations = this.state.delegations.filter((d) => d.delegationId !== delegationId);
        this.save();
        this.clearExpertClaim(scope, requestId);
        throw error;
      }

      if (sent.discardedOnFailure) {
        this.state.delegations = this.state.delegations.filter((d) => d.delegationId !== delegationId);
        this.save();
        this.clearExpertClaim(scope, requestId);
        return {
          expert,
          thread: sent.thread,
          runId: sent.runId,
          delegationId,
          queued: false,
          discardedOnFailure: true,
        };
      }

      const existing = this.state.delegations.find((d) => d.delegationId === delegationId);
      if (existing) {
        existing.expertThreadId = sent.thread.threadId;
        existing.runId = sent.runId;
        this.save();
      }
      this.upsertExpertClaim(scope, requestId, {
        state: "dispatched",
        payloadHash,
        delegationId,
        parentBotId: parentBot.botId,
        parentBindingEpoch: parentBot.bindingEpoch ?? null,
        expertBotId: expert.botId,
        expertThreadId: sent.thread.threadId,
        runId: sent.runId,
        queued: sent.queued,
        updatedAt: now(),
      });
      return {
        expert,
        thread: sent.thread,
        runId: sent.runId,
        delegationId,
        queued: sent.queued,
        deduplicated: false,
      };
    })();

    this.inFlightDelegations.set(inFlightKey, { payloadHash, promise: taskPromise });
    try {
      return await taskPromise;
    } finally {
      if (this.inFlightDelegations.get(inFlightKey)?.promise === taskPromise) {
        this.inFlightDelegations.delete(inFlightKey);
      }
    }
  }

  /** Update delegation receipt precisely by `(expertBotId, requestId)` when maintenance rollover delivers onto a new thread/runId. */
  updateDelegationReceipt(expertBotId: string, requestId: string, realThreadId: string, realRunId: string): void {
    const cleanExpert = expertBotId.trim();
    const cleanReq = requestId.trim();
    if (!cleanExpert || !cleanReq) return;
    let changed = false;
    for (const d of this.state.delegations) {
      if (d.expertBotId === cleanExpert && d.requestId === cleanReq) {
        d.expertThreadId = realThreadId;
        d.runId = realRunId;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /**
   * Consume a matching active delegation when an expert bot's turn settles with an explicit `runId` / `requestId`.
   * Verifies both projectId AND parentBindingEpoch so late P-project returns never leak into Q (or a re-bound P).
   */
  consumeDelegationTarget(
    expertThread: ThreadRecord,
    runId: string,
    requestId?: string,
  ): { parentBotId: string; parentThreadId?: string; projectId?: string | null; parentBindingEpoch?: string | null } | undefined {
    if (!expertThread.botId || (!runId && !requestId)) return undefined;
    const cleanReq = requestId?.trim();
    const cleanRun = runId?.trim();
    const idx = this.state.delegations.findIndex((d) => {
      if (d.expertBotId !== expertThread.botId) return false;
      const hasBothReq = Boolean(cleanReq && d.requestId);
      const hasBothRun = Boolean(cleanRun && d.runId);
      if (hasBothReq && hasBothRun) {
        return d.requestId === cleanReq && d.runId === cleanRun;
      }
      if (hasBothReq) return d.requestId === cleanReq;
      return Boolean(hasBothRun && d.runId === cleanRun && (d.expertThreadId === expertThread.threadId || !d.expertThreadId));
    });
    if (idx < 0) return undefined;
    const [matched] = this.state.delegations.splice(idx, 1);
    this.save();
    const parentBot = this.deps.findBot(matched!.parentBotId);
    if (!parentBot || parentBot.archived || parentBot.enabled === false) return undefined;
    if (matched!.projectId !== undefined && (parentBot.projectId ?? null) !== (matched!.projectId ?? null)) {
      return undefined;
    }
    if (!matchesBindingEpoch(parentBot.bindingEpoch, matched!.parentBindingEpoch)) {
      return undefined;
    }
    return {
      parentBotId: matched!.parentBotId,
      parentThreadId: matched!.parentThreadId,
      projectId: matched!.projectId,
      parentBindingEpoch: matched!.parentBindingEpoch ?? null,
    };
  }
}

export function registerExpertSubagentCapabilities(deps: {
  definitions: CapabilityDefinition[];
  getService: () => ExpertSubagentService;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  findBot?: (id?: string | null) => BotRecord | undefined;
}): void {
  const { definitions, getService, findThread, findBot } = deps;
  const upsert = <S extends CapabilityDefinition["inputSchema"], R>(def: CapabilityDefinition<S, R>) => {
    const boxed = def as unknown as CapabilityDefinition;
    const idx = definitions.findIndex((d) => d.id === boxed.id);
    if (idx >= 0) definitions[idx] = boxed;
    else definitions.push(boxed);
  };

  upsert({
    id: "propose_expert_subagent",
    moduleId: "automation",
    title: "提议新建常驻专家子代理",
    description:
      "项目助手发现某类专项反复出现时，提交新建常驻专家轻确认卡（不直接建号，须经老板在右侧「专家」面板点头后才冻结创建一次）",
    inputSchema: ProposeExpertSubagentInputSchema,
    permission: "normal",
    mutating: true,
    handler: (input, ctx: InvocationContext) => getService().propose(input, ctx.originThreadId),
  });

  upsert({
    id: "delegate_to_expert",
    moduleId: "automation",
    title: "向常驻专家派发委托任务",
    description:
      "由所属主助手（或当前有效侧边对话经所属主助手）向名下常驻专家子代理派发具体任务；专家完成后自动单向回报主助手",
    inputSchema: DelegateToExpertInputSchema,
    permission: "normal",
    mutating: true,
    handler: async (input, ctx: InvocationContext) => {
      const originThreadId = ctx.originThreadId?.trim();
      const callerThread = originThreadId ? findThread(originThreadId) : undefined;
      if (!callerThread || callerThread.archived || callerThread.rolloverRetired) {
        throw httpError(403, "仅当前有效的所属主助手会话或侧边对话可向常驻专家派发委托任务");
      }
      if (callerThread.originKind === "sidechat" && callerThread.originId) {
        const ownerBot = findBot?.(callerThread.originId);
        if (!ownerBot || ownerBot.archived || ownerBot.enabled === false) {
          throw httpError(403, "所属主助手不可用，禁止从侧边对话委托常驻专家");
        }
        if (!matchesBindingEpoch(ownerBot.bindingEpoch, callerThread.bindingEpoch)) {
          throw httpError(403, "当前侧边对话属于旧项目绑定届次，禁止向常驻专家派发任务");
        }
        if (ownerBot.projectId && callerThread.projectId !== ownerBot.projectId) {
          throw httpError(403, "当前侧边对话与主助手绑定项目不一致，禁止向常驻专家派发任务");
        }
        return getService().delegateTask({
          parentBotId: ownerBot.botId,
          parentThreadId: ownerBot.activeThreadId ?? undefined,
          expertBotId: input.expertBotId,
          task: input.task,
          requestId: input.requestId,
        });
      }
      if (callerThread.originKind !== "bot" || !callerThread.botId) {
        throw httpError(403, "仅所属主助手会话可向常驻专家派发委托任务");
      }
      const ownerBot = findBot?.(callerThread.botId);
      if (ownerBot && !matchesBindingEpoch(ownerBot.bindingEpoch, callerThread.bindingEpoch)) {
        throw httpError(403, "当前会话属于旧项目绑定届次，禁止向常驻专家派发任务");
      }
      return getService().delegateTask({
        parentBotId: callerThread.botId,
        parentThreadId: callerThread.threadId,
        expertBotId: input.expertBotId,
        task: input.task,
        requestId: input.requestId,
      });
    },
  });
}
