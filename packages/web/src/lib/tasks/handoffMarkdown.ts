import type { TaskSummary } from '@awm/shared';

/** A handoff as Markdown for the clipboard: Changed, Files (code spans) and Remaining sections. */
export function handoffMarkdown(summary: Pick<TaskSummary, 'changed' | 'files' | 'remaining'>): string {
  const parts = ['## Changed', '', summary.changed.trim()];
  if (summary.files.length > 0) {
    parts.push('', '## Files', '', ...summary.files.map((f) => `- \`${f}\``));
  }
  parts.push('', '## Remaining', '', summary.remaining.trim() || 'nothing');
  return `${parts.join('\n')}\n`;
}

/** A note entry as Markdown: a bold author / time line over the body. */
export function noteMarkdown(author: string, createdAt: string, body: string): string {
  return `**${author}** · ${createdAt}\n\n${body.trim()}\n`;
}
