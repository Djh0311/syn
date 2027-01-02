import {
  BotDoneLogSchema,
  BotMemoryDocSchema,
  ReadBotDoneLogInputSchema,
  ReadBotMemoryInputSchema,
  UpdateBotMemoryInputSchema,
  type BotDoneLog,
  type BotMemoryDoc,
} from "../../shared/contracts/botMemory";
import { getNodeApiClient } from "./apiClient";

const utf8Encoder = new TextEncoder();

/** Returns exact UTF-8 byte length of a string in browser and test environments. */
export function utf8ByteLength(content: string): number {
  return utf8Encoder.encode(content).length;
}

export async function readBotMemory(
  nodeId: string,
  botId: string,
  signal?: AbortSignal,
): Promise<BotMemoryDoc> {
  const input = ReadBotMemoryInputSchema.parse({ botId });
  const response = await getNodeApiClient(nodeId).invokeCommand(
    { commandId: "read_bot_memory", input },
    signal,
  );
  return BotMemoryDocSchema.parse(response.result);
}

export async function updateBotMemory(
  nodeId: string,
  botId: string,
  content: string,
  signalOrOpts?: AbortSignal | { expectedUpdatedAt?: string | null; signal?: AbortSignal },
): Promise<BotMemoryDoc> {
  const signal = signalOrOpts instanceof AbortSignal ? signalOrOpts : signalOrOpts?.signal;
  const expectedUpdatedAt =
    signalOrOpts && !(signalOrOpts instanceof AbortSignal) ? signalOrOpts.expectedUpdatedAt : undefined;
  const input = UpdateBotMemoryInputSchema.parse({
    botId,
    content,
    ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
  });
  const client = getNodeApiClient(nodeId) as ReturnType<typeof getNodeApiClient> & {
    updateBotMemory?: (
      id: string,
      body: { content: string; expectedUpdatedAt?: string | null },
      sig?: AbortSignal,
    ) => Promise<BotMemoryDoc>;
  };
  if (typeof client.updateBotMemory === "function") {
    const response = await client.updateBotMemory(
      input.botId,
      {
        content: input.content,
        ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      },
      signal,
    );
    return BotMemoryDocSchema.parse(response);
  }
  const response = await client.invokeCommand(
    { commandId: "update_bot_memory", input },
    signal,
  );
  return BotMemoryDocSchema.parse(response.result);
}

export async function readBotDoneLog(
  nodeId: string,
  botId: string,
  opts?: { limit?: number; day?: string },
  signal?: AbortSignal,
): Promise<BotDoneLog> {
  const input = ReadBotDoneLogInputSchema.parse({
    botId,
    ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts?.day !== undefined ? { day: opts.day } : {}),
  });
  const response = await getNodeApiClient(nodeId).invokeCommand(
    { commandId: "read_bot_done_log", input },
    signal,
  );
  return BotDoneLogSchema.parse(response.result);
}
