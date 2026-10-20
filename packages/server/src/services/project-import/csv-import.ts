/**
 * CSV import (plan 3.4): column mapping, the awm / jira / asana / trello-csv / generic presets and the value maps.
 *
 * Columns are mapped by header name (preset synonyms) or by `options.columns` (per column INDEX, null = ignore, wins
 * over the detection). Several columns may feed one multi-valued field (Jira repeats `Labels`); for single-valued
 * fields the first non-empty cell wins. Row numbers in issues are the record ordinal in the file, the header being
 * row 1 (blank lines are not counted, embedded newlines are).
 */
import type { ImportOptions, ImportPreset, ImportResult, Priority, Status, SubtaskStatus } from '@awm/shared';
import { InvalidInputError } from '../../errors.js';
import { parseCsv, splitList, unguardCell } from '../csv.js';
import {
  type DraftSubtask,
  type DraftTask,
  draftSubtask,
  draftTask,
  emptyDraft,
  fail,
  type ImportDraft,
  warn,
} from './draft.js';
import { type ColumnSpec, detectPreset, presetSpec } from './presets.js';
import {
  mapPriority,
  mapStatus,
  normaliseValue,
  parseBool,
  parseDateOnly,
  parseEstimate,
  parseTimestamp,
} from './value-maps.js';

/** A parsed CSV file: the draft plus the preview extras the service copies into `ImportResult`. */
export type CsvImportDraft = ImportDraft & {
  /** One entry per column: header, the mapped field (null = ignored) and up to 3 sample values. */
  columns: NonNullable<ImportResult['columns']>;
  detected: { preset: ImportPreset };
  /** Distinct values of the status column and what they map to (null = unmapped: todo + warning). */
  statusValues: NonNullable<ImportResult['statusValues']>;
};

const MAX_COLUMNS = 500;
const SAMPLE_VALUES = 3;
const SAMPLE_CHARS = 100;
/** Fields several columns may feed (merged in column order). */
const MULTI_FIELDS = new Set<string>(['labels', 'blocked_by', 'subtasks', 'files', 'commits', 'prs', 'criteria']);
const FIELD_PREFIX = 'field:';

const SUBTASK_MARKS: Record<string, SubtaskStatus> = {
  ' ': 'todo',
  '~': 'in_progress',
  x: 'done',
  X: 'done',
  '!': 'blocked',
};

/** `subtasks` cell: one subtask per line, `[ ] title` / `[~]` / `[x]` / `[!]`; a plain line is a todo subtask. */
function parseSubtaskLines(cell: string): DraftSubtask[] {
  const out: DraftSubtask[] = [];
  for (const line of cell.split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s+)?\[([ ~xX!])\]\s*(.*)$/.exec(line);
    const title = (m ? m[2]! : line).trim();
    if (title === '') continue;
    out.push(draftSubtask(title, { status: m ? SUBTASK_MARKS[m[1]!]! : 'todo' }));
  }
  return out;
}

/**
 * `criteria` cell: items `[x] text` / `[ ] text`. An AWM export joins them with `; ` (`splitList`, guarded cell);
 * other files split on `;` / newlines. An item without a mark is an unticked criterion (the whole item is the text).
 */
function parseCriteriaCell(cell: string, isAwm: boolean): { text: string; done: boolean }[] {
  const items = isAwm ? splitList(unguardCell(cell)) : cell.split(/[;\r\n]/);
  return items.flatMap((item) => {
    const m = /^\s*\[( |x|X)\] ?(.*)$/s.exec(item);
    const text = (m ? m[2]! : item).trim();
    return text === '' ? [] : [{ text, done: m ? m[1] !== ' ' : false }];
  });
}

const uniq = (items: string[]): string[] => [...new Set(items)];

