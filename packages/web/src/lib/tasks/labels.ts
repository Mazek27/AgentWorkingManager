/**
 * Label colours (CONTRACT "Labels"): each palette key maps to literal Tailwind classes (so the build sees them) that
 * resolve to theme tokens, so one class serves both themes. Six keys reuse AWM tones, six use the `label-*` tokens.
 */
import { LABEL_COLORS, type Label, type LabelColor } from '@awm/shared';

export interface LabelColorClasses {
  /** Background + text of a chip. */
  chip: string;
  /** Solid swatch (the chip's text colour as a background). */
  swatch: string;
  /** Text colour alone (the chip's text colour; a card title) and a border in the same colour. */
  text: string;
  border: string;
}

export const LABEL_COLOR_CLASSES: Record<LabelColor, LabelColorClasses> = {
  gray: {
    chip: 'bg-chip text-fg-body',
    swatch: 'bg-fg-body',
    text: 'text-fg-body',
    border: 'border-fg-body',
  },
  red: {
    chip: 'bg-red-bg text-red-text',
    swatch: 'bg-red-text',
    text: 'text-red-text',
    border: 'border-red-text',
  },
  orange: {
    chip: 'bg-label-orange-bg text-label-orange-fg',
    swatch: 'bg-label-orange-fg',
    text: 'text-label-orange-fg',
    border: 'border-label-orange-fg',
  },
  amber: {
    chip: 'bg-amber-chip text-amber-text',
    swatch: 'bg-amber-text',
    text: 'text-amber-text',
    border: 'border-amber-text',
  },
  yellow: {
    chip: 'bg-label-yellow-bg text-label-yellow-fg',
    swatch: 'bg-label-yellow-fg',
    text: 'text-label-yellow-fg',
    border: 'border-label-yellow-fg',
  },
  lime: {
    chip: 'bg-label-lime-bg text-label-lime-fg',
    swatch: 'bg-label-lime-fg',
    text: 'text-label-lime-fg',
    border: 'border-label-lime-fg',
  },
  green: {
    chip: 'bg-green-chip text-green-text',
    swatch: 'bg-green-text',
    text: 'text-green-text',
    border: 'border-green-text',
  },
  teal: {
    chip: 'bg-label-teal-bg text-label-teal-fg',
    swatch: 'bg-label-teal-fg',
    text: 'text-label-teal-fg',
    border: 'border-label-teal-fg',
  },
  cyan: {
    chip: 'bg-label-cyan-bg text-label-cyan-fg',
    swatch: 'bg-label-cyan-fg',
    text: 'text-label-cyan-fg',
    border: 'border-label-cyan-fg',
  },
  blue: {
    chip: 'bg-accent-chip text-accent-text',
    swatch: 'bg-accent-text',
    text: 'text-accent-text',
    border: 'border-accent-text',
  },
  violet: {
    chip: 'bg-purple-chip text-purple-text',
    swatch: 'bg-purple-text',
    text: 'text-purple-text',
    border: 'border-purple-text',
  },
  pink: {
    chip: 'bg-label-pink-bg text-label-pink-fg',
    swatch: 'bg-label-pink-fg',
    text: 'text-label-pink-fg',
    border: 'border-label-pink-fg',
  },
};

/** Border + title classes of a task's effective app type (own or inherited); null for an untyped task. */
export function appTypeClasses(task: {
  appType?: { color: LabelColor } | null;
}): { border: string; text: string } | null {
  const c = task.appType ? LABEL_COLOR_CLASSES[task.appType.color] : null;
  return c ? { border: c.border, text: c.text } : null;
}

/** The first palette colour none of `labels` uses, else `gray` (the server's default for a new label). */
export function firstUnusedColor(labels: readonly Pick<Label, 'color'>[]): LabelColor {
  const used = new Set(labels.map((l) => l.color));
  return LABEL_COLORS.find((c) => !used.has(c)) ?? 'gray';
}

/**
 * Options of the List / Board "Labels" filter: "No labels" (`none`), the project's labels, then ids the URL names
 * that the project does not have ("Unknown label", so they can be unticked).
 */
export function labelFilterOptions(
  labels: readonly Pick<Label, 'id' | 'name'>[],
  selected: string[] | 'none',
): { value: string; label: string; textValue: string }[] {
  const unknown = selected === 'none' ? [] : selected.filter((id) => !labels.some((l) => l.id === id));
  return [
    { value: 'none', label: 'No labels', textValue: 'No labels' },
    ...labelOptions(labels),
    ...unknown.map((id) => ({ value: id, label: 'Unknown label', textValue: 'Unknown label' })),
  ];
}

/** The MultiSelect value of a label filter (`none` is its own option). */
export const labelFilterValue = (filter: string[] | 'none'): string[] => (filter === 'none' ? ['none'] : filter);

/**
 * The label filter after a MultiSelect pick: ticking "No labels" replaces the ids with `none`; ticking a label while
 * `none` is on replaces `none` with the picked ids.
 */
export function pickLabelFilter(prev: string[] | 'none', next: string[]): string[] | 'none' {
  if (prev !== 'none' && next.includes('none')) return 'none';
  return next.filter((v) => v !== 'none');
}

/** MultiSelect options for the project's labels (value = id), in the given order (the API sorts by name). */
export function labelOptions(
  labels: readonly Pick<Label, 'id' | 'name'>[],
): { value: string; label: string; textValue: string }[] {
  return labels.map((l) => ({ value: l.id, label: l.name, textValue: l.name }));
}
