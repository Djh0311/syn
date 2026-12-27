import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PromoteProjectIdeaRequestSchema } from "../../shared/contracts/projectHarnessPlan";
import {
  BindHarnessTemplateRequestSchema,
  InspectHarnessDirRequestSchema,
  RunProjectVerifyRequestSchema,
} from "../../shared/contracts/projectHarnessVerify";
import { extractTraceHeaders } from "../../shared/contracts/trace";
import * as P from "../../shared/protocol";
import { readThreadAttribution } from "../agent/workspaceAttribution";
import { AlertStateStore } from "../alerts/alertStateStore";
import { httpError } from "../db";
import { MAX_RAW_IMAGE_DATA_CHARS, writeVerifiedAttachmentFile } from "../filePreview";
import { effectiveThreadCwd, projectGitInfo } from "../gitWorktree";
import { isReadOnlyOrPlanMode } from "../harness/closeoutEvaluator";
import {
  applyProjectHarnessTemplate,
  bindProjectHarnessTemplate,
  cloneHarnessTemplateFromProject,
  inspectHarnessDirectory,
  listHarnessProjectAlignments,
  listHarnessTemplates,
  previewProjectHarnessTemplate,
} from "../harness/harnessTemplates";
import { isBusinessFileForCloseout } from "../harness/harnessPathClassifier";
import {
  listHarnessTaskPackets,
  readHarnessTaskPacket,
  resolveProjectHarnessPlan,
  type ResolveProjectHarnessPlanOptions,
} from "../harness/projectPlanReader";
import { promoteIdeaToTodo } from "../harness/projectPlanWriter";
import {
  createProjectVerifyCommand,
  deleteProjectVerifyCommand,
  getProjectHarnessVerifyState,
  readProjectVerifyLog,
  runProjectVerifyCommand,
  updateProjectVerifyCommand,
} from "../harness/projectVerifyStore";
import {
  cleanDecisionClause,
  expandOverviewItemWithCompanionSubQuestions,
  isDecisionReceiptActiveForTodo,
  readLatestFinalizedCompanion,
  readMorningDecisionsLedgerDoc,
} from "../memory/decisionCoordinator";
import { withFinalizedAcceptanceTodos } from "../memory/ledgerAcceptanceProjection";
import {
  resolveKbProjectCardAliases,
  projectOverviewAwaitingFromResolved,
  resolveProjectOverviewAwaitingState,
} from "../memory/overviewDecisions";
import { getProjectGitStatus } from "../projectFileSearch";
import { filesRoot } from "../projectFilesRoot";
import type { DomainRequest, KernelContext } from "./context";
import { consumeVerifiedCommandDigest } from "./routerGavel";

const AlignHarnessDocsRequestSchema = z.object({
  threadId: z.string().trim().min(1, "请指定要对齐文档的对话 ID"),
});

const READ_ONLY_MODE_RE = /^(?:plan|architect|read[-_]?only)(?:$|[:/])|(?:^|[:/])(?:plan|architect|read[-_]?only)$/i;

function isThreadInReadOnlyOrPlanMode(
  ctx: KernelContext,
  thread: P.ThreadRecord,
  threadId: string,
): boolean {
  const metaState = ctx.engine.meta.read();
  const threadView = ctx.engine.meta.thread(thread, metaState) as P.ThreadRecord & {
    permissionMode?: string | null;
    effectivePermissionMode?: string | null;
  };
  const rawPerm = String((thread as { permissionMode?: unknown }).permissionMode ?? "");
  if (
    rawPerm === "plan" ||
    String(threadView.permissionMode ?? "") === "plan" ||
    String(threadView.effectivePermissionMode ?? "") === "plan"
  ) {
    return true;
  }
  const runtime = metaState.threads[threadId]?.runtime;
  if (isReadOnlyOrPlanMode(runtime)) return true;
  if (runtime?.mode?.currentModeId && READ_ONLY_MODE_RE.test(runtime.mode.currentModeId.trim())) {
    return true;
  }
  const engineWithConfig = ctx.engine as {
    getConfigOptions?: (
      id: string,
    ) => ReadonlyArray<{ id?: string; category?: string; currentValue?: unknown }> | undefined;
  };
  const configLists = [runtime?.configOptions, engineWithConfig.getConfigOptions?.(threadId)];
  for (const list of configLists) {
    if (!Array.isArray(list)) continue;
    for (const opt of list) {
      if (opt?.id !== "mode" && opt?.category !== "mode") continue;
      if (typeof opt.currentValue === "string" && READ_ONLY_MODE_RE.test(opt.currentValue.trim())) {
        return true;
      }
    }
  }
  return false;
}

