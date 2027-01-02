import { OperationFailure } from "./modules/domain";
import { isReadOnlyMachine } from "./config";
import { assertMachineWritable } from "../infra/gateway/redlineGate";
import { redactSecrets, redactValue } from "../shared/blackbox";
import { z } from "zod";
import { createModuleStorage, type SyncOnlyResult } from "../infra/gateway/moduleStorage";
import { assertNotRedline, RedlineBlockedError } from "../infra/gateway/redlineGate";
import {
  defaultGovernanceDataDir,
  digestArgs,
  GavelGate,
  GavelRequiredError,
  sanitizeGavelPayload,
  type GavelCategory,
  type GavelTicket,
  type FrozenGavelInvocation,
  withGovernanceLock,
} from "./gavelGate";

export type Permission = "normal" | "gavel" | "redline";
export interface InvocationContext {
  consumedGavel?:boolean;
  authCaller?: string;
  desktopUiAuthorized?: boolean;
  directRoute?: boolean;
  ownerActionDenied?: boolean;
  preConsumedGavelTicket?: boolean;
  expectedGavelArgsDigest?: string;
  expectedGavelCapabilityId?: string;
  expectedGavelCategory?: GavelCategory;
  expectedGavelMethod?: string;
  expectedGavelUrlPath?: string;
  /** Server-evaluated binding for side effects which must stay on the approved instance. */
  policyBinding?: Readonly<Record<string, unknown>>;
  caller: string;
  originThreadId?: string;
  gavelTicketId?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  manusOriginProof?: string;
  manusTargetOrigin?: string;
  manusTargetNode?: string;
  manusConnection?: string;
}
interface Policy {
  permission?: Permission;
  gavelCategory?: GavelCategory;
  mutating?: boolean;
  summary?: string;
  redlineReason?: string;
  redlineContext?: unknown;
  bind?: Record<string, unknown>;
}
export interface CapabilityDefinition<S extends z.ZodType = z.ZodType, R = unknown> {
  id: string;
  moduleId: string;
  title: string;
  description: string;
  inputSchema: S;
  permission: Permission;
  gavelCategory?: GavelCategory;
  redlineReason?: string;
  mutating: boolean;
  isMutating?: (input: z.output<S>) => boolean;
  /** Results such as a live OAuth URL must never be written to replay storage. */
  ephemeral?: boolean;
  evaluatePolicy?(input: z.output<S>, ctx: InvocationContext): Policy | undefined | Promise<Policy | undefined>;
  handler(input: z.output<S>, ctx: InvocationContext): R | Promise<R>;
  summarize?(input: z.output<S>, result: R): string;
  undoKind?: string;
}
export const toJsonSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input" });
export interface InvocationResult {
  result: unknown;
  summary?: string;
  idempotentReplay: boolean;
  replayed?: true;
}
interface Options {
  dataDir?: string;
  gavelGate?: GavelGate;
  idempotencyTtlMs?: number;
  onGavelResolved?(ticket: GavelTicket): void;
  onMutated?(event: {
    capabilityId: string;
    input: unknown;
    result: unknown;
    ctx: InvocationContext;
    summary?: string;
    undoKind?: string;
  }): void | Promise<void>;
  redactOutput?(result: unknown, ctx: InvocationContext): unknown;
}
const record = z.object({
  key: z.string(),
  digest: z.string(),
  status: z.enum(["pending", "completed"]).optional(),
  expiresAt: z.number().optional(),
  response: z.object({ result: z.unknown().optional(), summary: z.string().optional() }).optional(),
});
type CacheRow = z.infer<typeof record>;
const flights = new Map<string, { digest: string; promise: Promise<InvocationResult> }>();
const conflict = () => Object.assign(Error("幂等键已绑定其他参数"), { code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });

