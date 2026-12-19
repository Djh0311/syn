import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { httpError } from "../db";

export interface BotBindingMeta { enabled?: boolean; projectId?: string | null; useWorktree?: boolean; worktreeBaseBranch?: string | null; effort?: string | null; }
const BindingsSchema = z.record(z.string(), z.looseObject({
  enabled: z.boolean().optional(),
  projectId: z.string().nullish().optional(), useWorktree: z.boolean().optional(),
  worktreeBaseBranch: z.string().nullish().optional(), effort: z.string().nullable().optional(),
}));

export class BotBindings {
  private readonly bindingsFile: string;
  constructor(private readonly root: string) {
    this.bindingsFile = path.join(root, "bindings.json");
  }

  read(): Record<string, BotBindingMeta> {
    try {
      return BindingsSchema.parse(JSON.parse(fs.readFileSync(this.bindingsFile, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw httpError(503, "助手配置读取失败，请检查 bindings.json");

    }
  }

  write(next: Record<string, BotBindingMeta>) {
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = `${this.bindingsFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.bindingsFile);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
