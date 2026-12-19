import { useCallback, useState } from "react";
import { parseApiKeyModelId, PURE_LABOR_POOL_PROVIDER_ID } from "../../../shared/contracts/apiKeyProviders";
import { splitLegacyModelEffort } from "../../../shared/modelIdentity";
import type { AcpEntryDescriptor, ThreadRecord } from "../../../shared/protocol";
import { errorLabel, governanceClient, useNodeRead } from "../../store/workbenchStore";
import { Btn } from "../../ui";

export function isPureLaborReviewThread(thread: ThreadRecord, entries: AcpEntryDescriptor[]) {
  const entry = entries.find(item => item.id === thread.entryId);
  const modelId = splitLegacyModelEffort(thread.modelId ?? entry?.defaultModelId ?? "").modelId;
  return parseApiKeyModelId(modelId)?.providerId === PURE_LABOR_POOL_PROVIDER_ID ||
    entry?.models.some(model => splitLegacyModelEffort(model.modelId).modelId === modelId && model.apiKeyGroup === "pure_labor");
}

export function PureLaborReviewBar({ nodeId, threadId, route, selected, online, disabled }: {
  nodeId: string; threadId: string; route: string; selected: boolean; online: boolean; disabled: boolean;
}) {
  const status = useNodeRead(
    online && !selected ? JSON.stringify([nodeId, threadId, route]) : "", 0,
    useCallback(signal => governanceClient(nodeId).getPureLaborWorkspaceStatus(threadId, signal), [nodeId, threadId]),
  );
  const [review, setReview] = useState<{ id: string; patch: string; blockedReason?: string } | null>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(action: "review" | "apply" | "discard") {
    setBusy(true);
    setMessage("");
    try {
      const client = governanceClient(nodeId);
      if (action === "review") {
        setReview(undefined);
        const result = await client.reviewPureLaborWorkspace(threadId);
        setReview(result);
        if (result?.blockedReason) setMessage(result.blockedReason);
        else if (!result?.patch) setMessage(result ? "工作副本没有改动" : "此对话没有苦力工作副本");
      } else if (review) {
        await client.finishPureLaborReview(threadId, action, review.id);
        setReview(null);
        setMessage(action === "apply" ? "改动已应用到项目" : "已丢弃工作副本");
      }
    } catch (error) {
      setMessage(errorLabel(error));
    } finally {
      setBusy(false);
    }
  }
  if (!selected && !review && !status?.data?.pending) return null;
  return (
    <section className="border-b px-5 py-2 text-xs" aria-label="苦力工作副本">
      <div className="flex flex-wrap items-center gap-2">
        <span>苦力工作副本</span>
        <Btn disabled={disabled || busy} onClick={() => void run("review")}>审阅改动</Btn>
        {review?.patch && <Btn disabled={disabled || busy} onClick={() => void run("apply")}>应用这版改动</Btn>}
        {(review?.patch || review?.blockedReason) && (
          <Btn disabled={disabled || busy} onClick={() => void run("discard")}>
            {review.blockedReason ? "确认丢弃无法审阅的副本" : "丢弃副本"}
          </Btn>
        )}
        {message && <span role="status">{message}</span>}
      </div>
      {review?.patch && <pre className="my-2 max-h-72 overflow-auto rounded border p-2" tabIndex={0}>{review.patch}</pre>}
    </section>
  );
}
