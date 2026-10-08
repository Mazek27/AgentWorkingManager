/**
 * The single source of status labels, order and colours (badge, dot, text, stacked bars, subtask marks, inbox
 * glyphs). Every class resolves to a theme token of index.css.
 */
import type { Status } from '@awm/shared';
import { BADGE_TONE_CLASSES, type BadgeTone, type DotTone } from './tones';

/** Display order of the statuses: kanban columns, stacked status bars, metrics legends. */
export const STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'done'] as const satisfies readonly Status[];

export interface StatusStyle {
  /** `To do`, `In progress`, `Blocked`, `Done`. */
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
  },
  in_progress: {
    label: 'In progress',
    badge: 'accent',
    dot: 'accent',
    text: 'text-accent-text',
    bar: { projects: 'bg-accent', metrics: 'bg-accent' },
    mark: { glyph: '~', className: 'border-accent bg-accent-chip text-accent-text' },
    glyph: { glyph: '●', className: 'text-accent' },
  },
  blocked: {
    label: 'Blocked',
    badge: 'amber',
    dot: 'amber',
    text: 'text-amber-text',
    bar: { projects: 'bg-amber', metrics: 'bg-amber-bar' },
    mark: { glyph: '!', className: 'border-amber bg-amber-chip text-amber-text' },
    glyph: { glyph: '●', className: 'text-amber' },
  },
  done: {
    label: 'Done',
    badge: 'green',
    dot: 'green',
    text: 'text-green-text',
    bar: { projects: 'bg-green', metrics: 'bg-green' },
    mark: { glyph: '✓', className: 'border-green bg-green text-white' },
    glyph: { glyph: '✓', className: 'font-bold text-green' },
  },
};

export function statusLabel(status: Status): string {
  return STATUS_STYLE[status].label;
}

/** Badge colours of a status (background + text of its `badge` tone). */
export function statusClasses(status: Status): string {
  return BADGE_TONE_CLASSES[STATUS_STYLE[status].badge];
}

/** The status a click on the subtask status box moves to (todo → in progress → done → todo; blocked → in progress). */
export const NEXT_STATUS: Record<Status, Status> = {
  todo: 'in_progress',
  in_progress: 'done',
  done: 'todo',
  blocked: 'in_progress',
};
