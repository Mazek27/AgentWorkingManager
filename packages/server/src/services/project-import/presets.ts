/**
 * CSV presets (plan 3.4): header synonyms (normalised with `normaliseValue`: lower-case, trimmed, `_` / `-` / spaces
 * collapsed) -> import field, per source tool. The best preset is the one with the most matched headers (>= 2).
 */
import type { ImportField, ImportPreset } from '@awm/shared';
import { normaliseValue } from './value-maps.js';

/** How a column's cells are read beyond the field itself. */
export type ColumnHint = /** `estimate` cells are seconds (Jira `Original Estimate`). */ 'seconds';

export interface ColumnSpec {
  field: ImportField;
  hint?: ColumnHint;
}

type PresetTable = Record<string, ImportField | ColumnSpec>;

const AWM: PresetTable = {
  ref: 'ref',
  title: 'title',
  description: 'description',
  status: 'status',
  priority: 'priority',
  estimate: 'estimate',
  labels: 'labels',
  milestone: 'milestone',
  'blocked by': 'blocked_by',
  archived: 'archived',
  'created at': 'created_at',
  'completed at': 'completed_at',
  notes: 'notes',
  subtasks: 'subtasks',
  'external ref': 'external_ref',
  'summary changed': 'summary_changed',
  'summary remaining': 'summary_remaining',
  files: 'files',
  commits: 'commits',
  prs: 'prs',
  key: 'key',
  parent: 'parent',
  'due date': 'due_date',
  sprint: 'sprint',
  criteria: 'criteria',
};

const JIRA: PresetTable = {
  summary: 'title',
  description: 'description',
  status: 'status',
  priority: 'priority',
  labels: 'labels',
  'issue key': 'ref',
  'original estimate': { field: 'estimate', hint: 'seconds' },
  'due date': 'due_date',
  created: 'created_at',
  parent: 'parent',
  sprint: 'sprint',
};

const ASANA: PresetTable = {
  name: 'title',
  notes: 'description',
  'section/column': 'status',
  'completed at': 'completed_at',
  tags: 'labels',
  'parent task': 'parent',
  'due date': 'due_date',
  'task id': 'ref',
  'created at': 'created_at',
};

const TRELLO: PresetTable = {
  'card name': 'title',
  'card description': 'description',
  'list name': 'status',
  labels: 'labels',
  checklist: 'subtasks',
  'checklist items': 'subtasks',
  'due date': 'due_date',
  'card id': 'ref',
  'card url': 'external_ref',
};

/** Extra title headers of a file that matches no preset (the AWM names still apply). */
const GENERIC_EXTRA: PresetTable = { name: 'title', task: 'title', subject: 'title' };

const PRESETS: Record<Exclude<ImportPreset, 'generic'>, PresetTable> = {
  jira: JIRA,
  asana: ASANA,
  'trello-csv': TRELLO,
  awm: AWM,
};
/** Tie-break order: the foreign tools are more specific than the AWM names they share. */
const PRESET_ORDER: Exclude<ImportPreset, 'generic'>[] = ['jira', 'asana', 'trello-csv', 'awm'];

export const normaliseHeader = (header: string): string => normaliseValue(header);

const toSpec = (v: ImportField | ColumnSpec): ColumnSpec => (typeof v === 'string' ? { field: v } : v);

/** The column spec a preset gives a header (`generic` = the AWM names plus a few title synonyms), if any. */
export function presetSpec(preset: ImportPreset, header: string): ColumnSpec | undefined {
  const custom = /^\s*field:\s*(.{1,100}?)\s*$/i.exec(header);
  if (custom) return { field: `field:${custom[1]}` };
  const key = normaliseHeader(header);
  const table = preset === 'generic' ? { ...GENERIC_EXTRA, ...AWM } : PRESETS[preset];
  return Object.hasOwn(table, key) ? toSpec(table[key]!) : undefined;
}

/** The preset matching most of the headers (at least 2, ties by `PRESET_ORDER`), else `generic`. */
export function detectPreset(headers: readonly string[]): ImportPreset {
  const keys = new Set(headers.map(normaliseHeader));
  let best: ImportPreset = 'generic';
  let bestScore = 1;
  for (const name of PRESET_ORDER) {
    let score = 0;
    for (const k of keys) if (Object.hasOwn(PRESETS[name], k)) score++;
    if (score > bestScore) {
      best = name;
      bestScore = score;
    }
  }
  return best;
}
