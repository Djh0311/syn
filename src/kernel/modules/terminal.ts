import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { bus, terminals, deleting } = ctx;
  const { section, id, action, sub, url, method, data } = req;
  if (sub) throw httpError(404, "Not found");
  if (
    ["terminals", "tools", "schedules"].includes(section) &&
    !action &&
    ((!id && method === "POST") || (id && method === "PATCH")) &&
    deleting.has(data?.projectId)
  )
    throw httpError(409, "Project being deleted");
  if (section === "terminals") {
    if (!id && method === "GET") return terminals.list();
    if (!id && method === "POST") return terminals.create(P.CreateTerminalRequest.parse(data));
    if (id && !action && method === "DELETE") {
      await terminals.close(id);
      return { ok: true };
    }
    if (action === "output" && method === "GET") {
      terminals.flush(id);
      return {
        ...terminals.readOutput(id, {
          afterByte:z.coerce.number().int().nonnegative().optional().parse(url.searchParams.get("afterByte") ?? undefined),
          maxChars: z.coerce
            .number()
            .int()
            .nonnegative()
            .optional()
            .parse(url.searchParams.get("maxChars") ?? undefined),
          stripAnsi:
            z
              .enum(["true", "false"])
              .default("true")
              .parse(url.searchParams.get("stripAnsi") ?? undefined) === "true",
        }),
        epoch: bus.epoch,
        seq: bus.seq,
      };
    }
    if (action === "input" && method === "POST") {
      terminals.writeInput(id, P.TerminalInputRequest.parse(data).data);
      return { ok: true };
    }
    if (action === "resize" && method === "POST") {
      const r = P.TerminalResizeRequest.parse(data);
      return terminals.resize(id, r.cols, r.rows);
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("terminal", ["terminals"], handle);