export class CapabilityRegistry {
  private definitions = new Map<string, CapabilityDefinition>();
  private schemaJsonCache = new WeakMap<object, ReturnType<typeof toJsonSchema>>();
  private _revision = 0;
  private storage;
  readonly gavelGate: GavelGate;
  private ttl: number;
  constructor(private options: Options = {}) {
    const dir = options.dataDir ?? defaultGovernanceDataDir();
    this.storage = createModuleStorage(dir, "governance");
    this.gavelGate = options.gavelGate ?? new GavelGate(dir);
    this.ttl = options.idempotencyTtlMs ?? 86400000;
    if (!Number.isSafeInteger(this.ttl) || this.ttl <= 0) throw Error("Invalid idempotency TTL");
  }
  get revision(): number {
    return this._revision;
  }
  register<S extends z.ZodType, R>(definition: CapabilityDefinition<S, R>) {
    if (this.definitions.has(definition.id)) throw Error("Duplicate capability: " + definition.id);
    if (definition.permission === "gavel" && !definition.gavelCategory) throw Error("Missing gavelCategory");
    if (definition.permission === "redline" && !definition.redlineReason?.trim())
      throw Error("Missing redlineReason");
    const jsonSchema = toJsonSchema(definition.inputSchema);
    this.schemaJsonCache.set(definition.inputSchema, jsonSchema);
    this.definitions.set(definition.id, { ...definition } as CapabilityDefinition);
    this._revision++;
  }
  unregisterModule(moduleId: string) {
    let removed = false;
    for (const [id, d] of this.definitions) {
      if (d.moduleId === moduleId) {
        this.definitions.delete(id);
        removed = true;
      }
    }
    if (removed) this._revision++;
  }
  listCapabilities() {
    return [...this.definitions.values()].map(
      ({ handler, evaluatePolicy, summarize, inputSchema, ephemeral, isMutating: _isMutating, ...metadata }) => {
        let jsonSchema = this.schemaJsonCache.get(inputSchema);
        if (jsonSchema === undefined) {
          jsonSchema = toJsonSchema(inputSchema);
          this.schemaJsonCache.set(inputSchema, jsonSchema);
        }
        return {
          ...metadata,
          inputSchema: jsonSchema,
        };
      },
    );
  }
  private cache<T>(fn: (rows: CacheRow[]) => SyncOnlyResult<T>): T {
    return withGovernanceLock(this.storage, "idempotency.json", () => {
      const stored = this.storage.readJson("idempotency.json", record.array()) ?? [];
      const before = JSON.stringify(stored);
      const rows = stored.filter(
        (row) => row.expiresAt === undefined || row.expiresAt > Date.now() ||
          flights.has(JSON.stringify([this.storage.dir, row.key])),
      );
      // Migrate pre-status records, including unfinished reservations that
      // previously had no expiry. Persist the migration even on a conflict.
      for (const row of rows) {
        if (row.status === undefined) {
          row.status = row.response ? "completed" : "pending";

        }
        row.expiresAt ??= Date.now() + this.ttl;
      }
      try { return fn(rows); }
      finally {
        if (JSON.stringify(rows) !== before) this.storage.writeJson("idempotency.json", rows);
      }
    });
  }
  async invoke(id: string, rawInput: unknown, ctx: InvocationContext): Promise<InvocationResult> {
    const d = this.definitions.get(id);
    if (!d) throw Error("Unknown capability: " + id);
    if (!ctx.caller?.trim()) throw Error("Missing caller");
    ctx = { ...ctx };
    const input = d.inputSchema.parse(structuredClone(rawInput));
    const initialMutating = d.isMutating ? d.isMutating(input) : d.mutating;
    if (initialMutating && this.options.dataDir) assertMachineWritable(isReadOnlyMachine(this.options.dataDir));
    assertNotRedline({ capabilityId: id, mutating: initialMutating, input });
    if (d.permission === "redline") throw new RedlineBlockedError("capability", d.redlineReason);
    const policy = await d.evaluatePolicy?.(input, ctx);
    const effectiveMutating = policy?.mutating ?? initialMutating;
    if (effectiveMutating && this.options.dataDir) assertMachineWritable(isReadOnlyMachine(this.options.dataDir));
    if (policy?.permission === "redline") {
      if (!policy.redlineReason?.trim()) throw Error("Missing redlineReason");
      throw new RedlineBlockedError("capability", policy.redlineReason);
    }
    if (policy?.redlineContext !== undefined)
      assertNotRedline({ capabilityId: id, mutating: effectiveMutating, input, context: policy.redlineContext });
    const args = policy?.bind === undefined ? input : { input, bind: policy.bind };
    const digest = digestArgs(args);
    let consumedGavel=false;
    const authorize = () => {
      if (ctx.preConsumedGavelTicket) {
        if (
          (ctx.expectedGavelCapabilityId !== undefined && ctx.expectedGavelCapabilityId !== id) ||
          !ctx.expectedGavelArgsDigest ||
          ctx.expectedGavelArgsDigest !== digest
        )
          throw Object.assign(Error("确认单冻结命令与当前策略绑定不匹配"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
        if (d.permission !== "gavel" && policy?.permission !== "gavel")
          throw Object.assign(Error("确认单对应的高危策略已变化，请重新发起"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
        const category = d.gavelCategory ?? policy?.gavelCategory;
        if (!category) throw Error("Missing gavelCategory");
        if (ctx.expectedGavelCategory && ctx.expectedGavelCategory !== category)
          throw Object.assign(Error("确认单对应的高危策略类别已变化，请重新发起"), {
            status: 409,
            statusCode: 409,
            code: "GAVEL_PAYLOAD_TAMPERED",
          });
        consumedGavel = true;
        return;
      }
      if (d.permission !== "gavel" && policy?.permission !== "gavel") return;
      const category = d.gavelCategory ?? policy?.gavelCategory;
      if (!category) throw Error("Missing gavelCategory");
      if (!ctx.gavelTicketId) {
        const ticketSummary = policy?.summary ?? d.title;
        throw new GavelRequiredError(
          this.gavelGate.requestTicket({
            capabilityId: id,
            args,
            caller: ctx.caller,
            category,
            summary: ticketSummary,
            frozenInvocation: {
              kind: "capability",
              capabilityId: id,
              args: sanitizeGavelPayload(args),
              rawInput: sanitizeGavelPayload(rawInput),
              argsDigest: digest,
              originalCaller: ctx.authCaller ?? ctx.caller,
              originalTokenId: ctx.caller,
              ...(ctx.desktopUiAuthorized !== undefined ? { originalDesktopUiAuthorized: ctx.desktopUiAuthorized } : {}),
              ...(ctx.directRoute !== undefined ? { originalDirectRoute: ctx.directRoute } : {}),
              ...(ctx.ownerActionDenied !== undefined ? { originalOwnerActionDenied: ctx.ownerActionDenied } : {}),
              ticketSummary,
              ticketCategory: category,
              ...(typeof policy?.bind?.target === "string" ? { accountTarget: policy.bind.target } : {}),
            } satisfies FrozenGavelInvocation,
          }),
        );
      }
      const ticket = this.gavelGate.consumeConfirmedTicket(ctx.gavelTicketId, {
        capabilityId: id,
        argsDigest: digest,
        caller: ctx.caller,
        category,
      });
      consumedGavel=true;
      this.options.onGavelResolved?.(ticket);
    };
    let handlerCompleted = false;
    const execute = async (): Promise<InvocationResult> => {
      const result = await d.handler(input, {...ctx,consumedGavel,policyBinding:policy?.bind});
      // A handled upstream failure is not a fault in the owning Kernel module.
      if (result instanceof OperationFailure) throw result.error;
      handlerCompleted = true;
      const description = d.summarize?.(input, result);
      const summary = description === undefined ? undefined : redactSecrets(description);
      const safe = this.options.redactOutput ? await this.options.redactOutput(result, ctx) : result;
      if (effectiveMutating)
        await this.options.onMutated?.({
          capabilityId: id,
          input,
          result: safe,
          ctx,
          summary,
          undoKind: d.undoKind,
        });
      return { result: safe, summary, idempotentReplay: false };
    };
    if (d.ephemeral || ctx.idempotencyKey === undefined || (!effectiveMutating && this.options.dataDir && isReadOnlyMachine(this.options.dataDir))) {
      authorize();
      return execute();
    }
    const key = JSON.stringify([ctx.caller, id, ctx.idempotencyKey]);
    const flightKey = JSON.stringify([this.storage.dir, key]);
    const flight = flights.get(flightKey);
    if (flight) {
      if (flight.digest !== digest) throw conflict();
      return { ...(await flight.promise), replayed: true, idempotentReplay: true };
    }
    const cached = this.cache((rows) => {
      const row = rows.find((r) => r.key === key);
      if (!row) {
        authorize();
        rows.push({ key, digest, status: "pending", expiresAt: Date.now() + this.ttl });
        return;
      }
      if (row.digest !== digest) throw conflict();
      // A crash or partial handler failure may have already committed side effects.
      if (row.status === "pending" || !row.response) throw Object.assign(Error("执行结果尚未确认"), { code: "IDEMPOTENCY_UNRESOLVED" });
      return row.response;
    });
    if (cached) return { result: cached.result, summary: cached.summary, replayed: true, idempotentReplay: true };
    const promise = Promise.resolve()
      .then(execute)
      .then((value) => {
        // Persist the JSON wire representation. A completed mutation still needs
        // a replayable acknowledgement if its result cannot be serialized.
        let result: unknown;
        try {
          result = z.json().parse(JSON.parse(JSON.stringify(value.result)));
        } catch {
          result = { ok: true, summary: value.summary ?? "操作已完成" };
        }
        const response = { result, summary: value.summary };
        this.cache((rows) =>
          Object.assign(rows.find((r) => r.key === key)!, { response, status: "completed", expiresAt: Date.now() + this.ttl }),
        );
        return { ...value, result };
      })
      .catch((error: unknown) => {
        const status =
          error && typeof error === "object"
            ? ("status" in error ? error.status : "statusCode" in error ? error.statusCode : undefined) : undefined;
        if (
          !handlerCompleted &&
          (error instanceof GavelRequiredError || error instanceof z.ZodError || (typeof status === "number" && status >= 400 && status < 500))
        ) {
          this.cache((rows) => {
            const index = rows.findIndex((row) => row.key === key && row.digest === digest && !row.response);
            if (index >= 0) rows.splice(index, 1);
          });
        }
        throw error;
      })
      .finally(() => flights.delete(flightKey));
    flights.set(flightKey, { digest, promise });
    return promise;
  }
}
