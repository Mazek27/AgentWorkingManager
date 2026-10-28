import type { TipsReportData, TipsSectionId } from '@awm/shared';
import { mdEscape } from './digest-markdown.js';

/** One line of user text: whitespace collapsed, Markdown escaped. */
const oneLine = (text: string) => mdEscape(text.replace(/\s+/g, ' ').trim());

/** `2026-03-01 10:00` (UTC) from an ISO timestamp. */
const stamp = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What an item's count means, per section. */
const COUNT_NOUN: Record<TipsSectionId, string> = {
  friction: 'handoff',
  checks: 'failed run',
  flaky: 'retried pass',
  budget: 'warning',
  overlaps: 'warning',
  path_conflicts: 'conflict',
  auto_resume: 'attempt',
};

/** Markdown of a tips report (pure): title, window, totals, then one heading per non-empty section. */
export function renderTipsMarkdown(data: TipsReportData, opts: { title: string }): string {
  const t = data.totals;
  const lines: string[] = [
    `# ${oneLine(opts.title)}`,
    `_${stamp(data.windowStart)} to ${stamp(data.windowEnd)} UTC_`,
    '',
    `**Totals:** ${[
      plural(t.checks, 'check'),
      `${t.checkFailures} failed`,
      plural(t.flakyTests, 'flaky test'),
      plural(t.retros, 'retro'),
      plural(t.warnings, 'warning'),
    ].join(' · ')}`,
  ];
  if (data.sections.length === 0) {
    lines.push('', 'Nothing to improve in this window.');
    return lines.join('\n');
  }
  for (const s of data.sections) {
    lines.push('', `## ${oneLine(s.title)}`);
    for (const item of s.items) {
      const detail = item.detail ? `: ${oneLine(item.detail)}` : '';
      lines.push(`- **${oneLine(item.label)}** (${plural(item.count, COUNT_NOUN[s.id])})${detail}`);
    }
  }
  return lines.join('\n');
}
