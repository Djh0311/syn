import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { httpError } from "../db";
import { z } from "zod";

const clearRequest = z.object({
  statuses: z.array(z.enum(["dead", "completed", "cancelled"])).optional(),
});

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { id, action, sub, method } = req;
  if (!id && method === "GET") return ctx.jobs.list();
  if (id === "clear" && !action && !sub && method === "POST") {
    const body = clearRequest.parse(req.data ?? {});
    return ctx.jobs.clearHistory({ statuses: body.statuses });
  }
  if (id && !sub && method === "POST" && (action === "retry" || action === "cancel")) {
    if (!ctx.jobs.get(id)) throw httpError(404, "Unknown job");
    try {
      return action === "cancel" ? ctx.cancelJob(id) : ctx.jobs.retry(id);
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (
        code === "JOB_NOT_RETRYABLE" ||
        code === "DUPLICATE_JOB" ||
        (e instanceof Error && /^(Job cannot be|Duplicate job)/.test(e.message))
      )
        throw httpError(409, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("jobs", ["jobs"], handle);
