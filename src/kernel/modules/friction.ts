import { ZodError } from "zod";
import { defineDomain, OperationFailure } from "./domain";
import type { DomainRequest, KernelContext } from "./context";
import { httpError } from "../db";
import { isReadOnlyMachine } from "../config";
import { redactSecrets } from "../../shared/redaction";
import {
  FrictionAnalyzerService,
  FrictionMarkInputSchema,
  type FrictionSuggestion,
} from "../friction/analyzer";

const serviceByCtx = new WeakMap<KernelContext, FrictionAnalyzerService>();

function getService(ctx: KernelContext): FrictionAnalyzerService {
  let svc = serviceByCtx.get(ctx);
  if (!svc) {
    svc = new FrictionAnalyzerService(ctx.dir);
    serviceByCtx.set(ctx, svc);
  }
  return svc;
}

function deliverFrictionSuggestion(ctx: KernelContext, suggestion: FrictionSuggestion) {
  const dedupKey = `ux-friction:${suggestion.suggestionId}`;
  try {
    ctx.notify?.({
      dedupKey,
      title: suggestion.title,
      message: suggestion.summary,
      level: "info",
    });
  } catch {
    /* non-fatal */
  }
  try {
    ctx.deliver?.({
      eventType: "ux.friction_suggestion",
      source: "friction",
      title: suggestion.title,
      body: suggestion.summary,
      level: "info",
      dedupeKey: dedupKey,
      payload: {
        suggestionId: suggestion.suggestionId,
        view: suggestion.evidence.view,
        target: suggestion.evidence.target,
        markCount: suggestion.evidence.markCount,
        totalEvents: suggestion.evidence.totalEvents,
      },
    });
  } catch {
    /* non-fatal */
  }
  try {
    ctx.bus?.emit?.({
      type: "overview-updated",
      reason: "friction",
      updatedAt: suggestion.createdAt,
    });
  } catch {
    /* non-fatal */
  }
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { id, action, method } = req;
  const svc = getService(ctx);

  try {
    if (id === "suggestions" && !action && method === "GET") {
      return svc.listSuggestions();
    }
    if (id === "marks" && !action && method === "POST") {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "当前机器处于只读模式");
      const parsed = FrictionMarkInputSchema.parse(req.data ?? {});
      const recorded = svc.recordMark(parsed);
      // Automatically evaluate under the hard 3-day cadence cap so real users receive
      // evidence-backed suggestions directly in Inbox/Notifications without manual trigger.
      const analyzed = svc.analyzeAndSuggest();
      if (analyzed.emitted && analyzed.suggestion) {
        deliverFrictionSuggestion(ctx, analyzed.suggestion);
      }
      return { ...recorded, analyzed };
    }
    if (id === "analyze" && !action && method === "POST") {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "当前机器处于只读模式");
      const analyzed = svc.analyzeAndSuggest();
      if (analyzed.emitted && analyzed.suggestion) {
        deliverFrictionSuggestion(ctx, analyzed.suggestion);
      }
      return analyzed;
    }
    throw httpError(404, "Not found");
  } catch (error) {
    const status =
      (error as { statusCode?: number; status?: number })?.statusCode ??
      (error as { status?: number })?.status;
    if (error instanceof ZodError || (typeof status === "number" && status >= 400 && status < 500)) {
      throw error;
    }
    const safeStatus = typeof status === "number" && status >= 500 && status < 600 ? status : 500;
    const rawMsg = error instanceof Error && error.message ? error.message : "交互摩擦分析模块暂不可用";
    return new OperationFailure(httpError(safeStatus, redactSecrets(rawMsg)));
  }
}

const friction = defineDomain("friction", ["friction"], handle, (ctx) => {
  if (ctx.machine.osKind === "wsl" && !isReadOnlyMachine(ctx.dir)) {
    ctx.jobs?.registerPeriodic?.({
      id: "friction.periodic",
      intervalMs: 5 * 60_000,
      run: async () => {
        if (ctx.closing || ctx.machine.osKind !== "wsl" || isReadOnlyMachine(ctx.dir)) return;
      const analyzed = getService(ctx).analyzeAndSuggest();
      if (analyzed.emitted && analyzed.suggestion) {
        deliverFrictionSuggestion(ctx, analyzed.suggestion);
      }
    },
    });
  }
});
export default friction;
