import type { TaskSummary } from '@awm/shared';

type HandoffLists = Pick<TaskSummary, 'followUps' | 'ownerActions' | 'notVerified'>;

/** The stated typed lists of a handoff as titled text lines; an absent list is left out, an empty one stays. */
export function handoffLists(s: HandoffLists): { title: string; items: string[] }[] {
  return [
    { title: 'Follow-ups', items: s.followUps?.map((f) => `${f.title} (${f.why})`) },
    { title: 'For the owner', items: s.ownerActions?.map((o) => o.text) },
    { title: 'Not verified', items: s.notVerified },
  ].flatMap(({ title, items }) => (items ? [{ title, items }] : []));
}

/** A handoff as Markdown for the clipboard: Changed, Files (code spans), Remaining and the typed list sections. */
export function handoffMarkdown(summary: Pick<TaskSummary, 'changed' | 'files' | 'remaining'> & HandoffLists): string {
  const parts = ['## Changed', '', summary.changed.trim()];
  if (summary.files.length > 0) {
    parts.push('', '## Files', '', ...summary.files.map((f) => `- \`${f}\``));
  }
  parts.push('', '## Remaining', '', summary.remaining.trim() || 'nothing');
  for (const { title, items } of handoffLists(summary)) {
    parts.push('', `## ${title}`, '', ...(items.length > 0 ? items.map((i) => `- ${i}`) : ['none']));
  }
  return `${parts.join('\n')}\n`;
}

/** A note entry as Markdown: a bold author / time line over the body. */
export function noteMarkdown(author: string, createdAt: string, body: string): string {
  return `**${author}** · ${createdAt}\n\n${body.trim()}\n`;
}
