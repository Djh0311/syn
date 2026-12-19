import type { ExternalInstallReview } from "../../../shared/externalInstallReview";
import { AlertBanner } from "../../ui";

export function InstallReviewNotice({ review }: { review: ExternalInstallReview }) {
  return (
    <AlertBanner variant={review.blockers.length ? "error" : "warning"} compact dismissible={!review.blockers.length}>
      <div className="min-w-0 space-y-1 break-words">
        <p><strong>使用前检查</strong> · {review.source}</p>
        <p>涉及权限　{review.permissions.join("、")}</p>
        {review.risks.map((risk) => <p key={risk}>{risk}</p>)}
        {review.blockers.map((reason) => <p key={reason}>已拦截　{reason}</p>)}
      </div>
    </AlertBanner>
  );
}
