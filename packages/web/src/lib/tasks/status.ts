/**
 * The single source of status labels, order and colours (badge, dot, text, stacked bars, subtask marks, inbox
 * glyphs). Every class resolves to a theme token of index.css.
 */
import type { Status } from '@awm/shared';
import type { BadgeTone, DotTone } from '@/lib/common/tones';

/** Display order of the statuses: kanban columns, stacked status bars, metrics legends. */
export const STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'in_review', 'done'] as const satisfies readonly Status[];

/**
 * The board's columns: every status, `in_review` only when `showReview` (the project's review gate is on, or tasks are
 * still in review after it was turned off; CONTRACT "Review gate").
 */
export function boardStatuses(showReview: boolean): Status[] {
  return STATUS_ORDER.filter((s) => s !== 'in_review' || showReview);
}

/**
 * Whether a project's board shows (and fetches) the In review column: with the review gate, or while `inReview` tasks
 * are still in review (CONTRACT "Review gate"). A project without either makes no In review query.
 */
export function showReviewColumn(reviewRequired: boolean | undefined, inReview: number): boolean {
  return !!reviewRequired || inReview > 0;
}

export interface StatusStyle {
  /** `To do`, `In progress`, `Blocked`, `In review`, `Done`. */
  label: string;
  /** Badge / chip tone (status badge, webhook status filter). */
  badge: BadgeTone;
  /** Dot / column-square tone (board column headers, dependency dots). */
  dot: DotTone;
  /** Text colour of the status select on the task page. */
  text: string;
  /**
   * Stacked-bar segment colours: `projects` uses the column colours (todo `col-todo`, blocked `amber`); `metrics`
   * lightens todo (`dot-idle`) and blocked (`amber-bar`).
   */
  bar: { projects: string; metrics: string };
  /** The subtask status box (glyph + box classes) on the task page. */
  mark: { glyph: string; className: string };
  /** Subtask glyph of the inbox task summary. */
  glyph: { glyph: string; className: string };
  /** Graph tab node (SVG): box fill, box stroke and status-text fill. */
  graph: { fill: string; stroke: string; text: string };
}

export const STATUS_STYLE: Record<Status, StatusStyle> = {
  todo: {
    label: 'To do',
    badge: 'neutral',
    dot: 'todo',
    text: 'text-fg',
    bar: { projects: 'bg-col-todo', metrics: 'bg-dot-idle' },
    mark: { glyph: '', className: 'border-line-input text-transparent' },
    glyph: { glyph: '○', className: 'text-col-todo' },
    graph: { fill: 'fill-chip', stroke: 'stroke-col-todo', text: 'fill-fg-body' },
  },
  in_progress: {
    label: 'In progress',
    badge: 'accent',
    dot: 'accent',
    text: 'text-accent-text',
    bar: { projects: 'bg-accent', metrics: 'bg-accent' },
    mark: { glyph: '~', className: 'border-accent bg-accent-chip text-accent-text' },
    glyph: { glyph: '●', className: 'text-accent' },
    graph: { fill: 'fill-accent-chip', stroke: 'stroke-accent', text: 'fill-accent-text' },
  },
  blocked: {
    label: 'Blocked',
    badge: 'amber',
    dot: 'amber',
    text: 'text-amber-text',
    bar: { projects: 'bg-amber', metrics: 'bg-amber-bar' },
    mark: { glyph: '!', className: 'border-amber bg-amber-chip text-amber-text' },
    glyph: { glyph: '●', className: 'text-amber' },
    graph: { fill: 'fill-amber-chip', stroke: 'stroke-amber', text: 'fill-amber-text' },
  },
  in_review: {
    label: 'In review',
    badge: 'purple',
    dot: 'purple',
    text: 'text-purple-text',
    bar: { projects: 'bg-purple', metrics: 'bg-purple' },
    // Subtasks never take in_review; the mark / glyph only complete the record (not `?`: that reads like "needs input").
    mark: { glyph: '◎', className: 'border-purple bg-purple-chip text-purple-text' },
    glyph: { glyph: '◐', className: 'text-purple' },
    graph: { fill: 'fill-purple-chip', stroke: 'stroke-purple', text: 'fill-purple-text' },
  },
  done: {
    label: 'Done',
    badge: 'green',
    dot: 'green',
    text: 'text-green-text',
    bar: { projects: 'bg-green', metrics: 'bg-green' },
    mark: { glyph: '✓', className: 'border-green bg-green text-white' },
    glyph: { glyph: '✓', className: 'font-bold text-green' },
    graph: { fill: 'fill-green-chip', stroke: 'stroke-green', text: 'fill-green-text' },
  },
};

export function statusLabel(status: Status): string {
  return STATUS_STYLE[status].label;
}