function buildServerAlignDocsPrompt(params: {
  projectName: string;
  businessFiles: readonly string[];
  ambiguousPaths: readonly string[];
  verifySummary: ReturnType<typeof getProjectHarnessVerifyState>["summary"];
}): string {
  const { projectName, businessFiles, ambiguousPaths, verifySummary } = params;
  const lines: string[] = [
    `请根据以下服务端已核实的事实，同步更新项目「${projectName}」的 docs/harness/*.md 计划、进度与状态文档。`,
    "【严格限制】本回合仅允许修改 docs/harness/ 下的 Markdown 文档（.md），严禁改动业务代码、原型 HTML、报告 JSON 或脚本。",
    "【三不改硬红线】严禁修改老板/本人原话、严禁修改既有验收标准、严禁扩大或篡改授权范围，严禁删除或移走既有总纲/交接/错题本文件。",
    "",
  ];
  if (businessFiles.length > 0) {
    const shown = businessFiles.slice(0, 20).map((f) => `- ${f}`);
    if (businessFiles.length > 20) shown.push(`- ...（其余 ${businessFiles.length - 20} 个改动文件）`);
    lines.push("【本对话已核实触碰的业务文件】", ...shown, "");
  } else {
    lines.push("【本对话已核实触碰的业务文件】", "- 暂无记录到的业务代码改动（请按当前实际状态核对文档）", "");
  }
  if (ambiguousPaths.length > 0) {
    const shownAmbiguous = ambiguousPaths.slice(0, 12).join("、");
    lines.push(
      "【归属待核对提醒】",
      `- 下列路径存在并行修改或归属待核对，请仅记录已确认归属部分，勿误认他人改动：${shownAmbiguous}`,
      "",
    );
  }
  lines.push(
    "【最新验收门禁摘要】",
    `- 状态：${verifySummary.statusLabel}（${verifySummary.overallStatus}）`,
    `- 全量门禁命令：${verifySummary.fullGateCommands} 条`,
    `- 全部已登记命令：${verifySummary.totalCommands} 条（通过 ${verifySummary.passedCommands} / 失败 ${verifySummary.failedCommands} / 过期 ${verifySummary.staleCommands} / 未跑 ${verifySummary.missingCommands}）`,
  );
  if (verifySummary.totalPassedTests !== null) {
    lines.push(
      `- 最近测试统计：通过 ${verifySummary.totalPassedTests}，失败 ${verifySummary.totalFailedTests ?? 0}，跳过 ${verifySummary.totalSkippedTests ?? 0}`,
    );
  }
  if (verifySummary.gaps.length > 0) {
    lines.push(`- 当前缺口：${verifySummary.gaps.slice(0, 4).join("；")}`);
  }
  lines.push("", "请完成文档对齐后简明回报更新了哪些 docs/harness/*.md 文件。");
  return lines.join("\n");
}

