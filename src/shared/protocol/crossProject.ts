import { z } from "zod";

export const ProjectToolsDeclaration = z.object({
  docRelPath: z.string().min(1).max(240).optional(),
  roots: z.array(z.string().min(1).max(240)).max(32).default([]),
  include: z.array(z.string().min(1).max(160)).max(64).optional(),
  exclude: z.array(z.string().min(1).max(160)).max(64).optional(),
});
export type ProjectToolsDeclaration = z.infer<typeof ProjectToolsDeclaration>;

export const CrossProjectQuestion = z.enum(["active_work", "projects", "tools", "automations"]);
export type CrossProjectQuestion = z.infer<typeof CrossProjectQuestion>;

export const CrossProjectOverviewQuery = z.object({
  questions: z.array(CrossProjectQuestion).min(1).max(4).optional(),
  depth: z.enum(["summary", "detail"]).default("summary"),
  projectId: z.string().min(1).optional(),
  machineId: z.string().min(1).optional(),
  includeArchived: z.boolean().default(false),
  includeRemoteNodes: z.boolean().default(true),
});
export type CrossProjectOverviewQuery = z.infer<typeof CrossProjectOverviewQuery>;

export const CrossProjectDegradedSource = z.object({
  source: z.string(),
  nodeId: z.string().optional(),
  machineId: z.string().optional(),
  reason: z.string(),
});
export type CrossProjectDegradedSource = z.infer<typeof CrossProjectDegradedSource>;

export const CrossProjectSubagentItem = z.object({
  threadId: z.string(),
  parentThreadId: z.string(),
  title: z.string(),
  status: z.string(),
  entryId: z.string().optional(),
  modelId: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  lastActivityAt: z.string().optional(),
});
export type CrossProjectSubagentItem = z.infer<typeof CrossProjectSubagentItem>;

export const CrossProjectActiveWorkItem = z.object({
  nodeId: z.string(),
  machineId: z.string(),
  machineLabel: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  threadId: z.string(),
  title: z.string(),
  status: z.string(),
  backgroundWaiting: z.boolean().default(false),
  errorMessage: z.string().nullable().optional(),
  lastActivityAt: z.string().optional(),
  subagents: z.array(CrossProjectSubagentItem).default([]),
});
export type CrossProjectActiveWorkItem = z.infer<typeof CrossProjectActiveWorkItem>;

export const CrossProjectStatusItem = z.object({
  nodeId: z.string(),
  machineId: z.string(),
  machineLabel: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  cwd: z.string(),
  archived: z.boolean(),
  projectKind: z.enum(["software", "non_software", "unknown"]),
  lastActivityAt: z.string().nullable(),
  activeThreadCount: z.number().int().nonnegative(),
  errorThreadCount: z.number().int().nonnegative(),
  planRelPath: z.string().nullable().optional(),
  currentStage: z.string().nullable().optional(),
  latestHandoffRelPath: z.string().nullable().optional(),
  deliverableEntryRelPath: z.string().nullable().optional(),
  deliverableCandidates: z.array(z.string()).optional(),
  toolsDocRelPath: z.string().nullable().optional(),
});
export type CrossProjectStatusItem = z.infer<typeof CrossProjectStatusItem>;

export const CrossProjectToolItem = z.object({
  originKey: z.string().optional(),
  nodeId: z.string(),
  machineId: z.string(),
  machineLabel: z.string(),
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  source: z.enum(["toolbox", "project_doc", "skill", "workflow", "kernel"]),
  toolKey: z.string(),
  title: z.string(),
  description: z.string(),
  callable: z.boolean(),
  available: z.boolean(),
  unavailableReason: z.string().optional(),
  docRelPath: z.string().optional(),
  entryRelPath: z.string().optional(),
  promotedTo: z.string().optional(),
  recentEvidenceStatus: z.enum(["observed", "unknown"]),
  lastRunAt: z.string().nullable().optional(),
  lastExitCode: z.number().int().nullable().optional(),
  evidenceRef: z.string().optional(),
});
export type CrossProjectToolItem = z.infer<typeof CrossProjectToolItem>;

export const CrossProjectAutomationItem = z.object({
  nodeId: z.string(),
  machineId: z.string(),
  machineLabel: z.string(),
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  source: z.enum(["schedule", "declared_doc"]),
  automationId: z.string(),
  name: z.string(),
  enabled: z.boolean().optional(),
  cronText: z.string().optional(),
  lastRunAt: z.string().nullable().optional(),
  lastOutcome: z.string().nullable().optional(),
  openIssueCount: z.number().int().nonnegative().default(0),
  openIssueSummary: z.string().optional(),
  expectedArtifactPath: z.string().optional(),
  artifactHealth: z.enum(["ok", "missing", "stale", "unknown"]).default("unknown"),
  artifactObservedAt: z.string().nullable().optional(),
  artifactDetail: z.string().optional(),
});
export type CrossProjectAutomationItem = z.infer<typeof CrossProjectAutomationItem>;

export const CrossProjectOverviewResponse = z.object({
  generatedAt: z.string(),
  localNodeId: z.string(),
  localMachineId: z.string(),
  localMachineLabel: z.string(),
  depth: z.enum(["summary", "detail"]),
  questions: z.array(CrossProjectQuestion),
  degradedSources: z.array(CrossProjectDegradedSource).default([]),
  activeWork: z
    .object({
      totalActiveMain: z.number().int().nonnegative(),
      totalSubagents: z.number().int().nonnegative(),
      totalErrorSubagents: z.number().int().nonnegative(),
      items: z.array(CrossProjectActiveWorkItem),
    })
    .optional(),
  projects: z
    .object({
      total: z.number().int().nonnegative(),
      activeCount: z.number().int().nonnegative(),
      items: z.array(CrossProjectStatusItem),
    })
    .optional(),
  tools: z
    .object({
      total: z.number().int().nonnegative(),
      toolboxCount: z.number().int().nonnegative(),
      projectDocCount: z.number().int().nonnegative(),
      items: z.array(CrossProjectToolItem),
    })
    .optional(),
  automations: z
    .object({
      total: z.number().int().nonnegative(),
      unhealthyCount: z.number().int().nonnegative(),
      items: z.array(CrossProjectAutomationItem),
    })
    .optional(),
});
export type CrossProjectOverviewResponse = z.infer<typeof CrossProjectOverviewResponse>;
