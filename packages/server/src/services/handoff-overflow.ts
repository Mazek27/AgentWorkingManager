import { SUMMARY_TEXT_MAX } from '@awm/shared';

/** Where the cut of an over-long handoff field ends (leaves room for the pointer line). */
const CUT_AT = 1800;

/**
 * Cuts `text` to at most SUMMARY_TEXT_MAX chars: the first ~1800 chars, ended at the last paragraph boundary (else the
 * last newline, else the last space, else hard), plus a pointer to the document holding the full text.
 * Text within the limit is returned unchanged.
 */
export function cutSummaryText(text: string, docName: string): string {
  if (text.length <= SUMMARY_TEXT_MAX) return text;
  const head = text.slice(0, CUT_AT);
  const at = [head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), head.lastIndexOf(' ')].find((i) => i > 0);
  const kept = (at === undefined ? head : head.slice(0, at)).trim();
  return `${kept}\n\n(full text in document \`${docName}\`)`;
}

/** Markdown body of the handoff document. */
export function handoffDocument(
  date: string,
  s: { changed: string; remaining: string; files: readonly string[] },
): string {
  const files = s.files.length ? s.files.map((f) => `- \`${f}\``).join('\n') : 'None';
  return `# Handoff ${date}\n\n## Changed\n\n${s.changed}\n\n## Remaining\n\n${s.remaining || 'None'}\n\n## Files\n\n${files}\n`;
}
