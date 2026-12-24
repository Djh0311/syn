import fs from "node:fs";
import {
  DistillMaterialItem,
  DistillSuggestedTarget,
  type ResolveDistillItemRequest,
  type ResolveDistillItemResponse,
} from "../../shared/protocol";
import { httpError } from "../db";
import { checkSecrets } from "../../shared/redaction";
import { hashContent, KbReadOnlyError, READ_ONLY_KB_MESSAGE } from "./markdownStore";
import {
  assessDistillRisk,
  assessKbWrite,
  DISTILL_PROJECT_CARD_MAX_CHARS,
  DISTILL_RECEIPT_MARKER,
  isForbiddenDistillTargetPath,
  normalizeTargetRelPath,
  upsertKbDocumentContent,
  type ApplyDistillItemResult,
  type DistillApplyDeps,
  type DistillRiskAssessment,
  type DistillRiskInput,
  type KbWriteAssessment,
} from "./distillApplyMarkdown";
import {
  buildDistillDigest,
  findAllLocalDistillItems,
  findDistillItem,
  isMoreRecentLocatedItem,
  needsDistillResolveGavel,
  renderV2DistillSections,
  syncResolvedItemAcrossDocs,
  updateDistillDocWithItems,
} from "./distillApplyReceipts";

export {
  assessDistillRisk,
  assessKbWrite,
  buildDistillDigest,
  DISTILL_PROJECT_CARD_MAX_CHARS,
  DISTILL_RECEIPT_MARKER,
  findDistillItem,
  isForbiddenDistillTargetPath,
  needsDistillResolveGavel,
  normalizeTargetRelPath,
  renderV2DistillSections,
  upsertKbDocumentContent,
  type ApplyDistillItemResult,
  type DistillApplyDeps,
  type DistillRiskAssessment,
  type DistillRiskInput,
  type KbWriteAssessment,
};

function resolveLocalMachineMatch(machine: string, localMachine?: string): boolean {
  const m = machine.trim().toLowerCase();
  if (!m) return false;
  if (["local", "localhost", "本机"].includes(m)) return true;
  if (!localMachine) return true;
  return m === localMachine.trim().toLowerCase();
}

/** Apply a single distill material item inside a write transaction and flush primary KB state. */
export async function applyDistillMaterialItem(
  item: Pick<
    DistillMaterialItem,
    "itemId" | "threadId" | "projectId" | "projectName" | "kind" | "title" | "detail" | "proposedContent" | "reason" | "suggestedTarget"
  >,
  deps: DistillApplyDeps,
  opts?: {
    by?: string;
    targetOverride?: DistillSuggestedTarget;
    proposedContent?: string;
    approvedProfile?: boolean;
  },
): Promise<ApplyDistillItemResult> {
  const run = async () => {
    const res = await applyDistillMaterialItemInner(item, deps, opts);
    await deps.store.flushPending?.();
    return res;
  };
  return deps.store.runWriteTransaction ? deps.store.runWriteTransaction(run) : run();
}