/** Parses a CSV file into a draft. InvalidInputError (400) for a file it cannot read. */
export function parseCsvImport(content: string, options: ImportOptions): CsvImportDraft {
  const rows = parseCsv(content, options.delimiter);
  if (rows.length === 0) throw new InvalidInputError('The CSV file is empty');
  const hasHeader = options.hasHeader !== false;
  const headerRow = hasHeader ? rows[0]! : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const rowBase = hasHeader ? 2 : 1; // row number of dataRows[0]
  const width = Math.max(headerRow.length, ...dataRows.map((r) => r.length));
  if (width > MAX_COLUMNS) throw new InvalidInputError(`Too many columns (max ${MAX_COLUMNS})`);

  const headers = Array.from({ length: width }, (_, i) => headerRow[i]?.trim() || `Column ${i + 1}`);
  const preset: ImportPreset = hasHeader ? detectPreset(headerRow) : 'generic';
  const isAwm = preset === 'awm';

  // Column -> spec: the user's mapping wins, else the preset's synonyms (first column of a single-valued field).
  const specs: (ColumnSpec | null)[] = [];
  const taken = new Set<string>();
  for (let i = 0; i < width; i++) {
    const override = options.columns?.[i];
    const byHeader = hasHeader && headerRow[i] !== undefined ? presetSpec(preset, headerRow[i]!) : undefined;
    if (override !== undefined) {
      specs.push(
        override === null
          ? null
          : { field: override, ...(byHeader?.field === override && byHeader.hint ? { hint: byHeader.hint } : {}) },
      );
    } else if (byHeader && (byHeader.hint || MULTI_FIELDS.has(byHeader.field) || !taken.has(byHeader.field))) {
      if (!byHeader.hint) taken.add(byHeader.field);
      specs.push(byHeader);
    } else specs.push(null);
  }

  const draft: CsvImportDraft = {
    ...emptyDraft(),
    columns: headers.map((header, index) => ({
      index,
      header,
      field: specs[index]?.field ?? null,
      sample: dataRows
        .map((r) => (r[index] ?? '').trim())
        .filter((v) => v !== '')
        .slice(0, SAMPLE_VALUES)
        .map((v) => v.slice(0, SAMPLE_CHARS)),
    })),
    detected: { preset },
    fieldCells: isAwm ? 'awm' : 'loose',
    statusValues: [],
    rows: dataRows.length,
  };

  if (!specs.some((s) => s?.field === 'title')) {
    fail(
      draft,
      hasHeader
        ? 'No column is mapped to the title: map one'
        : 'The file has no header row: map the columns (the title at least)',
    );
    return draft;
  }
  if (dataRows.length === 0) {
    fail(draft, 'The file has no data rows');
    return draft;
  }

  const statusCounts = new Map<string, { value: string; count: number }>();
  const text = (v: string): string => (isAwm ? unguardCell(v) : v);
  const splitCell = (v: string): string[] =>
    isAwm
      ? splitList(v)
      : v
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter((s) => s !== '');

  dataRows.forEach((cells, r) => {
    const row = rowBase + r;
    const single = new Map<string, string>();
    const multi = new Map<string, string[]>();
    const fieldCells = new Map<string, string>();
    let seconds = false;

    specs.forEach((spec, i) => {
      if (!spec) return;
      const raw = cells[i] ?? '';
      if (raw.trim() === '') return;
      const { field } = spec;
      if (field === 'key') return;
      if (field.startsWith(FIELD_PREFIX)) {
        // Custom field column: the first non-empty cell per field name wins; the service resolves it by type.
        const name = field.slice(FIELD_PREFIX.length).trim();
        if (name !== '' && !fieldCells.has(name)) fieldCells.set(name, text(raw));
        return;
      }
      if (MULTI_FIELDS.has(field)) {
        const list = multi.get(field) ?? [];
        list.push(raw);
        multi.set(field, list);
        return;
      }
      if (!single.has(field)) {
        single.set(field, raw);
        if (spec.hint === 'seconds') seconds = true;
      }
    });
    const statusRaw = single.get('status')?.trim() ?? '';
    const completedRaw = single.get('completed_at')?.trim() ?? '';

    const title = text(single.get('title') ?? '').trim();
    if (title === '') {
      warn(draft, 'Empty title: row skipped', row);
      draft.skipped++;
      return;
    }

    const task: DraftTask = draftTask(row, title);
    task.fields = Object.fromEntries(fieldCells);
    const orNull = (v: string | undefined): string | null => {
      const t = text(v ?? '').trim();
      return t === '' ? null : t;
    };
    task.ref = orNull(single.get('ref'));
    const description = text(single.get('description') ?? '');
    task.description = description.trim() === '' ? null : description;
    task.milestone = orNull(single.get('milestone'));
    task.sprint = orNull(single.get('sprint'));
    task.parentRef = orNull(single.get('parent'));
    const notes = text(single.get('notes') ?? '');
    task.notes = notes.trim() === '' ? null : notes;
    const externalRef = orNull(single.get('external_ref'));
    if (externalRef) task.original.externalRef = externalRef;

    // Status: a completion date (`completed_at`: Asana `Completed At`, the AWM export) wins; an unknown value is todo + a warning (statusValues lists it).
    let status: Status = 'todo';
    if (statusRaw !== '') {
      const mapped = mapStatus(statusRaw, options.statusMap);
      const key = normaliseValue(statusRaw);
      const entry = statusCounts.get(key);
      if (entry) entry.count++;
      else statusCounts.set(key, { value: statusRaw, count: 1 });
      if (mapped) status = mapped;
      else if (completedRaw === '') warn(draft, `Status "${statusRaw}" is not recognised: imported as todo`, row);
    }
    if (completedRaw !== '') {
      status = 'done';
      const at = parseTimestamp(completedRaw);
      if (at) task.original.completedAt = at;
    }
    task.status = status;

    const priorityRaw = single.get('priority')?.trim() ?? '';
    if (priorityRaw !== '') {
      const p: Priority | null = mapPriority(priorityRaw, options.priorityMap);
      if (p) task.priority = p;
      else warn(draft, `Priority "${priorityRaw}" is not recognised: imported as p2`, row);
    }

    const estimateRaw = single.get('estimate');
    if (estimateRaw !== undefined) {
      const e = parseEstimate(estimateRaw, { seconds });
      if (e === undefined)
        fail(draft, `Invalid estimate "${estimateRaw.trim()}" (use S, M, L, XL, minutes, 30m, 2h or 1d)`, row);
      else task.estimate = e;
    }

    const archivedRaw = single.get('archived');
    if (archivedRaw !== undefined) {
      const b = parseBool(archivedRaw);
      if (b === null) warn(draft, `Archived "${archivedRaw.trim()}" is not true / false: imported unarchived`, row);
      else task.archived = b;
    }

    const createdRaw = single.get('created_at');
    if (createdRaw !== undefined) {
      const at = parseTimestamp(createdRaw);
      if (at === undefined) warn(draft, `Created date "${createdRaw.trim()}" is not a date: dropped`, row);
      else if (at) task.original.createdAt = at;
    }
    const changed = text(single.get('summary_changed') ?? '');
    const remaining = text(single.get('summary_remaining') ?? '');
    if (changed.trim() !== '' || remaining.trim() !== '') task.summary = { changed, remaining };
    task.links = {
      files: uniq((multi.get('files') ?? []).flatMap((c) => splitCell(text(c)))),
      commits: uniq((multi.get('commits') ?? []).flatMap((c) => splitCell(text(c)))),
      prs: uniq((multi.get('prs') ?? []).flatMap((c) => splitCell(text(c)))),
    };
    const dueRaw = single.get('due_date');
    if (dueRaw !== undefined) {
      const d = parseDateOnly(dueRaw);
      if (d === undefined) warn(draft, `Due date "${dueRaw.trim()}" is not a date: dropped`, row);
      else task.dueDate = d;
    }

    task.labels = uniq((multi.get('labels') ?? []).flatMap((c) => splitCell(text(c))));
    task.blockedBy = uniq((multi.get('blocked_by') ?? []).flatMap((c) => splitCell(text(c))));
    task.subtasks = (multi.get('subtasks') ?? []).flatMap((c) => parseSubtaskLines(text(c)));
    task.criteria = (multi.get('criteria') ?? []).flatMap((c) => parseCriteriaCell(c, isAwm));
    draft.tasks.push(task);
  });

  // A parent given by title (Asana `Parent task`) resolves to the unique task of that title.
  const refs = new Set(draft.tasks.flatMap((t) => (t.ref ? [t.ref] : [])));
  const byTitle = new Map<string, DraftTask[]>();
  for (const t of draft.tasks) byTitle.set(t.title, [...(byTitle.get(t.title) ?? []), t]);
  for (const t of draft.tasks) {
    if (!t.parentRef || refs.has(t.parentRef)) continue;
    const matches = byTitle.get(t.parentRef);
    if (matches?.length !== 1 || matches[0] === t) continue;
    const parent = matches[0]!;
    parent.ref ??= `csv-row-${parent.row}`;
    refs.add(parent.ref);
    t.parentRef = parent.ref;
  }

  draft.statusValues = [...statusCounts.values()].map((e) => ({
    value: e.value,
    count: e.count,
    mapsTo: mapStatus(e.value, options.statusMap),
  }));
  return draft;
}
