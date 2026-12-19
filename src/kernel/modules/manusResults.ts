import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createModuleStorage, withModuleFileLock } from "../../infra/gateway/moduleStorage";
import { MANUS_TERMINAL_STATUSES, ManusSafeTaskId, type ManusTaskRecord } from "../../shared/contracts/manus";
import type { ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { redactSecrets, registerRedactionSecrets } from "../../shared/redaction";

const Origin = z.object({ threadId: z.string().min(1), projectId: z.string().min(1) });
type Origin = z.infer<typeof Origin>;
const Target = z.object({ nodeId: z.string().min(1), origin: z.string().url() });
export type ManusResultTarget = z.infer<typeof Target>;
const Return = z.object({
  ...Origin.shape,
  taskId: ManusSafeTaskId,
  connectionId: z.string().min(1),
  target: Target.optional(),
});
type ManusReturn = z.infer<typeof Return>;
type ResultDeps = {
  dir: string;
  getThread: (threadId: string) => ThreadRecord | undefined;
  appendOnce: (item: TranscriptItem) => void;
  canWrite?: () => boolean;
  now?: () => Date;
  intervalMs?: number;
};

const FILE = "returns.json";
const label = { completed: "完成", failed: "失败", cancelled: "已取消" } as const;

function deliveryId(row: ManusReturn) {
  const key = JSON.stringify([row.projectId, row.threadId, row.target?.nodeId, row.target?.origin, row.connectionId, row.taskId]);
  return "manus-" + createHash("sha256").update(key).digest("hex");
}

export function createManusResults(deps: ResultDeps) {
  const storage = createModuleStorage(deps.dir, "manus");
  const secret = randomBytes(32);
  const now = () => deps.now?.().getTime() ?? Date.now();
  const canWrite = () => deps.canWrite?.() ?? true;
  const matchesThread = (source: Origin) => {
    const thread = deps.getThread(source.threadId);
    return Boolean(thread && thread.projectId === source.projectId && thread.originKind !== "room");
  };
  const sign = (payload: string) => createHmac("sha256", secret).update(payload).digest();
  const read = () => storage.readJson(FILE, Return.array()) ?? [];
  function mutate(fn: (rows: ManusReturn[]) => ManusReturn[]) {
    withModuleFileLock(storage, FILE, () => {
      const before = read();
      const after = fn(before);
      if (JSON.stringify(before) !== JSON.stringify(after)) storage.writeJson(FILE, after);
    });
  }

  function accept(source: Origin, connectionId: string, task: ManusTaskRecord, target?: ManusResultTarget) {
    const row = Return.parse({ ...source, connectionId, taskId: task.taskId, target });
    const id = deliveryId(row);
    mutate((rows) => rows.some((known) => deliveryId(known) === id) ? rows : [...rows, row]);
    try {
      settle(row, task);
    } catch {
      // The remote task has already been accepted, and the durable row can retry delivery.
      console.warn("[manus] 回传暂未完成，稍后重试");
    }
  }

  function settle(row: ManusReturn, task: ManusTaskRecord) {
    if (!canWrite() || task.taskId !== row.taskId || !MANUS_TERMINAL_STATUSES.has(task.status)) return;
    const state = label[task.status as keyof typeof label];
    mutate((rows) => {
      const id = deliveryId(row);
      if (!rows.some((known) => deliveryId(known) === id)) return rows;
      if (matchesThread(row)) {
        const assets = task.artifacts.slice(0, 50).map((artifact) => `- ${artifact.name.replace(/[\r\n]/g, " ")}`).join("\n");
        const location = row.target ? ` · ${row.target.nodeId}` : "";
        const fullResult = [task.outputText, task.error, assets ? `产物（可通过 manus_download 下载）\n${assets}` : undefined]
          .filter(Boolean).join("\n\n");
        const result = fullResult.length > 64_000
          ? `${fullResult.slice(0, 64_000)}\n\n完整结果可通过 manus_status 查询。`
          : fullResult;
        deps.appendOnce({
          itemId: id,
          threadId: row.threadId,
          type: "assistant",
          status: "completed",
          createdAt: new Date(now()).toISOString(),
          text: redactSecrets(`[Manus 任务${state}] ${row.taskId}${location}${result ? `\n\n${result}` : ""}`),
        });
      }
      return rows.filter((known) => deliveryId(known) !== id);
    });
  }

  let flight: Promise<void> | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let poll: (() => Promise<void>) | undefined;

  return {
    issue(thread: ThreadRecord): string | undefined {
      if (thread.originKind === "room" || !canWrite()) return;
      const payload = Buffer.from(JSON.stringify({ threadId: thread.threadId, projectId: thread.projectId })).toString("base64url");
      const proof = `${payload}.${sign(payload).toString("base64url")}`;
      registerRedactionSecrets([proof]);
      return proof;
    },
    verify(proof: string): Origin | undefined {
      if (!canWrite() || proof.length > 1024 || !/^[\w-]+\.[\w-]+$/.test(proof)) return;
      const [payload, mac] = proof.split(".");
      const received = Buffer.from(mac, "base64url");
      const expected = sign(payload);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) return;
      const parsed = Origin.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
      return matchesThread(parsed) ? parsed : undefined;
    },
    accept,
    start(status: (row: ManusReturn) => Promise<ManusTaskRecord>) {
      if (poll) return poll;
      const run = () => {
        if (stopped || !canWrite()) return Promise.resolve();
        if (flight) return flight;
        flight = (async () => {
          const rows = read();
          if (rows.length === 0) return;
          const pending = rows.filter(matchesThread);
          if (pending.length !== rows.length) mutate((current) => current.filter(matchesThread));
          for (let i = 0; i < pending.length && !stopped; i += 4) {
            await Promise.all(pending.slice(i, i + 4).map(async (row) => {
              try {
                const task = await status(row);
                if (!stopped) settle(row, task);
              } catch (error) {
                // Pending work stays durable while the provider, peer or transcript is unavailable.
                // Provider messages can contain private results and URLs.
                if (typeof error === "object" && error && "code" in error && error.code === "MANUS_CONNECTION_CHANGED") return;
                console.warn("[manus] 回传暂未完成，稍后重试");
              }
            }));
          }
        })().finally(() => { flight = undefined; });
        return flight;
      };
      poll = run;
      const tick = () => { void run().catch(() => console.warn("[manus] 无法读取回传记录，稍后重试")); };
      timer = setInterval(tick, deps.intervalMs ?? 30_000);
      timer.unref();
      tick();
      return run;
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export type ManusResults = ReturnType<typeof createManusResults>;
