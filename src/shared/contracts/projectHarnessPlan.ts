import { z } from "zod";

export const ProjectTodoStatusSchema = z.enum(["todo", "in_progress", "pending_verify", "done"]);
export type ProjectTodoStatus = z.infer<typeof ProjectTodoStatusSchema>;

export const ProjectWaitingKindSchema = z.enum(["decision", "verify"]);
export type ProjectWaitingKind = z.infer<typeof ProjectWaitingKindSchema>;

export const ProjectItemAuthorKindSchema = z.enum(["human", "ai"]);
export type ProjectItemAuthorKind = z.infer<typeof ProjectItemAuthorKindSchema>;

export const ProjectIdeaChannelSchema = z.enum([
  "quote",
  "clip",
  "briefing",
  "room_pending",
  "room_suggest",
  "other",
]);
export type ProjectIdeaChannel = z.infer<typeof ProjectIdeaChannelSchema>;

export const ProjectSourceLinkSchema = z.object({
  label: z.string(),
  href: z.string(),
  resolvedRelPath: z.string().nullable().optional(),
  anchor: z.string().nullable().optional(),
});
export type ProjectSourceLink = z.infer<typeof ProjectSourceLinkSchema>;

export const ProjectTodoItemSchema = z.object({
  itemId: z.string(),
  status: ProjectTodoStatusSchema,
  title: z.string(),
  waitingKind: ProjectWaitingKindSchema.nullable(),
  waitingLabel: z.string().nullable(),
  authorKind: ProjectItemAuthorKindSchema.nullable(),
  source: ProjectSourceLinkSchema.nullable(),
  date: z.string().nullable(),
  decisionId: z.string().nullable(),
  discussionRef: z.string().nullable(),
  tags: z.array(z.string()),
  rawLine: z.string(),
  lineNumber: z.int().positive(),
});
export type ProjectTodoItem = z.infer<typeof ProjectTodoItemSchema>;

export const ProjectIdeaItemSchema = z.object({
  itemId: z.string(),
  date: z.string().nullable(),
  authorKind: ProjectItemAuthorKindSchema,
  channel: ProjectIdeaChannelSchema.nullable(),
  channelLabel: z.string().nullable(),
  title: z.string(),
  source: ProjectSourceLinkSchema.nullable(),
  discussionRef: z.string().nullable(),
  tags: z.array(z.string()),
  rawLine: z.string(),
  lineNumber: z.int().positive(),
});
export type ProjectIdeaItem = z.infer<typeof ProjectIdeaItemSchema>;

export const MistakeEntrySchema = z.object({
  heading: z.string(),
  date: z.string().nullable(),
  sortDayKey: z.number(),
  summary: z.string(),
  lineNumber: z.int().positive(),
});
export type MistakeEntry = z.infer<typeof MistakeEntrySchema>;

export const PlanConflictSchema = z.object({
  code: z.enum([
    "missing_target",
    "missing_anchor",
    "duplicate_anchor",
    "ambiguous_stage",
    "leaf_plan_mismatch",
    "parallel_leaves_conflict",
  ]),
  message: z.string(),
  sources: z.array(z.string()),
});
export type PlanConflict = z.infer<typeof PlanConflictSchema>;

export const HarnessTaskPacketSummarySchema = z.object({
  relPath: z.string(),
  category: z.enum(["leaf", "done", "stage", "handoff", "next"]),
  title: z.string(),
  linkedThreadId: z.string().nullable(),
});
export type HarnessTaskPacketSummary = z.infer<typeof HarnessTaskPacketSummarySchema>;

export const HarnessTaskPacketDetailSchema = HarnessTaskPacketSummarySchema.extend({
  content: z.string(),
  links: z.array(ProjectSourceLinkSchema),
});
export type HarnessTaskPacketDetail = z.infer<typeof HarnessTaskPacketDetailSchema>;