async function applyDistillMaterialItemInner(
  item: Pick<
    DistillMaterialItem,
    "itemId" | "threadId" | "projectId" | "projectName" | "kind" | "title" | "detail" | "proposedContent" | "reason" | "suggestedTarget"
  >,
  deps: DistillApplyDeps,
  opts?: {
    by?: string;
    targetOverride?: DistillSuggestedTarget;
    proposedContent?: string;
    approvedProfile?: boolean;
  },
): Promise<ApplyDistillItemResult> {
  const target = opts?.targetOverride ?? item.suggestedTarget;
  const proposedContent = (opts?.proposedContent ?? item.proposedContent).trim();
  const by = opts?.by ?? "automation";
  const summaryPrefix = by === "user" ? "用户确认沉淀：" : "自动沉淀：";
  const summary = `${summaryPrefix}${item.title}`.slice(0, 120);

  if (!proposedContent) {
    throw httpError(400, "待写入的沉淀内容为空");
  }

  if (target.kind === "kb") {
    const kbAssessment = assessKbWrite(target.relPath, target.section, proposedContent, deps.store, target.mode);
    if (kbAssessment.forbidden) {
      throw httpError(403, kbAssessment.reason ?? `受保护文档 ${kbAssessment.targetPath} 禁止直接写入`);
    }
    const relPath = kbAssessment.targetPath;
    if (deps.store.getWriteMode() === "read-only") {
      throw new KbReadOnlyError(READ_ONLY_KB_MESSAGE);
    }
    if (by === "automation" && (kbAssessment.requiresGavel || kbAssessment.needsConfirmation)) {
      throw httpError(403, kbAssessment.reason ?? `文档 ${relPath} 需人工确认或落槌审批，禁止自动写入`);
    }
    if (kbAssessment.requiresGavel && !opts?.approvedProfile) {
      throw httpError(428, kbAssessment.reason ?? "修改受保护规矩或档案需落槌审批");
    }

    if (relPath.toLowerCase() === "我是谁.md") {
      if (!checkSecrets(proposedContent).ok) {
        throw httpError(400, "内容含密钥，无法写回");
      }
      const nextContent = proposedContent.trimStart().startsWith("# ")
        ? proposedContent.endsWith("\n")
          ? proposedContent
          : `${proposedContent}\n`
        : upsertKbDocumentContent(deps.store.readOptional(relPath), relPath, target.section, proposedContent, target.mode);
      const change = deps.store.applyBatchChanges(
        [{ relPath, content: nextContent }],
        { by: opts?.by ?? "user", summary },
        Boolean(opts?.approvedProfile),
      );
      return {
        changeId: change.changeId,
        ...(change.kbSync ? { kbSync: change.kbSync } : {}),
      };
    }

    if (!checkSecrets(proposedContent).ok) {
      throw httpError(400, "内容含密钥，无法写回");
    }

    const prev = deps.store.readOptional(relPath);
    const nextContent = upsertKbDocumentContent(prev, relPath, target.section, proposedContent, target.mode);
    if (prev !== null && nextContent === prev) {
      return {
        ...(deps.store.lastSyncResult ? { kbSync: deps.store.lastSyncResult } : {}),
      };
    }
    const change = deps.store.applyBatchChanges(
      [
        {
          relPath,
          content: nextContent,
          ...(prev !== null ? { expectedFileHash: hashContent(prev) } : {}),
        },
      ],
      { by, summary },
      Boolean(opts?.approvedProfile),
    );
    return {
      changeId: change.changeId,
      ...(change.kbSync ? { kbSync: change.kbSync } : {}),
    };
  }

  if (target.kind === "workflow") {
    if (!deps.workflows) {
      throw httpError(500, "WorkflowStore 未配置，无法写入工作流");
    }
    if (deps.store.getWriteMode() === "read-only") {
      throw new KbReadOnlyError(READ_ONLY_KB_MESSAGE);
    }
    if (!checkSecrets(proposedContent).ok) {
      throw httpError(400, "工作流不可包含密文、密码、Token 或卡号");
    }
    if (by === "automation") {
      throw httpError(
        403,
        target.action === "update"
          ? "更新既有通用工作流需用户确认，禁止自动覆盖"
          : "新建通用工作流需用户确认，禁止静默自动应用",
      );
    }
    const existingList = deps.workflows.listWorkflows().items;
    if (target.action === "update") {
      if (!target.workflowId) {
        throw httpError(404, `缺少待更新工作流 ID，禁止按同名标题盲改：${target.workflowTitle}`);
      }
      const found = existingList.find((w) => w.id === target.workflowId);
      if (!found) {
        throw httpError(404, `未找到指定 ID 的工作流（${target.workflowId}），已中止更新以避免误改同名工作流`);
      }
      if (found.readonly || found.scope === "project") {
        throw httpError(403, "项目工作流为只读，请在项目目录维护");
      }
      if (!opts?.approvedProfile) {
        throw httpError(428, "修改通用工作流需落槌审批");
      }
      const res = deps.workflows.updateWorkflow(
        found.id,
        {
          title: target.workflowTitle,
          body: proposedContent,
          ...(found.source.trim() ? {} : { source: `对话沉淀 ${item.threadId.slice(0, 8)}` }),
        },
        { by },
      );
      return {
        workflowId: found.id,
        ...(res.kbSync ? { kbSync: res.kbSync } : {}),
      };
    }

    if (!opts?.approvedProfile) {
      throw httpError(428, "新建通用工作流需落槌审批");
    }
    const res = deps.workflows.createWorkflow(
      {
        title: target.workflowTitle,
        body: proposedContent,
        source: `对话沉淀 ${item.threadId.slice(0, 8)}`,
      },
      { by },
    );
    const created = res.items.find((w) => w.scope !== "project" && w.title === target.workflowTitle);
    return {
      ...(created ? { workflowId: created.id } : {}),
      ...(res.kbSync ? { kbSync: res.kbSync } : {}),
    };
  }

  // target.kind === "tool_or_service"
  const result: ApplyDistillItemResult = {};
  const isUserConfirmed = by === "user";
  const mirrorLine = `- [${target.subKind === "tool" ? "工具" : "远端服务"}] ${target.name}（${target.machine}）：${item.detail}`;
  let mirrorTargetPath: string | undefined;

  if (target.kbMirrorPath) {
    const mirrorAssessment = assessKbWrite(target.kbMirrorPath, undefined, mirrorLine, deps.store, "append_bullet");
    if (mirrorAssessment.forbidden) {
      throw httpError(403, mirrorAssessment.reason ?? `镜像文档 ${mirrorAssessment.targetPath} 属受保护路径，禁止写入`);
    }
    if (by === "automation" && (mirrorAssessment.requiresGavel || mirrorAssessment.needsConfirmation)) {
      throw httpError(403, mirrorAssessment.reason ?? `镜像文档 ${mirrorAssessment.targetPath} 需人工确认或落槌审批，禁止自动写入`);
    }
    if (mirrorAssessment.requiresGavel && !opts?.approvedProfile) {
      throw httpError(428, mirrorAssessment.reason ?? `镜像写入 ${mirrorAssessment.targetPath} 需落槌审批`);
    }
    if (!checkSecrets(proposedContent).ok || !checkSecrets(mirrorLine).ok) {
      throw httpError(400, "内容含密钥，无法写回");
    }
    mirrorTargetPath = mirrorAssessment.targetPath;
  }

  if (target.subKind === "tool" && isUserConfirmed && resolveLocalMachineMatch(target.machine, deps.localMachine)) {
    const cmd = target.command?.trim();
    const cwd = target.cwd?.trim();
    const hasValidLocalCwd = Boolean(cwd && fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory());
    if (!cmd) {
      result.note = "未自动登记工具箱：缺少可执行命令，已保留在能力目录候选";
    } else if (!cwd || !hasValidLocalCwd) {
      result.note = cwd
        ? `未自动登记工具箱：目录不存在（${cwd}），已保留在能力目录候选`
        : "未自动登记工具箱：缺少工作目录，已保留在能力目录候选";
    } else if (!deps.toolbox) {
      result.note = "未自动登记工具箱：工具箱未就绪，已保留在能力目录候选";
    } else {
      try {
        const created = deps.toolbox.create({
          name: target.name,
          purpose: item.detail,
          kind: target.toolKind ?? "oneshot",
          command: cmd,
          cwd,
          projectId: item.projectId,
        });
        result.toolId = created.toolId;
      } catch (err) {
        if ((err as { status?: number })?.status === 404) {
          try {
            const created = deps.toolbox.create({
              name: target.name,
              purpose: item.detail,
              kind: target.toolKind ?? "oneshot",
              command: cmd,
              cwd,
            });
            result.toolId = created.toolId;
          } catch (retryErr) {
            const reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
            result.note = `未自动登记工具箱：${reason}，已保留在能力目录候选`;
          }
        } else {
          const reason = err instanceof Error ? err.message : String(err);
          result.note = `未自动登记工具箱：${reason}，已保留在能力目录候选`;
        }
      }
    }
  }

  if (mirrorTargetPath && deps.store.getWriteMode() !== "read-only") {
    const prev = deps.store.readOptional(mirrorTargetPath);
    const nextContent = upsertKbDocumentContent(prev, mirrorTargetPath, undefined, mirrorLine, "append_bullet");
    if (prev === null || nextContent !== prev) {
      const change = deps.store.applyBatchChanges(
        [
          {
            relPath: mirrorTargetPath,
            content: nextContent,
            ...(prev !== null ? { expectedFileHash: hashContent(prev) } : {}),
          },
        ],
        { by, summary },
        Boolean(opts?.approvedProfile),
      );
      result.changeId = change.changeId;
      if (change.kbSync) result.kbSync = change.kbSync;
    }
  }

  return result;
}

