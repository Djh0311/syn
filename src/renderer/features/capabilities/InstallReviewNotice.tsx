import type { ExternalInstallReview } from "../../../shared/externalInstallReview";
import { AlertBanner } from "../../ui";

export function InstallReviewNotice({ review }: { review: ExternalInstallReview }) {
  return (
    <AlertBanner variant={review.blockers.length ? "error" : "warning"} compact dismissible={!review.blockers.length} data-entry-error={review.blockers.length > 0 || undefined}>
      <span className="block min-w-0 space-y-1 break-words">
        <span className="block text-foreground/85"><strong>使用前检查</strong> · {review.source}</span>
        <span className="block text-foreground/85">涉及权限　{review.permissions.join("、")}</span>
        {review.risks.map((risk) => <span className="block text-foreground/85" key={risk}>{risk}</span>)}
        {review.blockers.map((reason) => <span className="block font-medium text-destructive" key={reason}>已拦截　{reason}</span>)}
      </span>
    </AlertBanner>
  );
}
