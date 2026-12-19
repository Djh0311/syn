import type { ThreadRecord } from "../../../shared/protocol";

export function writeThreadDrag(
  data: Pick<DataTransfer, "setData">,
  nodeId: string,
  t: Pick<ThreadRecord, "threadId" | "title">,
) {
  data.setData("application/x-syn-thread", JSON.stringify({ threadId: t.threadId, nodeId, title: t.title }));
}