/** Confirm or ignore a pending distill material item and sync the resolution across local distill docs. */
export async function resolveDistillMaterialItem(
  itemId: string,
  req: ResolveDistillItemRequest,
  deps: DistillApplyDeps,
): Promise<ResolveDistillItemResponse> {
  const allMatches = findAllLocalDistillItems(itemId, deps.store);
  if (!allMatches.length) {
    throw httpError(404, `未找到对应的沉淀候选条目：${itemId}`);
  }
  let located = allMatches[0];
  for (let i = 1; i < allMatches.length; i++) {
    if (isMoreRecentLocatedItem(allMatches[i], located)) {
      located = allMatches[i];
    }
  }
  const { doc, items, index, item } = located;
  const currentStatus = item.resolution.status;

  if (req.action === "confirm" && (currentStatus === "confirmed" || currentStatus === "auto_applied")) {
    syncResolvedItemAcrossDocs(allMatches, doc.relPath, item, deps.store);
    return { ok: true, item, alreadyResolved: true };
  }
  if (req.action === "ignore" && currentStatus === "ignored") {
    syncResolvedItemAcrossDocs(allMatches, doc.relPath, item, deps.store);
    return { ok: true, item, alreadyResolved: true };
  }
  if (req.action === "ignore" && (currentStatus === "confirmed" || currentStatus === "auto_applied")) {
    throw httpError(409, "该沉淀条目已落盘，不可直接忽略；请通过晨报或历史记录撤销");
  }

  const nowIso = new Date().toISOString();

  if (req.action === "ignore") {
    const updatedItem: DistillMaterialItem = {
      ...item,
      docRelPath: doc.relPath,
      needsConfirmation: false,
      resolution: {
        ...item.resolution,
        status: "ignored",
        updatedAt: nowIso,
        ...(req.note ? { note: req.note } : {}),
      },
    };
    const nextItems = [...items];
    nextItems[index] = updatedItem;
    const nextContent = updateDistillDocWithItems(doc.content, nextItems);
    deps.store.saveLocalDistillDoc(doc.fileName, nextContent);
    syncResolvedItemAcrossDocs(allMatches, doc.relPath, updatedItem, deps.store);
    return { ok: true, item: updatedItem };
  }

  // req.action === "confirm"
  const effectiveTarget = req.targetOverride ?? item.suggestedTarget;
  const effectiveContent = req.proposedContent ?? item.proposedContent;

  const applied = await applyDistillMaterialItem(
    {
      ...item,
      suggestedTarget: effectiveTarget,
      proposedContent: effectiveContent,
    },
    deps,
    {
      by: "user",
      targetOverride: effectiveTarget,
      proposedContent: effectiveContent,
      approvedProfile: Boolean(req.gavelToken),
    },
  );

  const combinedNote = [req.note, applied.note].filter(Boolean).join("；") || undefined;
  const updatedItem: DistillMaterialItem = {
    ...item,
    docRelPath: doc.relPath,
    proposedContent: effectiveContent,
    suggestedTarget: effectiveTarget,
    needsConfirmation: false,
    resolution: {
      status: "confirmed",
      updatedAt: nowIso,
      appliedTarget: effectiveTarget,
      ...(applied.changeId ? { changeId: applied.changeId } : {}),
      ...(applied.proposalId ? { proposalId: applied.proposalId } : {}),
      ...(applied.workflowId ? { workflowId: applied.workflowId } : {}),
      ...(applied.toolId ? { toolId: applied.toolId } : {}),
      ...(combinedNote ? { note: combinedNote } : {}),
    },
  };

  const nextItems = [...items];
  nextItems[index] = updatedItem;
  const nextContent = updateDistillDocWithItems(doc.content, nextItems);
  deps.store.saveLocalDistillDoc(doc.fileName, nextContent);
  syncResolvedItemAcrossDocs(allMatches, doc.relPath, updatedItem, deps.store);

  return {
    ok: true,
    item: updatedItem,
    ...(applied.changeId ? { changeId: applied.changeId } : {}),
    ...(applied.workflowId ? { workflowId: applied.workflowId } : {}),
    ...(applied.toolId ? { toolId: applied.toolId } : {}),
    ...(applied.proposalId ? { proposalId: applied.proposalId } : {}),
    ...(applied.kbSync ? { kbSync: applied.kbSync } : {}),
  };
}
