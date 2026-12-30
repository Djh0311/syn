import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { morningCardDetailRows, morningCardEvidence, type MorningContentCard } from "./morningCardContent";

export function MorningCardDetails({ card, stripBriefMarkdown }: {
  card: MorningContentCard;
  stripBriefMarkdown: (raw: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const rows = morningCardDetailRows(card);
  const evidence = morningCardEvidence(card);
  if (rows.length === 0 && evidence.length === 0) return null;
  return (
    <>
      <button
        type="button"
        data-testid="morning-card-details-toggle"
        aria-expanded={expanded}
        className="mt-1.5 inline-flex items-center gap-1 rounded py-0.5 text-xs text-muted-foreground hover:text-foreground"
        onClick={(ev) => {
          ev.stopPropagation();
          setExpanded((open) => !open);
        }}
      >
        {expanded ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
        {expanded ? "收起详情与证据" : `查看详情与证据（${rows.length + evidence.length} 项）`}
      </button>
      {expanded && (
        <dl data-testid="morning-card-details-body" className="mt-1.5 space-y-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {rows.map(({ label, text }) => (
            <div key={label} className="flex gap-1.5">
              <dt className="shrink-0">{label}：</dt>
              <dd className="min-w-0 text-foreground/90">{stripBriefMarkdown(text)}</dd>
            </div>
          ))}
          {evidence.length > 0 && (
            <div className="flex gap-1.5">
              <dt className="shrink-0">证据：</dt>
              <dd className="min-w-0">
                {evidence.map((text, index) => <p key={index}>{text}</p>)}
              </dd>
            </div>
          )}
        </dl>
      )}
    </>
  );
}
