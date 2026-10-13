import type { FieldType } from '@awm/shared';

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  text: 'Text',
  number: 'Number',
  date: 'Date',
  choice: 'Choice',
  multi_choice: 'Multi-choice',
  boolean: 'Yes / no',
};

/** The four per-field display / behaviour flags, in the order the form and the row chips show them. */
export const FIELD_FLAGS = [
  { key: 'onCard', label: 'On card', formLabel: 'On the card' },
  { key: 'inList', label: 'In list', formLabel: 'In the list' },
  { key: 'filterable', label: 'Filterable', formLabel: 'Filterable' },
  { key: 'required', label: 'Required', formLabel: 'Required' },
] as const;
