import type {
  RoomErrorCategory,
  RoomLedgerTag,
  RoomMember,
} from "../../shared/contracts/rooms";
import type * as P from "../../shared/protocol";

export interface RoomSubchannelEnsureInput {
  roomId: string;
  roomTitle: string;
  roomTopic?: string;
  roomMemory?: string;
  member: RoomMember;
  existingThreadId?: string | null;
  targetProjectId?: string | null;
}

export interface RoomSubchannelEnsureResult {
  thread: P.ThreadRecord;
  recreated: boolean;
  previousThreadId?: string | null;
}

export interface RoomSubchannelTurnInput {
  threadId: string;
  prompt: string;
  entryId?: string;
  modelId?: string | null;
  effort?: string | null;
  accountOverride?: string | null;
  ledger: RoomLedgerTag;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface RoomSubchannelTurnOutcome {
  ok: boolean;
  content: string;
  account: string | null;
  latencyMs: number;
  error?: string;
  errorCategory?: RoomErrorCategory;
  threadId: string;
  rolledOverToThreadId?: string | null;
}

export interface RoomSubchannelExecutor {
  ensureSubchannel(input: RoomSubchannelEnsureInput): Promise<RoomSubchannelEnsureResult>;
  executeTurn(input: RoomSubchannelTurnInput): Promise<RoomSubchannelTurnOutcome>;
  cancelTurn(threadId: string): Promise<void>;
  switchAccount(threadId: string, account: string | null): Promise<{ account: string | null }>;
}

export interface ApprovedRoomConclusionWriteInput {
  roomId: string;
  roundId: string;
  roomTitle: string;
  approvedAt: string;
  conclusionMarkdown: string;
}

export interface RoomBotMemoryWriter {
  appendApprovedRoomConclusion(
    botId: string,
    input: ApprovedRoomConclusionWriteInput,
  ): Promise<void>;
}