function collectProjectPlanOptions(
  ctx: KernelContext,
  project: P.ProjectRecord,
): ResolveProjectHarnessPlanOptions {
  try {
    if (ctx.healthy?.("memory") === false) return {};
    const explicitAliases = ctx.memory
      ? resolveKbProjectCardAliases(ctx.memory, project.name, project.cwd)
      : [];
    const suppressedInboxIds = new AlertStateStore(ctx.dir).suppressedIds();
    const localNodeId = ctx.nodeConfigs?.().find((n) => n.isLocal)?.nodeId;
    const localIdentity = { machineId: ctx.machine.machineId, nodeId: localNodeId };
    const projectFilter = {
      projectName: project.name,
      projectCwd: project.cwd,
      explicitAliases,
    };

    if (typeof ctx.ledger?.resolveOverviewDecisionState === "function") {
      const resolved = ctx.ledger.resolveOverviewDecisionState({
        suppressedInboxIds,
        localIdentity,
      });
      const { items, resolvedDecisionIds } = projectOverviewAwaitingFromResolved(resolved, projectFilter);
      return { overviewAwaiting: items, resolvedDecisionIds };
    }

    if (!ctx.getOverview) return {};
    const overview = ctx.getOverview();
    const ledgerDoc = ctx.memory ? readMorningDecisionsLedgerDoc(ctx.memory) : null;
    const decisionReceipts = ledgerDoc?.receipts ?? {};
    const deferredNotes = ledgerDoc?.deferredNotes ?? {};
    const canExpandSubs = Boolean(
      ctx.memory &&
        typeof ctx.memory.listShelves === "function" &&
        typeof ctx.memory.kbDir === "string",
    );
    const latestCompanion = canExpandSubs ? readLatestFinalizedCompanion(ctx.memory!) : null;

    const { items, resolvedDecisionIds } = resolveProjectOverviewAwaitingState({
      ...projectFilter,
      overviewDecisions: withFinalizedAcceptanceTodos(
        overview.decisions ?? [],
        latestCompanion,
        decisionReceipts,
        localIdentity,
      ),
      decisionReceipts,
      deferredNotes,
      suppressedInboxIds,
      isReceiptActiveForTodo: (ledgerItem, receipt, isAcceptance) =>
        isDecisionReceiptActiveForTodo(ledgerItem, receipt, isAcceptance, latestCompanion),
      hasSplitSubQuestions: latestCompanion
        ? (ledgerItem) => {
            const matching = latestCompanion.featuredDecisions.filter((d) => {
              const clause = cleanDecisionClause(d.subQuestionClause ?? "");
              if (!clause) return false;
              return (
                d.overviewDecisionId === ledgerItem.itemId ||
                (d.locator.projectName === ledgerItem.projectName && ledgerItem.title.includes(clause))
              );
            });
            return matching.length >= 2;
          }
        : undefined,
      expandSubQuestions: canExpandSubs
        ? (ledgerItem) =>
            expandOverviewItemWithCompanionSubQuestions(ctx.memory!, ledgerItem, {
              latestCompanion,
              allReceipts: decisionReceipts,
            })
        : undefined,
    });
    return { overviewAwaiting: items, resolvedDecisionIds };
  } catch (err) {
    console.warn("[projectHarnessRoutes] failed to resolve overview awaiting decisions:", project.projectId, err);
    return {};
  }
}

