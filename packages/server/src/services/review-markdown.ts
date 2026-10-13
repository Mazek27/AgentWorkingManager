import { REVIEW_FINDING_KINDS, type ReviewFinding, type ReviewFindingKind, type ReviewReport } from '@awm/shared';
import { mdEscape } from './digest-markdown.js';

/** Human label of a finding kind (messages, Markdown). */
export const REVIEW_KIND_LABEL: Record<ReviewFindingKind, string> = {
  stale_in_progress: 'stale in progress',
  thin_todo: 'thin todo',
  duplicate_title: 'duplicate title',
  orphaned: 'orphaned',
  old_question: 'old question',
  overdue_milestone: 'overdue milestone',
};

/** Section heading of a finding kind. */
const KIND_TITLE: Record<ReviewFindingKind, string> = {
  stale_in_progress: 'Stale in progress',
  thin_todo: 'Thin todo',
  duplicate_title: 'Duplicate titles',
  orphaned: 'Orphaned',
  old_question: 'Old questions',
  overdue_milestone: 'Overdue milestones',
};

const oneLine = (text: string) => mdEscape(text.replace(/\s+/g, ' ').trim());

/** One Markdown list line (without the `- `): `**title** (kind, 4 d): detail`. User text is escaped. */
export function reviewFindingLine(f: ReviewFinding): string {
  const age = f.ageDays !== undefined ? `, ${f.ageDays} d` : '';
  return `**${oneLine(f.title)}** (${REVIEW_KIND_LABEL[f.kind]}${age}): ${oneLine(f.detail)}`;
}

/** "2 stale in progress, 1 thin todo" (kinds with findings only, in REVIEW_FINDING_KINDS order). */
export function reviewCountsText(report: Pick<ReviewReport, 'counts'>): string {
  return REVIEW_FINDING_KINDS.filter((k) => (report.counts[k] ?? 0) > 0)
    .map((k) => `${report.counts[k]} ${REVIEW_KIND_LABEL[k]}`)
    .join(', ');
}

/** Markdown of a board review report (pure; one section per kind with findings). */
export function renderReviewMarkdown(r: ReviewReport): string {
  const t = r.settings;
  const lines: string[] = [
    `# ${oneLine(r.project.name)} board review`,
    `_${r.generatedAt.slice(0, 10)} ${r.generatedAt.slice(11, 16)} UTC; stale after ${t.staleDays} d, questions after ${t.questionDays} d, min ${t.minSteps} steps, duplicates at ${t.duplicateThreshold}_`,
  ];
  if (r.total === 0) {
    lines.push('', 'No findings.');
    return lines.join('\n');
  }
  for (const kind of REVIEW_FINDING_KINDS) {
    const n = r.counts[kind] ?? 0;
    if (n === 0) continue;
    const items = r.findings.items.filter((f) => f.kind === kind);
    lines.push('', `## ${KIND_TITLE[kind]} (${n})`);
    for (const f of items) lines.push(`- ${reviewFindingLine(f)}`);
    if (n > items.length) lines.push(`- … and ${n - items.length} more`);
  }
  return lines.join('\n');
}
