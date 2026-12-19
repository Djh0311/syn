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
  signal?: AbortSignal,
): Promise<BotMemoryDoc> {
  const input = UpdateBotMemoryInputSchema.parse({ botId, content });
  const response = await getNodeApiClient(nodeId).invokeCommand(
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