export async function handleProjectHarnessRoute(
  ctx: KernelContext,
  req: DomainRequest,
  project: P.ProjectRecord,
): Promise<unknown> {
  const { action, sub, rest, url, method, data, signal } = req;

  if (action === "harness-plan") {
    if (!sub && !rest.length && method === "GET") {
      const packet = url.searchParams.get("packet")?.trim();
      if (packet) return readHarnessTaskPacket(project.cwd, packet);
      if (url.searchParams.get("listPackets") === "1") return listHarnessTaskPackets(project.cwd);
      return resolveProjectHarnessPlan(project.cwd, collectProjectPlanOptions(ctx, project));
    }
    if (sub === "promote-idea" && !rest.length && method === "POST") {
      const parsed = PromoteProjectIdeaRequestSchema.parse(data ?? {});
      return promoteIdeaToTodo(project.cwd, parsed, collectProjectPlanOptions(ctx, project));
    }
    if (sub === "align-docs" && !rest.length && method === "POST") {
      if (project.isSystem) throw httpError(400, "系统项目不支持一键对齐文档");
      if (ctx.deleting.has(project.projectId)) throw httpError(409, "Project being deleted");
      const { threadId } = AlignHarnessDocsRequestSchema.parse(data ?? {});
      const thread = ctx.db.thread(threadId);
      if (thread.originKind === "room") throw httpError(404, "Thread not found");
      if (thread.projectId !== project.projectId) throw httpError(400, "对话不属于当前项目");
      if (thread.archived) throw httpError(409, "对话已归档，无法执行文档对齐");
      if (isThreadInReadOnlyOrPlanMode(ctx, thread, threadId)) {
        throw httpError(409, "当前对话处于只读/规划模式，请先切回可写模式再执行文档对齐");
      }

      const touched = ctx.db.touched(threadId);
      const businessFiles = Array.from(
        new Set(
          touched
            .map((t) => t.relPath)
            .filter((rel) => isBusinessFileForCloseout(rel, project.cwd, ctx.dir, project.projectId)),
        ),
      );
      const attribution = readThreadAttribution(ctx.dir, threadId);
      const ambiguousPaths = attribution?.ambiguousPaths ?? [];
      const verifyState = getProjectHarnessVerifyState(ctx.dir, project.projectId, project.cwd);
      const prompt = buildServerAlignDocsPrompt({
        projectName: project.name,
        businessFiles,
        ambiguousPaths,
        verifySummary: verifyState.summary,
      });
      const trace = extractTraceHeaders(req.headers);
      return ctx.engine.sendMessage(
        threadId,
        {
          requestId: randomUUID(),
          text: prompt,
          creationSource: "user",
          createdBy: "harness_align_docs",
        },
        false,
        undefined,
        trace,
      );
    }
    throw httpError(404, "Not found");
  }

  if (action === "harness-verify") {
    if (!sub && !rest.length && method === "GET") {
      return getProjectHarnessVerifyState(ctx.dir, project.projectId, project.cwd);
    }
    if (sub === "commands" && !rest.length && method === "POST") {
      return createProjectVerifyCommand(ctx.dir, project.projectId, project.cwd, data ?? {});
    }
    if (sub === "commands" && rest.length === 1 && method === "PATCH") {
      const commandId = decodeURIComponent(rest[0]!);
      return updateProjectVerifyCommand(ctx.dir, project.projectId, project.cwd, commandId, data ?? {});
    }
    if (sub === "commands" && rest.length === 1 && method === "DELETE") {
      const commandId = decodeURIComponent(rest[0]!);
      return deleteProjectVerifyCommand(ctx.dir, project.projectId, project.cwd, commandId);
    }
    if (sub === "run" && !rest.length && method === "POST") {
      const parsed = RunProjectVerifyRequestSchema.parse(data ?? {});
      const expectedCommandDigest =
        data && typeof data === "object" ? consumeVerifiedCommandDigest(data) : undefined;
      return runProjectVerifyCommand(ctx.dir, project.projectId, project.cwd, parsed, {
        expectedCommandDigest,
        signal,
      });
    }
    if (sub === "logs" && rest.length === 1 && method === "GET") {
      const runId = decodeURIComponent(rest[0]!);
      return readProjectVerifyLog(ctx.dir, project.projectId, runId);
    }
    throw httpError(404, "Not found");
  }

  if (action === "harness-template") {
    if (sub === "preview" && !rest.length && method === "POST") {
      return previewProjectHarnessTemplate(ctx.dir, project, {
        ...(data && typeof data === "object" ? data : {}),
        projectId: project.projectId,
      });
    }
    if (sub === "apply" && !rest.length && method === "POST") {
      return applyProjectHarnessTemplate(ctx.dir, project, data ?? {});
    }
    if (sub === "bind" && !rest.length && method === "POST") {
      const parsed = BindHarnessTemplateRequestSchema.parse(data ?? {});
      const alignment = bindProjectHarnessTemplate(ctx.dir, project, parsed);
      return { projectId: project.projectId, alignment };
    }
    throw httpError(404, "Not found");
  }

  if (action === "git-info" && !sub && !rest.length && method === "GET") {
    return projectGitInfo(project.cwd);
  }
  if (action === "git-status" && !sub && !rest.length && method === "GET") {
    return getProjectGitStatus(filesRoot(ctx, project.projectId, url.searchParams.get("threadId")));
  }
  if (action === "attachments" && !sub && !rest.length && method === "POST") {
    const { fileName: originalName, mimeType, contentBase64, threadId } = P.UploadAttachmentRequest.parse(data);
    const fileName = originalName.replaceAll(" ", "") === "" ? "attachment" : originalName;
    if (
      !/^[\p{L}\p{M}\p{N} _.()@+\[\]#,~-]+$/u.test(fileName) ||
      /[\u0000-\u001f\u007f]/.test(fileName) ||
      fileName.includes("..") ||
      Buffer.byteLength(fileName) > 218
    ) {
      throw httpError(403, "Invalid attachment name");
    }
    if (contentBase64.length > MAX_RAW_IMAGE_DATA_CHARS) throw httpError(413, "Attachment too large");
    const bytes = Buffer.from(contentBase64, "base64");
    if (bytes.length > 10 * 1024 * 1024) throw httpError(413, "Attachment too large");
    const savedName = randomUUID() + "-" + fileName;
    const targetCwd = (() => {
      if (!threadId) return project.cwd;
      if (ctx.db.thread(threadId).projectId !== project.projectId) throw httpError(400, "对话不属于此项目");
      return effectiveThreadCwd(project.cwd, ctx.engine.meta.requireReadable().threads[threadId]?.worktree);
    })();
    const written = writeVerifiedAttachmentFile(targetCwd, savedName, bytes);
    return {
      relPath: written.relPath,
      sizeBytes: written.sizeBytes,
      mimeType: mimeType || "application/octet-stream",
    };
  }
  if (action === "active-threads" && !sub && !rest.length && method === "GET") {
    const state = ctx.engine.meta.read();
    return ctx.db
      .threads()
      .filter(
        (t) =>
          t.projectId === project.projectId &&
          t.originKind !== "room" &&
          !t.archived &&
          ctx.engine.isActiveForProject(t, state),
      )
      .map((t) => ctx.engine.meta.thread(t, state));
  }

  throw httpError(404, "Not found");
}

export async function handleHarnessSectionRoute(
  ctx: KernelContext,
  req: DomainRequest,
): Promise<unknown> {
  const { id, action, sub, rest, method, data } = req;
  if (sub || rest.length) throw httpError(404, "Not found");

  if (id === "templates" && !action && method === "GET") {
    return listHarnessTemplates(ctx.dir);
  }
  if (id === "templates" && action === "clone" && method === "POST") {
    const sourceProjectId = typeof data?.sourceProjectId === "string" ? data.sourceProjectId.trim() : "";
    if (!sourceProjectId) throw httpError(400, "请指定要克隆的源项目 ID");
    const project = ctx.db.project(sourceProjectId);
    return cloneHarnessTemplateFromProject(ctx.dir, project, data ?? {});
  }
  if (id === "projects" && !action && method === "GET") {
    return listHarnessProjectAlignments(ctx.dir, ctx.db.projects());
  }
  if (id === "inspect-dir" && !action && method === "POST") {
    const parsed = InspectHarnessDirRequestSchema.parse(data ?? {});
    return inspectHarnessDirectory(ctx.dir, ctx.db.projects(), parsed);
  }
  throw httpError(404, "Not found");
}
