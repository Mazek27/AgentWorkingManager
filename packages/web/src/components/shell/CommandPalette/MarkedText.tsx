import { splitMarks } from '@/lib/nav/search';

/** A search hit title / snippet with its matched terms highlighted (`<mark>`; no HTML from the server). */
export function MarkedText({ text }: { text: string }) {
  return (
    <>
      {splitMarks(text).map((part, i) =>
        part.mark ? (
          <mark key={i} className="rounded-sm bg-amber-chip px-0.5 text-amber-text">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}
