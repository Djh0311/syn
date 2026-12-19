import { morningCardDetailRows, type MorningContentCard } from "./morningCardContent";

export function MorningCardDetails({ card, stripBriefMarkdown }: {
  card: MorningContentCard;
  stripBriefMarkdown: (raw: string) => string;
}) {
  const rows = morningCardDetailRows(card);
  const evidence = card.evidence ?? [];
  if (rows.length === 0 && evidence.length === 0) return null;
  return (
    <dl className="mt-1.5 space-y-1 text-[11.5px] leading-5 text-muted-foreground">
      {rows.map(({ label, text }) => (
        <div key={label} className="flex gap-1.5">
          <dt className="shrink-0">{label}：</dt>
          <dd className="min-w-0 break-words text-foreground/90">{stripBriefMarkdown(text)}</dd>
        </div>
      ))}
      {evidence.length > 0 && (
        <div className="flex gap-1.5">
          <dt className="shrink-0">证据：</dt>
          <dd className="min-w-0 break-words">
            {evidence.map((text, index) => <p key={index}>{text}</p>)}
          </dd>
        </div>
      )}
    </dl>
  );
}
