/**
 * Board review helpers (Settings "Board review", Overview card): labels of the finding kinds, the grouping of a
 * report's findings and the settings form state <-> REST input mapping.
 */
import {
  DEFAULT_REVIEW_CRON,
  DEFAULT_REVIEW_THRESHOLDS,
  DEFAULT_UNASSIGN_DAYS,
  REVIEW_FINDING_KINDS,
  type ReviewFinding,
  type ReviewFindingKind,
  type ReviewReport,
  type ReviewSettings,
  type SetReviewSettingsInput,
} from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';
import type { RunsPreview } from '@/lib/projects/schedules';

export const REVIEW_KIND_LABELS: Record<ReviewFindingKind, string> = {
  stale_in_progress: 'Stale in progress',
  thin_todo: 'Thin descriptions',
  duplicate_title: 'Possible duplicates',
  orphaned: 'Orphaned',
  old_question: 'Old questions',
  overdue_milestone: 'Overdue milestones',
  unassigned_in_progress: 'Unassigned in progress',
};

export const REVIEW_KIND_TONES: Record<ReviewFindingKind, BadgeTone> = {
  stale_in_progress: 'amber',
  thin_todo: 'neutral',
  duplicate_title: 'purple',
  orphaned: 'red',
  old_question: 'purple',
  overdue_milestone: 'red',
  unassigned_in_progress: 'red',
};

export interface ReviewGroup {
  kind: ReviewFindingKind;
  /** All findings of the kind (the report's `counts`). */
  count: number;
  items: ReviewFinding[];
  /** Findings counted but not listed (the report cuts each kind). */
  more: number;
}

/** Non-empty kinds in REVIEW_FINDING_KINDS order with their listed items and the number not listed. */
export function groupReviewFindings(report: Pick<ReviewReport, 'counts' | 'findings'>): ReviewGroup[] {
  const groups: ReviewGroup[] = [];
  for (const kind of REVIEW_FINDING_KINDS) {
    const items = report.findings.items.filter((f) => f.kind === kind);
    const count = Math.max(report.counts[kind] ?? 0, items.length);
    if (count === 0) continue;
    groups.push({ kind, count, items, more: Math.max(0, count - items.length) });
  }
  return groups;
}

/** Edit state of the form; numbers stay strings while typing. */
export interface ReviewFormState {
  enabled: boolean;
  cron: string;
  timezone: string;
  staleDays: string;
  questionDays: string;
  minSteps: string;
  duplicateThreshold: string;
  unassignDays: string;
  allowProposals: boolean;
  postMessage: boolean;
}

export function reviewFormFrom(s: ReviewSettings): ReviewFormState {
  return {
    enabled: s.enabled,
    cron: s.cron,
    timezone: s.timezone,
    staleDays: String(s.staleDays),
    questionDays: String(s.questionDays),
    minSteps: String(s.minSteps),
    duplicateThreshold: String(s.duplicateThreshold),
    unassignDays: String(s.unassignDays),
    allowProposals: s.allowProposals,
    postMessage: s.postMessage,
  };
}

/** The form defaults of a project without a saved schedule: off, default cron and thresholds. */
export function defaultReviewForm(timezone: string): ReviewFormState {
  return {
    enabled: false,
    cron: DEFAULT_REVIEW_CRON,
    timezone,
    staleDays: String(DEFAULT_REVIEW_THRESHOLDS.staleDays),
    questionDays: String(DEFAULT_REVIEW_THRESHOLDS.questionDays),
    minSteps: String(DEFAULT_REVIEW_THRESHOLDS.minSteps),
    duplicateThreshold: String(DEFAULT_REVIEW_THRESHOLDS.duplicateThreshold),
    unassignDays: String(DEFAULT_UNASSIGN_DAYS),
    allowProposals: false,
    postMessage: true,
  };
}

/** React key: the saved configuration only (run bookkeeping must not remount the form and drop edits). */
export function reviewFormKey(s: ReviewSettings): string {
  return JSON.stringify(reviewFormFrom(s));
}

const intIn = (v: string, min: number, max: number) => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;

export type ReviewFormErrors = Partial<
  Record<'staleDays' | 'questionDays' | 'minSteps' | 'duplicateThreshold' | 'unassignDays', string>
>;

/** Per-field validity (bounds of the shared schema: days 1..90, minSteps 0..10, threshold 0.5..1). */
export function reviewFormErrors(f: ReviewFormState): ReviewFormErrors {
  const out: ReviewFormErrors = {};
  if (!intIn(f.staleDays, 1, 90)) out.staleDays = 'Whole days, 1 to 90.';
  if (!intIn(f.questionDays, 1, 90)) out.questionDays = 'Whole days, 1 to 90.';
  if (!intIn(f.unassignDays, 1, 90)) out.unassignDays = 'Whole days, 1 to 90.';
  if (!intIn(f.minSteps, 0, 10)) out.minSteps = 'A whole number, 0 to 10.';
  const t = Number(f.duplicateThreshold);
  if (f.duplicateThreshold.trim() === '' || !Number.isFinite(t) || t < 0.5 || t > 1)
    out.duplicateThreshold = 'A number from 0.5 to 1.';
  return out;
}

export function canSubmitReview(f: ReviewFormState, preview: RunsPreview): boolean {
  return (
    Object.keys(reviewFormErrors(f)).length === 0 &&
    f.cron.trim() !== '' &&
    f.timezone.trim() !== '' &&
    preview.error === null
  );
}

export function toSetReviewInput(f: ReviewFormState): SetReviewSettingsInput {
  return {
    enabled: f.enabled,
    cron: f.cron.trim(),
    timezone: f.timezone.trim(),
    staleDays: Number(f.staleDays),
    questionDays: Number(f.questionDays),
    minSteps: Number(f.minSteps),
    duplicateThreshold: Number(f.duplicateThreshold),
    unassignDays: Number(f.unassignDays),
    allowProposals: f.allowProposals,
    postMessage: f.postMessage,
  };
}

/** The form differs from the settings (no stored row = the defaults, so any edit of them counts as dirty). */
export function isReviewFormDirty(f: ReviewFormState, cur: ReviewSettings): boolean {
  const c = reviewFormFrom(cur);
  return (Object.keys(c) as Array<keyof ReviewFormState>).some((k) =>
    typeof c[k] === 'string' ? String(f[k]).trim() !== c[k] : f[k] !== c[k],
  );
}

/** The schedule was turned off by repeated failures (`enabled` but no next run). */
export function isReviewAutoDisabled(
  s: Pick<ReviewSettings, 'enabled' | 'nextRunAt' | 'consecutiveFailures'>,
): boolean {
  return s.enabled && s.nextRunAt === null && s.consecutiveFailures > 0;
}
