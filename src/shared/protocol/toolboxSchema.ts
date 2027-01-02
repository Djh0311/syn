import { z } from "zod";
import { GavelCategory } from "./governance";

export const ToolParamType = z.enum(["string", "number", "boolean", "enum", "path"]);
export type ToolParamType = z.infer<typeof ToolParamType>;

export const ToolParamSpec = z
  .object({
    type: ToolParamType,
    required: z.boolean().optional(),
    description: z.string().max(240).optional(),
    enumValues: z.array(z.string().min(1).max(120)).min(1).max(64).optional(),
    pattern: z.string().min(1).max(200).optional(),
    maxLength: z.number().int().min(1).max(4096).optional(),
    allowedRoots: z.array(z.string().min(1).max(512)).max(16).optional(),
    flag: z
      .string()
      .regex(/^-{1,2}[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
      .optional(),
    positional: z.boolean().optional(),
    order: z.number().int().min(0).max(100).optional(),
  })
  .superRefine((spec, ctx) => {
    if (spec.type === "enum" && (!spec.enumValues || spec.enumValues.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "enum 参数必须声明非空 enumValues",
        path: ["enumValues"],
      });
    }
    if (spec.positional && spec.flag) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "参数不能同时声明 positional 与 flag",
        path: ["flag"],
      });
    }
  });
export type ToolParamSpec = z.infer<typeof ToolParamSpec>;

export const ToolActionSpec = z
  .object({
    description: z.string().max(240).optional(),
    program: z.string().min(1).max(512).optional(),
    fixedArgs: z.array(z.string().max(512)).max(32).optional(),
    readOnly: z.boolean().optional(),
    permission: z.enum(["normal", "gavel"]).optional(),
    gavelCategory: GavelCategory.optional(),
    resultMode: z.enum(["json_stdout", "text_tail"]).optional(),
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
    params: z
      .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/), ToolParamSpec)
      .optional(),
  })
  .superRefine((spec, ctx) => {
    if (spec.permission === "gavel" && !spec.gavelCategory) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "permission 为 gavel 的动作必须声明 gavelCategory",
        path: ["gavelCategory"],
      });
    }
  });
export type ToolActionSpec = z.infer<typeof ToolActionSpec>;

export const ToolActionSchema = z
  .object({
    version: z.literal(1).default(1),
    program: z.string().min(1).max(512),
    defaultAction: z.string().min(1).max(64).optional(),
    allowedPathRoots: z.array(z.string().min(1).max(512)).max(16).optional(),
    actions: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/), ToolActionSpec),
  })
  .superRefine((schema, ctx) => {
    const keys = Object.keys(schema.actions);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "actionSchema.actions 至少包含一个受限动作",
        path: ["actions"],
      });
    }
    if (schema.defaultAction && !Object.hasOwn(schema.actions, schema.defaultAction)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `defaultAction "${schema.defaultAction}" 未在 actions 中声明`,
        path: ["defaultAction"],
      });
    }
  });
export type ToolActionSchema = z.infer<typeof ToolActionSchema>;

export const RunToolRequest = z.object({
  action: z.string().min(1).max(64).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});
export type RunToolRequest = z.infer<typeof RunToolRequest>;

export const ToolExecutionSummary = z.object({
  runId: z.string().min(1),
  action: z.string().min(1).optional(),
  normalizedArgs: z.record(z.string(), z.unknown()).optional(),
  exitCode: z.int().nullable(),
  ok: z.boolean(),
  durationMs: z.int().nonnegative(),
  parsedResult: z.unknown().optional(),
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
  machine: z.string().optional(),
  nodeId: z.string().optional(),
});
export type ToolExecutionSummary = z.infer<typeof ToolExecutionSummary>;