export const ProjectAwaitingDecisionItemSchema = z.object({
  decisionId: z.string(),
  inboxItemId: z.string().nullable().optional(),
  title: z.string(),
  waitingKind: ProjectWaitingKindSchema,
  waitingLabel: z.string(),
  origin: z.enum(["overview_md", "plan_md", "both"]),
  source: ProjectSourceLinkSchema.nullable().optional(),
});
export type ProjectAwaitingDecisionItem = z.infer<typeof ProjectAwaitingDecisionItemSchema>;

export const ProjectHarnessPlanResolutionSchema = z.object({
  status: z.enum(["ok", "needs_check", "absent"]),
  entryPlanRelPath: z.string().nullable(),
  masterPlan: z
    .object({
      relPath: z.string(),
      anchor: z.string().nullable(),
      title: z.string(),
      sectionHeading: z.string().nullable(),
      scopeSummary: z.string(),
    })
    .nullable(),
  currentStage: z.string().nullable(),
  activeLeaves: z.array(HarnessTaskPacketSummarySchema),
  todos: z.array(ProjectTodoItemSchema),
  ideas: z.array(ProjectIdeaItemSchema),
  recentMistakes: z.array(MistakeEntrySchema),
  conflicts: z.array(PlanConflictSchema),
  lastUpdatedAt: z.string().nullable().optional(),
  lastUpdatedRelPath: z.string().nullable().optional(),
  lastUpdatedLabel: z.string().nullable().optional(),
  latestHandoffRelPath: z.string().nullable().optional(),
  awaitingDecisions: z.array(ProjectAwaitingDecisionItemSchema).optional(),
});
export type ProjectHarnessPlanResolution = z.infer<typeof ProjectHarnessPlanResolutionSchema>;

export const PromoteProjectIdeaRequestSchema = z.object({
  ideaItemId: z.string().min(1),
  rawLine: z.string().optional(),
});
export type PromoteProjectIdeaRequest = z.infer<typeof PromoteProjectIdeaRequestSchema>;

export const PromoteProjectIdeaResponseSchema = z.object({
  promoted: z.boolean(),
  deduplicated: z.boolean(),
  todoLine: z.string().nullable(),
  plan: ProjectHarnessPlanResolutionSchema,
});
export type PromoteProjectIdeaResponse = z.infer<typeof PromoteProjectIdeaResponseSchema>;

function normalizePosixRelSegments(rawPath: string): string | null {
  const parts = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Shared single-source-of-truth canonicalizer for `<relPath>#item-<8hex>` discussion references
 * across kernel (`projectPlanReader` / `projectPlanWriter`) and renderer (`projectPanelUtils`).
 * Collapses POSIX dot segments (`x/../a.md` -> `a.md`), strips leading `docs/harness/` prefix,
 * preserves filename case (`a.md` vs `A.md`), and lowercases `#item-<8hex>`.
 */
export function normalizeCanonicalDiscussionRef(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  const m = /(?:^|[\s()[\]<>])([^\s#()[\]<>]+?\.md)#(item-[0-9a-f]{8})(?:$|[\s()[\]<>])/i.exec(trimmed);
  if (!m?.[1] || !m[2]) return null;
  let pathPart = normalizePosixRelSegments(m[1]);
  if (!pathPart) return null;
  if (pathPart.startsWith("docs/harness/")) {
    pathPart = pathPart.slice("docs/harness/".length);
  }
  return `${pathPart}#${m[2].toLowerCase()}`;
}

export function extractCanonicalDiscussionRef(
  item: {
    discussionRef?: string | null;
    source?: Pick<ProjectSourceLink, "href" | "resolvedRelPath" | "anchor"> | null;
  },
): string | null {
  const fromRef = normalizeCanonicalDiscussionRef(item.discussionRef);
  if (fromRef) return fromRef;
  const fromHref = normalizeCanonicalDiscussionRef(item.source?.href);
  if (fromHref) return fromHref;
  const anchor = item.source?.anchor?.trim().replace(/^#/, "");
  const relCandidate = item.source?.resolvedRelPath ?? item.source?.href?.split("#")[0];
  if (relCandidate && anchor && /^item-[0-9a-f]{8}$/i.test(anchor)) {
    return normalizeCanonicalDiscussionRef(`${relCandidate}#${anchor}`);
  }
  return null;
}
