import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { bus, memory, toolbox, deleting, synBin } = ctx;
  const { section, id, action, sub, method, data } = req;
  if (sub) throw httpError(404, "Not found");
  if (
    ["terminals", "tools", "schedules"].includes(section) &&
    !action &&
    ((!id && method === "POST") || (id && method === "PATCH")) &&
    deleting.has(data?.projectId)
  )
    throw httpError(409, "Project being deleted");
  if (section === "tools") {
    if (id === "discover" && !action && method === "GET")
      return toolbox.discover({ kbDir: memory?.kbDir ?? ctx.dir, synBin });
    if (!id && method === "GET") return toolbox.list();
    if (!id && method === "POST") return toolbox.create(P.CreateToolRequest.parse(data));
    if (id && !action && method === "PATCH") return toolbox.update(id, P.UpdateToolRequest.parse(data));
    if (id && !action && method === "DELETE") {
      await toolbox.delete(id);
      return { ok: true };
    }
    if (method === "POST" && (action === "start" || action === "stop" || action === "run"))
      return toolbox[action](id);
    if (action === "logs" && method === "GET") {
      toolbox.flush(id);
      return { ...toolbox.readLogs(id), epoch: bus.epoch, seq: bus.seq };
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("toolbox", ["tools"], handle, (ctx) => ctx.toolbox.init());
